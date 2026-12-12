// Phase 9 — question bank administration (admin-only): edit/retire questions, bulk import, readiness reports.
// Readiness rules are NOT defined here: they come from questionSelection.js (bankRequirements / isBankReady, 8H),
// always evaluated against the PRODUCTION assessment configuration.
const mongoose = require('mongoose');
const Question = require('../models/Question');
const Level = require('../models/Level');
const Domain = require('../models/Domain');
const AssessmentAttempt = require('../models/AssessmentAttempt');
const AppError = require('../utils/AppError');
const v = require('../utils/catalogValidators');
const { assessmentConfig } = require('../config/assessment');
const { bankRequirements, isBankReady, quotasFor, DIFFICULTIES, difficultyOf } = require('./questionSelection');
const { adminQuestionDto } = require('./catalog.service');

const CONTENT_FIELDS = ['questionText', 'options', 'correctAnswer'];
const DUPLICATE_TEXT = 'This level already has a question with the same text';
const LOCKED = 'This question has already been used in an assessment, so its text, options and answer can no longer change. Retire it (isActive: false) and create a corrected question.';

// TEST-ONLY: fn(point, context) is awaited at 'before-insert' of a bulk import (after validation, before writing).
let hook = null;
function setQuestionBankHookForTests(fn) {
  if (process.env.NODE_ENV !== 'test') throw new Error('setQuestionBankHookForTests is only available in tests');
  hook = fn || null;
}

// ---------------- readiness ----------------

// counts: { active: {easy, medium, hard}, inactive }. Uses the 8H rule itself (isBankReady) on an equivalent pool.
function readinessFrom(counts, cfg = assessmentConfig) {
  const req = bankRequirements(cfg);
  const active = { ...Object.fromEntries(DIFFICULTIES.map((d) => [d, counts.active[d] || 0])) };
  const activeTotal = DIFFICULTIES.reduce((sum, d) => sum + active[d], 0);
  const pool = DIFFICULTIES.flatMap((d) => Array.from({ length: active[d] }, () => ({ difficulty: d })));
  const required = { total: req.total, ...(req.byDifficulty || Object.fromEntries(DIFFICULTIES.map((d) => [d, 0]))) };
  return {
    ready: isBankReady(pool, cfg),
    required,
    active: { total: activeTotal, ...active },
    shortfall: {
      total: Math.max(0, req.total - activeTotal),
      ...Object.fromEntries(DIFFICULTIES.map((d) => [d, Math.max(0, required[d] - active[d])])),
    },
    inactive: counts.inactive || 0,
    perAttemptQuota: cfg.difficultyMix ? quotasFor(cfg.questionCount, cfg.difficultyMix) : null,
  };
}

// Same pool definition as assessment selection: active questions with 4 options.
async function countsByLevel(levelIds) {
  const rows = await Question.aggregate([
    { $match: { level: { $in: levelIds }, options: { $size: 4 } } },
    { $group: { _id: { level: '$level', difficulty: '$difficulty', isActive: '$isActive' }, n: { $sum: 1 } } },
  ]);
  const out = new Map();
  for (const { _id, n } of rows) {
    const key = String(_id.level);
    if (!out.has(key)) out.set(key, { active: {}, inactive: 0 });
    const c = out.get(key);
    if (_id.isActive === false) c.inactive += n;
    else {
      const d = difficultyOf({ difficulty: _id.difficulty });
      c.active[d] = (c.active[d] || 0) + n;
    }
  }
  return out;
}

const readinessView = (level, domain, counts) => ({
  levelId: String(level._id),
  levelNumber: level.levelNumber,
  levelName: level.name,
  levelActive: level.isActive,
  domainId: String(level.domain),
  domainName: domain?.name ?? null,
  domainActive: domain ? domain.isActive : false,
  ...readinessFrom(counts),
});

// extraActive: difficulties of questions that WOULD be added (dry runs), counted as active.
async function levelReadiness(levelId, extraActive = []) {
  v.assertObjectId(String(levelId), 'level id');
  const level = await Level.findById(levelId).lean();
  if (!level) throw new AppError('Level not found', 404);
  const [domain, counts] = await Promise.all([Domain.findById(level.domain).select('name isActive').lean(), countsByLevel([level._id])]);
  const c = counts.get(String(level._id)) || { active: {}, inactive: 0 };
  for (const d of extraActive) c.active[d] = (c.active[d] || 0) + 1;
  return readinessView(level, domain, c);
}

