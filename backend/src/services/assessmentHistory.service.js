const AssessmentAttempt = require('../models/AssessmentAttempt');
const Domain = require('../models/Domain');
const Level = require('../models/Level');
const AppError = require('../utils/AppError');
const { assertObjectId, parsePagination, assertAllowedQuery } = require('../utils/catalogValidators');
const { questionOutcomes } = require('./scoring.service');
const { finalizeAttempt, finalizeOverdueAttempts } = require('./assessment.service');

const FINALIZED = ['submitted', 'expired'];
const HISTORY_PAGE = { defaultLimit: 10, maxLimit: 50 };

async function namesFor(attempts) {
  const [domains, levels] = await Promise.all([
    Domain.find({ _id: { $in: [...new Set(attempts.map((a) => String(a.domain)))] } }).select('name'),
    Level.find({ _id: { $in: [...new Set(attempts.map((a) => String(a.level)))] } }).select('levelNumber name'),
  ]);
  const d = new Map(domains.map((x) => [String(x._id), x.name]));
  const l = new Map(levels.map((x) => [String(x._id), x]));
  return (attempt) => ({
    domainName: d.get(String(attempt.domain)) ?? null,
    levelNumber: l.get(String(attempt.level))?.levelNumber ?? null,
    levelName: l.get(String(attempt.level))?.name ?? null,
  });
}

// Explicit whitelist for a history row. Nothing else is ever copied from the attempt.
const toHistoryItem = (a, names) => ({
  attemptId: String(a._id),
  domainId: String(a.domain),
  domainName: names.domainName,
  levelId: String(a.level),
  levelNumber: names.levelNumber,
  levelName: names.levelName,
  attemptNumber: a.attemptNumber,
  status: a.status,
  startedAt: a.startedAt,
  expiresAt: a.expiresAt,
  submittedAt: a.submittedAt,
  totalQuestions: a.totalQuestions,
  correctCount: a.correctCount,
  score: a.score,
  percentage: a.percentage,
  passed: a.passed,
});

// Finalized attempts only (submitted + expired). In-progress attempts are deliberately excluded: they are not
// results yet. Overdue in-progress attempts are finalized first so a timed-out attempt still appears here.
async function listHistory(userId, query) {
  assertAllowedQuery(query, ['page', 'limit']);
  const { page, limit } = parsePagination(query, HISTORY_PAGE);
  await finalizeOverdueAttempts(userId);

  const filter = { user: userId, status: { $in: FINALIZED } };
  const [attempts, total] = await Promise.all([
    AssessmentAttempt.find(filter)
      .select('domain level attemptNumber status startedAt expiresAt submittedAt totalQuestions correctCount score percentage passed') // never loads questions/answers/config
      .sort({ startedAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    AssessmentAttempt.countDocuments(filter),
  ]);
  const nameOf = await namesFor(attempts);
  return {
    history: attempts.map((a) => toHistoryItem(a, nameOf(a))),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

// Finalized result with per-question detail. Totals come from the STORED result (never rescored); per-question
// correctness is derived from the stored snapshot. The answer key itself is read but never returned.
async function getHistoryDetail(userId, attemptId) {
  assertObjectId(attemptId, 'attempt id');
  let attempt = await AssessmentAttempt.findOne({ _id: attemptId, user: userId }).select('+questions.correctOptionIndex');
  if (!attempt) throw new AppError('Assessment not found', 404);

  if (attempt.status === 'in-progress') {
    const finalized = await finalizeAttempt(attempt._id, 'expire'); // finalizes only if the deadline has passed
    if (finalized.status === 'in-progress') throw new AppError('This assessment is still in progress', 409);
    // The atomic finalize returns the document without the (select:false) key; re-read it for per-question outcomes.
    attempt = await AssessmentAttempt.findById(attempt._id).select('+questions.correctOptionIndex');
  }

  const outcomes = new Map(questionOutcomes(attempt).map((o) => [o.questionId, o]));
  const names = (await namesFor([attempt]))(attempt);
  return {
    attemptId: String(attempt._id),
    domainId: String(attempt.domain),
    domainName: names.domainName,
    levelId: String(attempt.level),
    levelNumber: names.levelNumber,
    levelName: names.levelName,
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
    passPercentage: attempt.configSnapshot.passPercentage,
    questions: attempt.questions.map((q) => {
      const o = outcomes.get(String(q.questionId));
      return {
        questionId: String(q.questionId),
        questionText: q.questionText,
        options: q.options.map((x) => String(x)),
        selectedOptionIndex: o.selectedOptionIndex,
        answered: o.answered,
        isCorrect: o.isCorrect,
      };
    }),
  };
}

module.exports = { listHistory, getHistoryDetail };
