const Domain = require('../models/Domain');
const Level = require('../models/Level');
const Question = require('../models/Question');
const CandidateDomainEnrollment = require('../models/CandidateDomainEnrollment');
const CandidateDomainProgress = require('../models/CandidateDomainProgress');
const AssessmentAttempt = require('../models/AssessmentAttempt');
const AppError = require('../utils/AppError');
const { assertObjectId } = require('../utils/catalogValidators');
const { shuffle } = require('../utils/random');
const { isBankReady, pickQuestions } = require('./questionSelection');
const { assessmentConfig, snapshotOf } = require('../config/assessment');
const { scoreAttempt } = require('./scoring.service');
const { recordPassedLevels, reconcileProgress } = require('./progress.service');
const { evaluateProgression, startBlocker } = require('./progression');
const { issueCertificateSafely } = require('./certificate.service');
const domainScores = require('./domainScore.service'); // called through the module object (testable, mockable)

// ---- configuration (single source: src/config/assessment.js) ----
let configOverride = null;
const getConfig = () => configOverride || assessmentConfig;

// TEST-ONLY: lets tests use a smaller question count without touching the production config.
// Not reachable from any API; refuses to run outside NODE_ENV=test.
function setConfigOverrideForTests(partial) {
  if (process.env.NODE_ENV !== 'test') throw new Error('setConfigOverrideForTests is only available in tests');
  configOverride = partial ? Object.freeze({ ...assessmentConfig, ...partial }) : null;
}

// TEST-ONLY: deterministic interleaving for the start-race tests. fn(point, context) is awaited at
// 'decided' (after reading the latest attempt), 'selected' (questions picked, NOT yet reserved) and
// 'before-insert' (questions reserved and snapshotted, about to insert).
let startHook = null;
function setStartHookForTests(fn) {
  if (process.env.NODE_ENV !== 'test') throw new Error('setStartHookForTests is only available in tests');
  startHook = fn || null;
}
const runStartHook = async (point, context) => {
  if (startHook) await startHook(point, context);
};

const NOT_READY_MESSAGE = 'This level is not ready for assessment yet. Please check back later.';
const MAX_CREATE_RETRIES = 5;
const MAX_SELECT_RETRIES = 3;
const FINALIZED = ['submitted', 'expired'];

// ---- validation ----
function validateStartBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('Request body must be a JSON object', 400);
  const unknown = Object.keys(body).filter((k) => !['domainId', 'levelId'].includes(k));
  if (unknown.length) throw new AppError(`Unexpected field(s): ${unknown.join(', ')}`, 400);
  for (const f of ['domainId', 'levelId']) if (typeof body[f] !== 'string') throw new AppError(`${f} is required and must be a string`, 400);
  return { domainId: assertObjectId(body.domainId, 'domainId'), levelId: assertObjectId(body.levelId, 'levelId') };
}

// ---- eligibility ----
// Strict sequential progression (shared rule in progression.js, also used by the progress APIs): levels 1, 2, 3, ...
// must each exist, be active and be cleared. Startable: a level inside that cleared chain (retake) or exactly the next
// one. A missing or inactive level blocks everything above it. Only completedLevels is trusted (not highestClearedLevel).
const BLOCKED_MESSAGES = {
  available: (n) => `You must pass Level ${n} before starting this level.`,
  'coming-soon': (n) => `Level ${n} is coming soon. Higher levels unlock after you pass it.`,
  unavailable: (n) => `Level ${n} is currently unavailable. Higher levels unlock after it returns and you pass it.`,
};

async function assertEligible(userId, domain, level) {
  const [allLevels, progress] = await Promise.all([
    Level.find({ domain: domain._id }).select('levelNumber isActive'), // inactive levels included: they block the chain
    CandidateDomainProgress.findOne({ user: userId, domain: domain._id }).select('completedLevels'),
  ]);
  const blocker = startBlocker(evaluateProgression(allLevels, progress?.completedLevels || []), level);
  if (blocker) throw new AppError(BLOCKED_MESSAGES[blocker.status](blocker.levelNumber), 403);
}

// ---- question snapshots ----
// Shuffles options and records where the correct answer ended up in the DISPLAYED order.
function buildQuestionSnapshot(question, cfg = getConfig()) {
  const order = question.options.map((_, i) => i);
  const perm = cfg.randomizeOptions ? shuffle(order) : order; // perm[displayIndex] = originalIndex
  return {
    questionId: question._id,
    questionText: question.questionText,
    options: perm.map((orig) => question.options[orig]),
    correctOptionIndex: perm.indexOf(question.correctAnswer),
  };
}

