process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { assessmentConfig: config, snapshotOf } = require('../src/config/assessment');
const Progress = require('../src/models/CandidateDomainProgress');
const Attempt = require('../src/models/AssessmentAttempt');
const Question = require('../src/models/Question');
const Domain = require('../src/models/Domain');
const Level = require('../src/models/Level');
const User = require('../src/models/User');

const oid = () => new mongoose.Types.ObjectId();
const user = oid();
const domain = oid();
const level = oid();
const q1 = oid();
const q2 = oid();
const t0 = new Date('2026-01-01T10:00:00Z');
const plus = (min) => new Date(t0.getTime() + min * 60000);

const snapQ = (id, text = 'What is 1+1?') => ({ questionId: id, questionText: text, options: ['1', '2', '3', '4'], correctOptionIndex: 1 });
const validAttempt = (over = {}) => ({
  user, domain, level,
  attemptNumber: 1,
  startedAt: t0,
  expiresAt: plus(30),
  totalQuestions: 2,
  configSnapshot: snapshotOf(),
  questions: [snapQ(q1), snapQ(q2, 'What is 2+2?')],
  ...over,
});
const invalid = (doc, pathPattern) =>
  assert.rejects(new Attempt(doc).validate(), (err) => err.name === 'ValidationError' && (!pathPattern || Object.keys(err.errors).some((k) => pathPattern.test(k))), JSON.stringify(Object.keys(doc)));

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([Progress.init(), Attempt.init()]);
});
after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

// ---------- configuration ----------
test('assessment config has the agreed defaults and is immutable', () => {
  assert.deepEqual({ ...config }, {
    passPercentage: 70, questionCount: 20, durationMinutes: 30, maxAttempts: null, cooldownMinutes: 60,
    minBankSize: 60, difficultyMix: { easy: 0.3, medium: 0.5, hard: 0.2 },
    negativeMarking: false, randomizeQuestions: true, randomizeOptions: true,
  });
  assert.ok(Object.isFrozen(config.difficultyMix));
  assert.ok(Object.isFrozen(config));
  assert.deepEqual(snapshotOf(), {
    passPercentage: 70, questionCount: 20, durationMinutes: 30, negativeMarking: false, randomizeQuestions: true, randomizeOptions: true,
  });
});

test('snapshotOf returns an independent copy', () => {
  const snap = snapshotOf();
  snap.passPercentage = 99;
  assert.equal(config.passPercentage, 70);
});

// ---------- CandidateDomainProgress ----------
test('progress: valid record gets defaults', async () => {
  const p = new Progress({ user, domain });
  await p.validate();
  assert.equal(p.highestClearedLevel, 0);
  assert.deepEqual([...p.completedLevels], []);
});

test('progress: required fields and invalid levels', async () => {
  await assert.rejects(new Progress({ domain }).validate(), /user/);
  await assert.rejects(new Progress({ user }).validate(), /domain/);
  for (const bad of [-1, 1.5, 'abc']) await assert.rejects(new Progress({ user, domain, highestClearedLevel: bad }).validate(), /highestClearedLevel/, String(bad));
});

test('progress: duplicate completedLevels rejected, distinct accepted', async () => {
  const dup = oid();
  await assert.rejects(new Progress({ user, domain, completedLevels: [dup, dup] }).validate(), /duplicates/);
  await new Progress({ user, domain, highestClearedLevel: 2, completedLevels: [oid(), oid()] }).validate();
});

test('progress: unique per user+domain, but other domains/users are independent', async () => {
  await Progress.create({ user, domain });
  await assert.rejects(Progress.create({ user, domain }), (e) => e.code === 11000);
  await Progress.create({ user, domain: oid() });
  await Progress.create({ user: oid(), domain });
});

// ---------- AssessmentAttempt: valid ----------
test('attempt: valid in-progress attempt', async () => {
  const a = new Attempt(validAttempt());
  await a.validate();
  assert.equal(a.status, 'in-progress');
  assert.equal(a.isActive, true);
  assert.deepEqual([a.correctCount, a.score, a.percentage, a.passed], [0, 0, 0, false]);
  assert.equal(a.answers.length, 0);
});

