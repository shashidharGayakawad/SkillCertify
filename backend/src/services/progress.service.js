const CandidateDomainProgress = require('../models/CandidateDomainProgress');
const CandidateDomainEnrollment = require('../models/CandidateDomainEnrollment');
const AssessmentAttempt = require('../models/AssessmentAttempt');
const Level = require('../models/Level');
const AppError = require('../utils/AppError');
const { assertObjectId } = require('../utils/catalogValidators');
const { evaluateProgression } = require('./progression');
const mongoose = require('mongoose');

const byLevelNumber = (a, b) => a.levelNumber - b.levelNumber;

// Highest level number N such that levels 1..N all exist, are active and are completed (strict sequential rule,
// see progression.js). Passing level 3 without level 1, or with level 2 missing/inactive, never counts level 3.
// Levels without an isActive field are treated as active (callers that pass only active levels).
function computeHighestCleared(levels, completedIds) {
  const normalized = levels.map((l) => ({ _id: l._id, levelNumber: l.levelNumber, isActive: l.isActive !== false }));
  return evaluateProgression(normalized, completedIds).highestConsecutiveClearedLevelNumber;
}

// Recompute highestClearedLevel from completedLevels (the source of truth). Self-verifying: after writing, re-read
// completedLevels; if another request changed them meanwhile, recompute, so the last writer always converges.
async function refreshHighestClearedLevel(userId, domainId) {
  for (let i = 0; i < 5; i++) {
    const progress = await CandidateDomainProgress.findOne({ user: userId, domain: domainId });
    if (!progress) return;
    const levels = await Level.find({ domain: domainId }).select('levelNumber isActive'); // inactive levels break the chain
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
// allLevels: every level of the domain, inactive ones included (they block progression but are never listed).
// retakeAt: Map(levelId -> ISO time until which a new attempt is blocked by the retake cooldown).
function buildDomainProgress(domain, allLevels, completedIds, retakeAt = new Map()) {
  const domainActive = Boolean(domain.isActive);
  const progression = evaluateProgression(allLevels, completedIds); // derived from completedLevels, not the stored number
  const statusById = new Map(progression.levels.map((s) => [s.levelId, s.status]));
  // Inactive domains expose no assessable levels and no next step.
  const levels = domainActive ? allLevels.filter((l) => l.isActive).sort(byLevelNumber) : [];
  const statuses = levels.map((level) => {
    const status = statusById.get(String(level._id)); // 'completed' | 'available' | 'locked'
    return {
      levelId: String(level._id),
      levelNumber: level.levelNumber,
      levelName: level.name,
      completed: completedIds.has(String(level._id)), // historical pass; above a break it stays visible but locked
      available: status !== 'locked', // chain levels (retakes) and the next level
      status,
      retakeAvailableAt: retakeAt.get(String(level._id)) ?? null, // set while the retake cooldown is running
    };
  });
  const next = domainActive ? progression.nextLevel : null;
  const nextLevel = next && {
    levelNumber: next.levelNumber,
    status: next.status,
    levelId: next.levelId, // null for coming-soon/unavailable: inactive or missing levels are never described
    levelName: next.levelId ? levels.find((l) => String(l._id) === next.levelId).name : null,
  };
  const highest = domainActive ? progression.highestConsecutiveClearedLevelNumber : 0;
  return {
    domainId: String(domain._id),
    domainName: domain.name,
    domainSlug: domain.slug,
    enrolled: true,
    active: domainActive,
    highestClearedLevel: highest, // kept for compatibility; same value as highestConsecutiveClearedLevelNumber
    highestConsecutiveClearedLevelNumber: highest, // controls progression
    highestPassedLevelNumber: progression.highestPassedLevelNumber, // informational only; never grants access
    nextLevel,
    trackComplete: domainActive && progression.trackComplete,
    completedLevels: statuses.filter((s) => s.completed).map((s) => s.levelId),
    levels: statuses,
  };
}

// Levels still inside the retake cooldown (same rule as assessment start: from the latest finalized attempt's
// submittedAt). A level with an attempt in progress is never blocked (it is resumed), so it gets no time.
async function retakeCooldowns(userId, domainIds) {
  // Lazy require: assessment.service requires this module, and it owns the (test-overridable) assessment config.
  const cfg = require('./assessment.service').getAssessmentConfig();
  const out = new Map();
  if (!cfg.cooldownMinutes || !domainIds.length) return out;
  const user = new mongoose.Types.ObjectId(String(userId));
  const [latest, open] = await Promise.all([
    AssessmentAttempt.aggregate([
      { $match: { user, domain: { $in: domainIds }, status: { $in: ['submitted', 'expired'] } } },
      { $group: { _id: '$level', last: { $max: '$submittedAt' } } },
    ]),
    AssessmentAttempt.find({ user, domain: { $in: domainIds }, status: 'in-progress' }).distinct('level'),
  ]);
  const inProgress = new Set(open.map(String));
  const now = Date.now();
  for (const { _id, last } of latest) {
    const until = last ? new Date(last).getTime() + cfg.cooldownMinutes * 60 * 1000 : 0;
    if (until > now && !inProgress.has(String(_id))) out.set(String(_id), new Date(until).toISOString());
  }
  return out;
}

async function loadProgressViews(userId, enrollments) {
  const live = enrollments.filter((e) => e.domain); // skip enrollments whose domain no longer exists
  for (const e of live) await reconcileProgress(userId, e.domain._id);
  const domainIds = live.map((e) => e.domain._id);
  const [progressDocs, levels, retakeAt] = await Promise.all([
    CandidateDomainProgress.find({ user: userId, domain: { $in: domainIds } }).select('domain completedLevels'),
    Level.find({ domain: { $in: domainIds } }).select('levelNumber name domain isActive'),
    retakeCooldowns(userId, domainIds),
  ]);
  return live.map((e) => {
    const doc = progressDocs.find((p) => String(p.domain) === String(e.domain._id));
    const completed = new Set((doc?.completedLevels || []).map(String));
    return buildDomainProgress(e.domain, levels.filter((l) => String(l.domain) === String(e.domain._id)), completed, retakeAt);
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
  refreshHighestClearedLevel,
  recordPassedLevels,
  reconcileProgress,
  getProgressOverview,
  getDomainProgress,
};