// Every level of every domain (inactive ones included and marked), one aggregation for all question counts.
async function readinessOverview() {
  const [levels, domains] = await Promise.all([Level.find().lean(), Domain.find().select('name isActive').lean()]);
  const counts = await countsByLevel(levels.map((l) => l._id));
  const domainById = new Map(domains.map((d) => [String(d._id), d]));
  return levels
    .map((l) => readinessView(l, domainById.get(String(l.domain)), counts.get(String(l._id)) || { active: {}, inactive: 0 }))
    .sort((a, b) => String(a.domainName).localeCompare(String(b.domainName)) || a.levelNumber - b.levelNumber);
}

// ---------------- edit / retire ----------------

// Content (text/options/answer) only changes while contentLockedAt is null - checked by the update itself, so it is
// atomic against assessment reservation (assessment.service.selectQuestions). Explanation, difficulty and isActive
// are always editable; retiring is isActive:false (questions are never deleted).
async function updateQuestion(questionId, body) {
  v.assertObjectId(questionId, 'question id');
  const data = v.validateQuestionUpdate(body);
  const current = await Question.findById(questionId).select('_id contentLockedAt');
  if (!current) throw new AppError('Question not found', 404);
  const touchesContent = CONTENT_FIELDS.some((f) => data[f] !== undefined);
  const opts = { returnDocument: 'after', runValidators: true };

  let updated;
  try {
    if (touchesContent) {
      // Attempts created before Phase 9 never set the lock; they never change either, so this check is reliable.
      if (!current.contentLockedAt && (await AssessmentAttempt.exists({ 'questions.questionId': current._id }))) {
        await Question.updateOne({ _id: current._id, contentLockedAt: null }, { $set: { contentLockedAt: new Date() } });
        throw new AppError(LOCKED, 409);
      }
      updated = await Question.findOneAndUpdate({ _id: current._id, contentLockedAt: null }, { $set: data }, opts).select('+correctAnswer +explanation');
      if (!updated) throw new AppError(LOCKED, 409); // reserved by an assessment in the meantime: nothing applied
    } else {
      updated = await Question.findOneAndUpdate({ _id: current._id }, { $set: data }, opts).select('+correctAnswer +explanation');
      if (!updated) throw new AppError('Question not found', 404);
    }
  } catch (err) {
    if (err.code === 11000) throw new AppError(DUPLICATE_TEXT, 409);
    throw err;
  }
  return { question: adminQuestionDto(updated), readiness: await levelReadiness(updated.level) };
}

// ---------------- bulk import ----------------

const sameContent = (existing, item) =>
  existing.questionText === item.questionText &&
  JSON.stringify(existing.options) === JSON.stringify(item.options) &&
  existing.correctAnswer === item.correctAnswer &&
  (existing.difficulty || 'medium') === (item.difficulty || 'medium') &&
  (existing.explanation || '') === (item.explanation || '');

const isTextDuplicateKey = (e) => {
  const code = e?.code ?? e?.err?.code;
  const msg = String(e?.errmsg ?? e?.err?.errmsg ?? e?.message ?? '');
  return code === 11000 && /questionText/.test(msg);
};