// Stratified by difficulty and unseen-first for this candidate (rules in questionSelection.js). A level whose bank is
// too small, overall or for any difficulty, is "not ready" (409): an assessment is never silently shortened or
// rebalanced. Only question ids/times of the candidate's earlier attempts are read (never their answers or keys).
//
// Reservation (Phase 9): the picked questions are LOCKED (contentLockedAt, one atomic conditional update per question)
// and then RE-READ; snapshots are built only from that fresh read. Admin content edits only succeed while
// contentLockedAt is null, so an edit that won before the lock is what we snapshot, and after the lock no edit can
// land. A question retired, re-graded or moved before the re-read makes selection start over (bounded). After a
// successful re-read the snapshot is final: later admin metadata changes only affect future attempts. Locks are
// never released (a failed start may leave questions locked: conservative, content then needs retire + recreate).
async function selectQuestions(userId, domain, level, cfg) {
  const earlier = await AssessmentAttempt.find({ user: userId, domain: domain._id, level: level._id }).select('startedAt questions.questionId').lean();
  const lastSeen = new Map();
  for (const a of earlier) {
    const t = new Date(a.startedAt).getTime();
    for (const q of a.questions || []) {
      const id = String(q.questionId);
      if (!lastSeen.has(id) || lastSeen.get(id) < t) lastSeen.set(id, t);
    }
  }

  for (let tries = 0; tries < MAX_SELECT_RETRIES; tries++) {
    const pool = await Question.find({ domain: domain._id, level: level._id, isActive: true, options: { $size: 4 } })
      .select('+correctAnswer')
      .sort({ createdAt: 1, _id: 1 })
      .lean();
    if (!isBankReady(pool, cfg)) throw new AppError(NOT_READY_MESSAGE, 409);
    const chosen = pickQuestions(pool, cfg, lastSeen);
    await runStartHook('selected', { questionIds: chosen.map((q) => String(q._id)) });

    const ids = chosen.map((q) => q._id);
    await Question.updateMany({ _id: { $in: ids }, contentLockedAt: null }, { $set: { contentLockedAt: new Date() } });
    const fresh = new Map((await Question.find({ _id: { $in: ids } }).select('+correctAnswer').lean()).map((q) => [String(q._id), q]));
    const intact = chosen.every((q) => {
      const f = fresh.get(String(q._id));
      return f && f.isActive === true && String(f.level) === String(level._id) && String(f.domain) === String(domain._id) &&
        (f.difficulty ?? 'medium') === (q.difficulty ?? 'medium') && Array.isArray(f.options) && f.options.length === 4;
    });
    if (intact) return chosen.map((q) => buildQuestionSnapshot(fresh.get(String(q._id)), cfg)); // fresh content only
    // Something changed between picking and reserving: pick again from the current bank.
  }
  throw new AppError('Could not start the assessment. Please try again.', 409);
}

// Throws 429 if the candidate's latest finalized attempt at this level is still inside the retake cooldown.
function assertCooldownOver(latest, cfg, now = new Date()) {
  if (!cfg.cooldownMinutes) return;
  const anchor = latest.submittedAt || latest.expiresAt; // finalized attempts always have submittedAt (expired: = expiresAt)
  const availableAt = new Date(new Date(anchor).getTime() + cfg.cooldownMinutes * 60 * 1000);
  if (availableAt > now) {
    throw new AppError(`You can retake this level after ${availableAt.toISOString()}.`, 429, { retakeAvailableAt: availableAt.toISOString() });
  }
}

// The two unique indexes that guard attempt creation. Any other duplicate-key error is NOT a race and is rethrown.
const isAttemptSlotCollision = (err) =>
  err?.code === 11000 && (err.keyPattern?.attemptNumber !== undefined || /one_active_attempt_per_level/.test(String(err.message)));

// ---- attempt lifecycle ----
const findInProgress = (userId, domainId, levelId) =>
  AssessmentAttempt.findOne({ user: userId, domain: domainId, level: levelId, status: 'in-progress' });

