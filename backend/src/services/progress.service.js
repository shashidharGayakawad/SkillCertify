const CandidateDomainProgress = require('../models/CandidateDomainProgress');
const CandidateDomainEnrollment = require('../models/CandidateDomainEnrollment');
const AssessmentAttempt = require('../models/AssessmentAttempt');
const Level = require('../models/Level');
const AppError = require('../utils/AppError');
const { assertObjectId } = require('../utils/catalogValidators');

const byLevelNumber = (a, b) => a.levelNumber - b.levelNumber;

// Highest level number in the unbroken run 1..N of ACTIVE levels that are all completed.
// Passing level 3 without level 1 therefore still yields 0.
function computeHighestCleared(activeLevels, completedIds) {
  let highest = 0;
  for (const level of [...activeLevels].sort(byLevelNumber)) {
    if (!completedIds.has(String(level._id))) break;
    highest = level.levelNumber;
  }
  return highest;
}

// THE sequential-progression rule (used by assessment start and the progress APIs):
// a level is blocked by the lowest active level below it that isn't completed. Returns that level, or undefined.
function firstBlockingLevel(activeLevels, level, completedIds) {
  return [...activeLevels].sort(byLevelNumber).find((l) => l.levelNumber < level.levelNumber && !completedIds.has(String(l._id)));
}

// Recompute highestClearedLevel from completedLevels (the source of truth). Self-verifying: after writing, re-read
// completedLevels; if another request changed them meanwhile, recompute, so the last writer always converges.
async function refreshHighestClearedLevel(userId, domainId) {
  for (let i = 0; i < 5; i++) {
    const progress = await CandidateDomainProgress.findOne({ user: userId, domain: domainId });
    if (!progress) return;
    const levels = await Level.find({ domain: domainId, isActive: true }).select('levelNumber');
    const seen = new Set(progress.completedLevels.map(String));
    const highest = computeHighestCleared(levels, seen);
    await CandidateDomainProgress.updateOne({ _id: progress._id }, { $set: { highestClearedLevel: highest } });
    const after = await CandidateDomainProgress.findById(progress._id).select('completedLevels');
    const now = after.completedLevels.map(String);
    if (now.length === seen.size && now.every((id) => seen.has(id))) return;
  }
}

// Idempotent and concurrency-safe: $addToSet never duplicates or drops existing ids, and the unique
// {user, domain} index plus the retry handles two requests creating the record at once.
async function recordPassedLevels(userId, domainId, levelIds) {
  const ids = [...new Set(levelIds.map(String))];
  if (!ids.length) return;
  const add = () =>
    CandidateDomainProgress.updateOne({ user: userId, domain: domainId }, { $addToSet: { completedLevels: { $each: ids } } }, { upsert: true });
  try {
    await add();
  } catch (err) {
    if (err.code !== 11000) throw err;
    await add(); // lost the creation race; the record exists now
  }
  await refreshHighestClearedLevel(userId, domainId);
}

// Rebuild completion from finalized PASSING attempts (heals a crash between "finalize" and "record progress").
// Only ever adds levels the candidate genuinely passed; never removes anything. Always called with the
// authenticated user's id taken from the session, never from client input.
async function reconcileProgress(userId, domainId) {
  const levelIds = await AssessmentAttempt.find({ user: userId, domain: domainId, passed: true, status: { $in: ['submitted', 'expired'] } }).distinct('level');
  await recordPassedLevels(userId, domainId, levelIds);
}

// ---- candidate-facing progress views (explicit whitelists; no questions, answer keys or config) ----
function buildDomainProgress(domain, activeLevels, completedIds) {
  const domainActive = Boolean(domain.isActive);
  const levels = domainActive ? [...activeLevels].sort(byLevelNumber) : []; // inactive domains expose no assessable levels
  const statuses = levels.map((level) => {
    const completed = completedIds.has(String(level._id));
    const available = !firstBlockingLevel(levels, level, completedIds); // completed levels stay available for retakes
    return {
      levelId: String(level._id),
      levelNumber: level.levelNumber,
      levelName: level.name,
      completed,
      available,
      status: completed ? 'completed' : available ? 'available' : 'locked',
    };
  });
  return {
    domainId: String(domain._id),
    domainName: domain.name,
    domainSlug: domain.slug,
    enrolled: true,
    active: domainActive,
    highestClearedLevel: computeHighestCleared(levels, completedIds), // derived from completedLevels, not the stored number
    completedLevels: statuses.filter((s) => s.completed).map((s) => s.levelId),
    levels: statuses,
  };
}

async function loadProgressViews(userId, enrollments) {
  const live = enrollments.filter((e) => e.domain); // skip enrollments whose domain no longer exists
  for (const e of live) await reconcileProgress(userId, e.domain._id);
  const domainIds = live.map((e) => e.domain._id);
  const [progressDocs, levels] = await Promise.all([
    CandidateDomainProgress.find({ user: userId, domain: { $in: domainIds } }).select('domain completedLevels'),
    Level.find({ domain: { $in: domainIds }, isActive: true }).select('levelNumber name domain'),
  ]);
  return live.map((e) => {
    const doc = progressDocs.find((p) => String(p.domain) === String(e.domain._id));
    const completed = new Set((doc?.completedLevels || []).map(String));
    return buildDomainProgress(e.domain, levels.filter((l) => String(l.domain) === String(e.domain._id)), completed);
  });
}

async function getProgressOverview(userId) {
  const enrollments = await CandidateDomainEnrollment.find({ user: userId }).sort({ selectedAt: 1 }).populate('domain');
  return loadProgressViews(userId, enrollments);
}

async function getDomainProgress(userId, domainId) {
  assertObjectId(domainId, 'domain id');
  // Not enrolled (including nonexistent domains) looks the same: no information about other domains leaks.
  const enrollment = await CandidateDomainEnrollment.findOne({ user: userId, domain: domainId }).populate('domain');
  if (!enrollment || !enrollment.domain) throw new AppError('You are not enrolled in this domain', 403);
  return (await loadProgressViews(userId, [enrollment]))[0];
}

module.exports = {
  computeHighestCleared,
  firstBlockingLevel,
  refreshHighestClearedLevel,
  recordPassedLevels,
  reconcileProgress,
  getProgressOverview,
  getDomainProgress,
};