test('attempt: valid submitted attempt (with answers, one unanswered)', async () => {
  const a = new Attempt(validAttempt({
    status: 'submitted', submittedAt: plus(20), correctCount: 1, score: 1, percentage: 50, passed: false,
    answers: [{ questionId: q1, selectedOptionIndex: 1, answeredAt: plus(5) }, { questionId: q2, selectedOptionIndex: null }],
  }));
  await a.validate();
  assert.equal(a.isActive, false);
});

test('attempt: valid expired attempt (with or without submittedAt)', async () => {
  await new Attempt(validAttempt({ status: 'expired' })).validate();
  await new Attempt(validAttempt({ status: 'expired', submittedAt: plus(31) })).validate();
});

// ---------- AssessmentAttempt: invalid ----------
test('attempt: missing required fields', async () => {
  for (const f of ['user', 'domain', 'level', 'attemptNumber', 'startedAt', 'expiresAt', 'totalQuestions', 'configSnapshot', 'questions']) {
    const doc = validAttempt();
    delete doc[f];
    await invalid(doc, new RegExp(`^${f}`));
  }
});

test('attempt: invalid attemptNumber / totalQuestions / status', async () => {
  for (const n of [0, -1, 1.5, 'x']) await invalid(validAttempt({ attemptNumber: n }), /attemptNumber/);
  for (const n of [0, -2, 2.5]) await invalid(validAttempt({ totalQuestions: n }), /totalQuestions/);
  await invalid(validAttempt({ status: 'passed' }), /status/);
  await invalid(validAttempt({ totalQuestions: 3 }), /totalQuestions/); // must match snapshot count
});

test('attempt: invalid question snapshots', async () => {
  await invalid(validAttempt({ questions: [] }), /questions/);
  await invalid(validAttempt({ questions: [{ ...snapQ(q1), questionId: undefined }, snapQ(q2)] }), /questionId/);
  await invalid(validAttempt({ questions: [{ ...snapQ(q1), questionText: '' }, snapQ(q2)] }), /questionText/);
  for (const options of [['a', 'b', 'c'], ['a', 'b', 'c', 'd', 'e'], ['a', 'b', 'c', ''], []]) {
    await invalid(validAttempt({ questions: [{ ...snapQ(q1), options }, snapQ(q2)] }), /options/);
  }
  for (const i of [-1, 4, 1.5, undefined]) await invalid(validAttempt({ questions: [{ ...snapQ(q1), correctOptionIndex: i }, snapQ(q2)] }), /correctOptionIndex/);
});

test('attempt: invalid selectedOptionIndex and answers', async () => {
  for (const i of [-1, 4, 1.5]) await invalid(validAttempt({ answers: [{ questionId: q1, selectedOptionIndex: i }] }), /selectedOptionIndex/);
  await invalid(validAttempt({ answers: [{ selectedOptionIndex: 1 }] }), /answers/);
  await invalid(validAttempt({ answers: [{ questionId: oid(), selectedOptionIndex: 1 }] }), /answers/); // not in this attempt
});

test('attempt: duplicate question IDs in snapshots and answers', async () => {
  await invalid(validAttempt({ questions: [snapQ(q1), snapQ(q1, 'Another text')] }), /questions/);
  await invalid(validAttempt({ answers: [{ questionId: q1, selectedOptionIndex: 0 }, { questionId: q1, selectedOptionIndex: 1 }] }), /answers/);
});

test('attempt: invalid percentage, score and correctCount', async () => {
  for (const p of [-1, 100.5, 101]) await invalid(validAttempt({ percentage: p }), /percentage/);
  for (const s of [-1, 1.5]) await invalid(validAttempt({ score: s }), /score/);
  for (const c of [-1, 0.5]) await invalid(validAttempt({ correctCount: c }), /correctCount/);
  await invalid(validAttempt({ correctCount: 3 }), /correctCount/); // more than totalQuestions
  await invalid(validAttempt({ passed: 'maybe' }), /passed/);
});

test('attempt: invalid dates', async () => {
  await invalid(validAttempt({ expiresAt: t0 }), /expiresAt/);
  await invalid(validAttempt({ expiresAt: plus(-5) }), /expiresAt/);
  await invalid(validAttempt({ startedAt: 'not a date' }), /startedAt/);
  await invalid(validAttempt({ status: 'submitted', submittedAt: plus(-1) }), /submittedAt/);
  await invalid(validAttempt({ status: 'submitted' }), /submittedAt/); // submitted needs a timestamp
  await invalid(validAttempt({ status: 'in-progress', submittedAt: plus(5) }), /submittedAt/);
});