// After an attempt is finalized as passed: record progress, issue its certificate, refresh its domain score. Progress errors still
// propagate (unchanged behaviour); a certificate failure is logged and recovered later, never undoing the attempt.
async function onPassed(attempt) {
  await recordPassedLevels(attempt.user, attempt.domain, [attempt.level]);
  await issueCertificateSafely(attempt);
  // Derived ranking data, refreshed last and best-effort: never throws, so it cannot affect the finalized attempt,
  // its progress or its certificate. Missed refreshes are recovered by `npm run rebuild-domain-scores`.
  await domainScores.updateDomainScoreSafely(attempt.user, attempt.domain, { attemptId: attempt._id });
}

const MAX_FINALIZE_RETRIES = 10;
const MAX_SAVE_RETRIES = 25;
// Attempts created before answersRevision existed have no stored value; null matches a missing field.
const revisionFilter = (rev) => (rev ? rev : { $in: [0, null] });

// The ONLY place an attempt leaves 'in-progress'. Scores from the attempt's own snapshots and finalizes with a single
// conditional update (status + deadline + answersRevision), so concurrent submits/expiries/answer-saves cannot
// double-finalize or score stale answers. mode 'submit' finalizes now; mode 'expire' only acts if past the deadline.
//  - on time:  status 'submitted', submittedAt = now
//  - overdue:  status 'expired',   submittedAt = expiresAt (answers saved before the deadline still count)
// Already-finalized attempts are returned untouched (never rescored); a passing one re-applies progression idempotently.
async function finalizeAttempt(attemptId, mode, now = new Date()) {
  for (let i = 0; i < MAX_FINALIZE_RETRIES; i++) {
    const attempt = await AssessmentAttempt.findById(attemptId).select('+questions.correctOptionIndex');
    if (!attempt) throw new AppError('Assessment not found', 404);

    if (attempt.status !== 'in-progress') {
      if (attempt.passed) await onPassed(attempt);
      return attempt;
    }
    const overdue = attempt.expiresAt <= now;
    if (mode === 'expire' && !overdue) return attempt;

    const updated = await AssessmentAttempt.findOneAndUpdate(
      {
        _id: attempt._id,
        status: 'in-progress',
        expiresAt: overdue ? { $lte: now } : { $gt: now },
        answersRevision: revisionFilter(attempt.answersRevision),
      },
      { $set: { status: overdue ? 'expired' : 'submitted', submittedAt: overdue ? attempt.expiresAt : now, ...scoreAttempt(attempt) } },
      { new: true }
    );
    if (updated) {
      if (updated.passed) await onPassed(updated);
      return updated;
    }
    // Lost a race (finalized elsewhere, or an answer was saved after we read): re-read and decide again.
  }
  throw new AppError('Could not finalize the assessment. Please try again.', 409);
}

// Explicit whitelist: nothing is copied from the attempt except the fields named here.
function toSafeAssessment(attempt, now = new Date()) {
  const base = {
    attemptId: String(attempt._id),
    domainId: String(attempt.domain),
    levelId: String(attempt.level),
    status: attempt.status,
    attemptNumber: attempt.attemptNumber,
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    serverTime: now,
    totalQuestions: attempt.totalQuestions,
  };
  if (attempt.status !== 'in-progress') return base; // finished attempts never return questions
  // The candidate's own saved selections (displayed-option indexes), so a refresh restores their state. Never the key.
  const saved = new Map((attempt.answers || []).map((a) => [String(a.questionId), a.selectedOptionIndex]));
  return {
    ...base,
    questions: attempt.questions.map((q) => {
      const choice = saved.get(String(q.questionId));
      return {
        questionId: String(q.questionId),
        questionText: q.questionText,
        options: q.options.map((o) => String(o)),
        selectedOptionIndex: Number.isInteger(choice) ? choice : null,
      };
    }),
  };
}