// One batch (≤200). Validation is all-or-nothing: any invalid item, in-batch duplicate or same-text conflict with
// different content -> 400 and NOTHING is written. Identical existing questions are skipped ('already-exists'), so
// re-running an import is idempotent. Writes use pre-assigned ids and are reconciled against the database, so the
// result is exact even after an error: concurrent duplicates are reported as skipped; anything else is a 500.
async function bulkCreateQuestions(levelId, body) {
  v.assertObjectId(levelId, 'level id');
  const { questions, dryRun } = v.validateBulkBody(body);
  const level = await Level.findById(levelId).lean();
  if (!level) throw new AppError('Level not found', 404);

  const errors = [];
  const items = [];
  questions.forEach((raw, index) => {
    try {
      items.push({ index, data: v.validateQuestion(raw) });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      errors.push({ index, messages: err.message.split('; ') });
    }
  });
  const firstByText = new Map();
  for (const it of items) {
    const prev = firstByText.get(it.data.questionText);
    if (prev !== undefined) errors.push({ index: it.index, messages: [`duplicates item ${prev} of this batch`] });
    else firstByText.set(it.data.questionText, it.index);
  }
  const existing = await Question.find({ level: level._id, questionText: { $in: [...firstByText.keys()] } }).select('+correctAnswer +explanation').lean();
  const existingByText = new Map(existing.map((q) => [q.questionText, q]));

  const invalid = new Set(errors.map((e) => e.index));
  const skipped = [];
  const toInsert = [];
  for (const it of items) {
    if (invalid.has(it.index)) continue;
    const ex = existingByText.get(it.data.questionText);
    if (!ex) toInsert.push(it);
    else if (sameContent(ex, it.data)) skipped.push({ index: it.index, reason: 'already-exists', existingId: String(ex._id) });
    else errors.push({ index: it.index, messages: [`conflicts with existing question ${ex._id} (same text, different content)`] });
  }
  if (errors.length) {
    throw new AppError('Bulk import rejected: no questions were inserted', 400, { errors: errors.sort((a, b) => a.index - b.index) });
  }

  if (dryRun) {
    const extra = toInsert.filter((it) => it.data.isActive !== false).map((it) => it.data.difficulty || 'medium');
    return { dryRun: true, wouldInsert: toInsert.map((it) => it.index), inserted: [], skipped, readiness: await levelReadiness(level._id, extra) };
  }

  const docs = toInsert.map((it) => ({ _id: new mongoose.Types.ObjectId(), ...it.data, level: level._id, domain: level.domain, source: 'manual' }));
  if (hook) await hook('before-insert', { levelId: String(level._id), docs });
  let failure = null;
  if (docs.length) {
    try {
      await Question.insertMany(docs, { ordered: false, throwOnValidationError: true });
    } catch (err) {
      failure = err;
    }
  }

  const inserted = [];
  if (!failure) {
    toInsert.forEach((it, i) => inserted.push({ index: it.index, id: String(docs[i]._id) }));
  } else {
    // Reconcile against the database by the pre-assigned ids (exact even if the error reports nothing usable).
    const present = new Set((await Question.find({ _id: { $in: docs.map((d) => d._id) } }).select('_id').lean()).map((d) => String(d._id)));
    const missing = toInsert.map((it, i) => ({ it, doc: docs[i] })).filter(({ doc }) => !present.has(String(doc._id)));
    const now = await Question.find({ level: level._id, questionText: { $in: missing.map(({ it }) => it.data.questionText) } }).select('_id questionText').lean();
    const nowByText = new Map(now.map((q) => [q.questionText, q]));
    const unaccounted = [];
    toInsert.forEach((it, i) => {
      if (present.has(String(docs[i]._id))) inserted.push({ index: it.index, id: String(docs[i]._id) });
    });
    for (const { it } of missing) {
      const other = nowByText.get(it.data.questionText);
      if (other) skipped.push({ index: it.index, reason: 'concurrent-duplicate', existingId: String(other._id) });
      else unaccounted.push(it.index);
    }
    const writeErrors = failure.writeErrors || [];
    const onlyTextDuplicates = writeErrors.length ? writeErrors.every(isTextDuplicateKey) : isTextDuplicateKey(failure);
    if (!onlyTextDuplicates || unaccounted.length) {
      console.error(JSON.stringify({
        event: 'question-bulk-import-failed', levelId: String(level._id), inserted: inserted.length, insertedIds: inserted.map((x) => x.id),
        unaccounted, error: `${failure.name}: ${failure.message}`,
      }));
      throw new AppError('Bulk import failed. Questions inserted before the failure remain; re-running the same import is safe.', 500);
    }
  }
  return { dryRun: false, inserted, skipped: skipped.sort((a, b) => a.index - b.index), readiness: await levelReadiness(level._id) };
}

module.exports = { updateQuestion, bulkCreateQuestions, levelReadiness, readinessOverview, readinessFrom, setQuestionBankHookForTests };