test('attempt: invalid configSnapshot', async () => {
  const good = snapshotOf();
  await invalid(validAttempt({ configSnapshot: undefined }), /configSnapshot/);
  for (const bad of [
    { passPercentage: 101 }, { passPercentage: -1 }, { questionCount: 0 }, { questionCount: 2.5 }, { durationMinutes: 0 },
    { negativeMarking: 'maybe' }, { randomizeQuestions: undefined }, { randomizeOptions: undefined }, { passPercentage: undefined },
  ]) {
    await invalid(validAttempt({ configSnapshot: { ...good, ...bad } }), /configSnapshot/);
  }
});

// ---------- indexes, retakes, permanence ----------
test('attempts: retakes allowed, numbers unique, one active attempt per level', async () => {
  const u = oid();
  const base = (n, status = 'submitted') => validAttempt({ user: u, attemptNumber: n, status, submittedAt: status === 'submitted' ? plus(10) : undefined });
  await Attempt.create(base(1));
  await Attempt.create(base(2)); // retake: same user+level, new number
  await Attempt.create(base(3, 'expired'));
  await assert.rejects(Attempt.create(base(2)), (e) => e.code === 11000); // attemptNumber reused

  await Attempt.create(base(4, 'in-progress'));
  await assert.rejects(Attempt.create(base(5, 'in-progress')), (e) => e.code === 11000); // second active attempt
  await Attempt.create({ ...base(1, 'in-progress'), user: oid() }); // other users unaffected
  await Attempt.create({ ...base(5, 'in-progress'), level: oid() }); // other levels unaffected
  assert.equal(await Attempt.countDocuments({ user: u }), 5);
});

test('attempts: no TTL index; history persists; snapshot unaffected by question bank edits', async () => {
  const indexes = await Attempt.collection.indexes();
  assert.ok(indexes.length >= 4);
  assert.ok(indexes.every((i) => i.expireAfterSeconds === undefined), 'attempts must never expire automatically');

  const d = await Domain.create({ name: 'History Domain' });
  const l = await Level.create({ domain: d._id, levelNumber: 1, name: 'L1' });
  const q = await Question.create({ domain: d._id, level: l._id, questionText: 'Original text', options: ['a', 'b', 'c', 'd'], correctAnswer: 0 });
  const u = await User.create({ name: 'Hist', email: 'hist@example.com', password: 'Password123' });
  const attempt = await Attempt.create(validAttempt({
    user: u._id, domain: d._id, level: l._id, totalQuestions: 1,
    questions: [{ questionId: q._id, questionText: q.questionText, options: ['d', 'c', 'b', 'a'], correctOptionIndex: 3 }],
    status: 'expired',
  }));

  await Question.updateOne({ _id: q._id }, { questionText: 'Edited later', options: ['w', 'x', 'y', 'z'], correctAnswer: 2 });
  await Question.deleteOne({ _id: q._id });
  await Level.updateOne({ _id: l._id }, { isActive: false });

  const stored = await Attempt.findById(attempt._id).select('+questions.correctOptionIndex');
  assert.equal(stored.questions[0].questionText, 'Original text');
  assert.deepEqual([...stored.questions[0].options], ['d', 'c', 'b', 'a']);
  assert.equal(stored.questions[0].correctOptionIndex, 3);
});

test('attempts: configSnapshot is independent of the live config', async () => {
  const a = await Attempt.create(validAttempt({ user: oid(), configSnapshot: { ...snapshotOf(), passPercentage: 55, questionCount: 2 } }));
  assert.equal((await Attempt.findById(a._id)).configSnapshot.passPercentage, 55);
  assert.equal(config.passPercentage, 70);
});

test('attempts: correctOptionIndex is excluded from default queries', async () => {
  const a = await Attempt.create(validAttempt({ user: oid() }));
  const plain = await Attempt.findById(a._id);
  assert.equal(plain.questions[0].correctOptionIndex, undefined);
  assert.equal(JSON.stringify(plain).includes('correctOptionIndex'), false);
  const withKey = await Attempt.findById(a._id).select('+questions.correctOptionIndex');
  assert.equal(withKey.questions[0].correctOptionIndex, 1);
});