async function startAssessment(userId, body) {
  const { domainId, levelId } = validateStartBody(body);
  const cfg = getConfig();

  const domain = await Domain.findOne({ _id: domainId, isActive: true });
  if (!domain) throw new AppError('Domain not found', 404);
  const level = await Level.findOne({ _id: levelId, isActive: true });
  if (!level || String(level.domain) !== String(domain._id)) throw new AppError('Level not found in this domain', 404);

  if (!(await CandidateDomainEnrollment.exists({ user: userId, domain: domain._id }))) {
    throw new AppError('You must enrol in this domain before starting an assessment', 403);
  }
  await reconcileProgress(userId, domain._id); // heal any pass that was finalized but not recorded
  await assertEligible(userId, domain, level);

  // Decide-then-insert, guarded by the unique {user, domain, level, attemptNumber} index (no transactions needed):
  //  1. read the in-progress attempt (if any) and the LATEST attempt for this candidate and level;
  //  2. in progress -> resume it (or, if overdue, finalize it and decide again);
  //     finalized   -> enforce the retake cooldown from its submittedAt;
  //  3. insert attemptNumber = latest + 1. That insert can only succeed if NO attempt was created after step 1,
  //     so a stale decision can never create an attempt; a collision restarts the whole decision (never just a
  //     recomputed number), which then sees the newer attempt: resume it, or 429 if it was already finalized.
  const scope = { user: userId, domain: domain._id, level: level._id };
  for (let tries = 0; tries < MAX_CREATE_RETRIES; tries++) {
    const active = await findInProgress(userId, domain._id, level._id);
    const latest = await AssessmentAttempt.findOne(scope).sort({ attemptNumber: -1 }).select('attemptNumber status submittedAt expiresAt').lean();
    await runStartHook('decided', { active, latest });

    const open = active || (latest?.status === 'in-progress' ? latest : null);
    if (open) {
      const current = await finalizeAttempt(open._id, 'expire'); // finalizes only if the deadline has passed
      if (current.status === 'in-progress') return { attempt: current, resumed: true }; // genuinely still in progress
      continue; // it was finalized meanwhile (submitted elsewhere or expired): decide again from the beginning
    }
    if (latest && FINALIZED.includes(latest.status)) assertCooldownOver(latest, cfg);

    const questions = await selectQuestions(userId, domain, level, cfg);
    await runStartHook('before-insert', { latest });
    const startedAt = new Date();
    try {
      const attempt = await AssessmentAttempt.create({
        ...scope,
        attemptNumber: (latest?.attemptNumber || 0) + 1,
        status: 'in-progress',
        startedAt,
        expiresAt: new Date(startedAt.getTime() + cfg.durationMinutes * 60 * 1000),
        totalQuestions: questions.length,
        configSnapshot: snapshotOf(cfg),
        questions,
      });
      return { attempt, resumed: false };
    } catch (err) {
      if (!isAttemptSlotCollision(err)) throw err;
      // Another attempt was created after our read: our decision is stale. Start over (status, cooldown, number).
    }
  }
  throw new AppError('Could not start the assessment. Please try again.', 409);
}

async function getAssessment(userId, attemptId) {
  assertObjectId(attemptId, 'attempt id');
  // Ownership is part of the query: another candidate's attempt is indistinguishable from a missing one.
  const attempt = await AssessmentAttempt.findOne({ _id: attemptId, user: userId });
  if (!attempt) throw new AppError('Assessment not found', 404);
  return attempt.status === 'in-progress' ? finalizeAttempt(attempt._id, 'expire') : attempt;
}

// ---- answers ----
function validateAnswersBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('Request body must be a JSON object', 400);
  const unknown = Object.keys(body).filter((k) => k !== 'answers');
  if (unknown.length) throw new AppError(`Unexpected field(s): ${unknown.join(', ')}`, 400);
  if (!Array.isArray(body.answers) || body.answers.length < 1 || body.answers.length > 200) throw new AppError('answers must be an array of 1-200 items', 400);

  const seen = new Set();
  return body.answers.map((a) => {
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw new AppError('Each answer must be an object', 400);
    const extra = Object.keys(a).filter((k) => !['questionId', 'selectedOptionIndex'].includes(k));
    if (extra.length) throw new AppError(`Unexpected field(s) in answer: ${extra.join(', ')}`, 400);
    if (typeof a.questionId !== 'string') throw new AppError('questionId must be a string', 400);
    assertObjectId(a.questionId, 'questionId');
    const idx = a.selectedOptionIndex;
    if (idx === undefined || !(idx === null || (Number.isInteger(idx) && idx >= 0 && idx <= 3))) {
      throw new AppError('selectedOptionIndex must be an integer from 0 to 3, or null', 400);
    }
    const key = a.questionId.toLowerCase();
    if (seen.has(key)) throw new AppError('Duplicate questionId in request', 400);
    seen.add(key);
    return { questionId: key, selectedOptionIndex: idx };
  });
}

// Batch upsert of answers (displayed-option indexes). Optimistic concurrency: the write only applies if nobody else
// changed the answers (answersRevision) and the deadline hasn't passed; otherwise re-read and merge again,
// so parallel saves never lose each other's answers and late answers are never stored.
async function saveAnswers(userId, attemptId, body) {
  assertObjectId(attemptId, 'attempt id');
  const incoming = validateAnswersBody(body);

  for (let i = 0; i < MAX_SAVE_RETRIES; i++) {
    const attempt = await AssessmentAttempt.findOne({ _id: attemptId, user: userId });
    if (!attempt) throw new AppError('Assessment not found', 404);
    if (attempt.status !== 'in-progress') throw new AppError('This assessment is already finished and no longer accepts answers', 409);

    const now = new Date();
    if (attempt.expiresAt <= now) {
      await finalizeAttempt(attempt._id, 'expire', now); // score what was saved before the deadline; late answers are dropped
      throw new AppError('Time is up. This assessment has been finalized and no longer accepts answers', 409);
    }

    const allowed = new Set(attempt.questions.map((q) => String(q.questionId)));
    if (incoming.some((a) => !allowed.has(a.questionId))) throw new AppError('One or more questions do not belong to this assessment', 400);

    const merged = new Map(attempt.answers.map((a) => [String(a.questionId), { questionId: a.questionId, selectedOptionIndex: a.selectedOptionIndex, answeredAt: a.answeredAt }]));
    for (const a of incoming) {
      merged.set(a.questionId, { questionId: a.questionId, selectedOptionIndex: a.selectedOptionIndex, answeredAt: a.selectedOptionIndex === null ? null : now });
    }
    const answers = attempt.questions.map((q) => merged.get(String(q.questionId))).filter(Boolean);

    const updated = await AssessmentAttempt.findOneAndUpdate(
      { _id: attempt._id, user: userId, status: 'in-progress', expiresAt: { $gt: now }, answersRevision: revisionFilter(attempt.answersRevision) },
      { $set: { answers }, $inc: { answersRevision: 1 } },
      { new: true }
    );
    if (updated) {
      return {
        saved: incoming.length,
        answeredCount: updated.answers.filter((a) => a.selectedOptionIndex !== null).length,
        totalQuestions: updated.totalQuestions,
        expiresAt: updated.expiresAt,
        serverTime: new Date(),
      };
    }
  }
  throw new AppError('Could not save answers. Please try again.', 409);
}

// ---- submit ----
async function submitAssessment(userId, attemptId, body) {
  assertObjectId(attemptId, 'attempt id');
  if (body && typeof body === 'object' && Object.keys(body).length) throw new AppError(`Unexpected field(s): ${Object.keys(body).join(', ')}`, 400);
  if (!(await AssessmentAttempt.exists({ _id: attemptId, user: userId }))) throw new AppError('Assessment not found', 404);
  return finalizeAttempt(attemptId, 'submit'); // idempotent: finalized attempts come back unchanged
}

// Result shape for finalized attempts. Explicit whitelist: no answer key, explanation, answers or config snapshot.
function toResult(attempt) {
  const pass = attempt.configSnapshot.passPercentage;
  return {
    attemptId: String(attempt._id),
    domainId: String(attempt.domain),
    levelId: String(attempt.level),
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    submittedAt: attempt.submittedAt,
    totalQuestions: attempt.totalQuestions,
    correctCount: attempt.correctCount,
    score: attempt.score,
    percentage: attempt.percentage,
    passed: attempt.passed,
    passPercentage: pass,
    summary: `You answered ${attempt.correctCount} of ${attempt.totalQuestions} questions correctly (${attempt.percentage}%). Pass mark: ${pass}%. Result: ${attempt.passed ? 'passed' : 'not passed'}.`,
  };
}

// Finalizes (scores) every overdue in-progress attempt of this candidate, so history never misses an attempt that
// simply timed out while nobody was looking. Uses the same single finalization path as everything else.
async function finalizeOverdueAttempts(userId) {
  const overdue = await AssessmentAttempt.find({ user: userId, status: 'in-progress', expiresAt: { $lte: new Date() } }).select('_id');
  for (const { _id } of overdue) await finalizeAttempt(_id, 'expire');
}

// Effective assessment settings (production config, or the test override). Used by the progress views.
const getAssessmentConfig = () => getConfig();

module.exports = {
  startAssessment,
  getAssessmentConfig,
  setStartHookForTests,
  getAssessment,
  saveAnswers,
  submitAssessment,
  finalizeAttempt,
  finalizeOverdueAttempts,
  toSafeAssessment,
  toResult,
  buildQuestionSnapshot,
  setConfigOverrideForTests,
};
