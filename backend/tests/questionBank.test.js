process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

// Phase 9: question bank administration - edit/retire, content locking (reservation), bulk import, readiness, CLI.
// Assessment starts run at PRODUCTION settings (60-question banks, 18/30/12, 20 questions, cooldown).
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/User');
const Domain = require('../src/models/Domain');
const Level = require('../src/models/Level');
const Question = require('../src/models/Question');
const Enrollment = require('../src/models/CandidateDomainEnrollment');
const Progress = require('../src/models/CandidateDomainProgress');
const Attempt = require('../src/models/AssessmentAttempt');
const Certificate = require('../src/models/Certificate');
const Score = require('../src/models/CandidateDomainScore');
const { setStartHookForTests, setConfigOverrideForTests } = require('../src/services/assessment.service');
const { setQuestionBankHookForTests } = require('../src/services/questionBank.service');

let server;
let base;
let adminCookie;
let seq = 0;

const send = (method, p, body, cookie) =>
  fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];
const admin = async (method, p, body) => {
  const res = await send(method, p, body, adminCookie);
  return { status: res.status, body: await res.json() };
};
const oid = () => new mongoose.Types.ObjectId();

const item = (difficulty = 'medium', over = {}) => {
  seq += 1;
  return { questionText: `Bank question ${seq} (${difficulty})`, options: [`${seq}-a`, `${seq}-b`, `${seq}-c`, `${seq}-d`], correctAnswer: seq % 4, explanation: `Because ${seq}`, difficulty, ...over };
};
const items = ([e, m, h]) => [...Array.from({ length: e }, () => item('easy')), ...Array.from({ length: m }, () => item('medium')), ...Array.from({ length: h }, () => item('hard'))];

async function makeLevel(name, bank = null) {
  const domain = await Domain.create({ name: `${name} ${++seq}` });
  const level = await Level.create({ domain: domain._id, levelNumber: 1, name: `${name} L1` });
  if (bank) await Question.insertMany(items(bank).map((q) => ({ ...q, domain: domain._id, level: level._id })));
  return { domain, level };
}
async function candidate(d) {
  const email = `qb${++seq}@example.com`;
  const cookie = cookieOf(await send('POST', '/api/auth/register', { name: 'Bank Cand', email, password: 'Password123' }));
  const u = await User.findOne({ email });
  await Enrollment.create({ user: u._id, domain: d.domain._id });
  return { cookie, id: u._id };
}
const start = (c, d) => send('POST', '/api/assessments/start', { domainId: String(d.domain._id), levelId: String(d.level._id) }, c.cookie);
async function startOk(c, d) {
  const res = await start(c, d);
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  return body.data.assessment.attemptId;
}
async function answerAndSubmit(c, attemptId, correct) {
  const a = await Attempt.findById(attemptId).select('+questions.correctOptionIndex');
  const answers = a.questions.map((q, i) => ({ questionId: String(q.questionId), selectedOptionIndex: i < correct ? q.correctOptionIndex : (q.correctOptionIndex + 1) % 4 }));
  assert.equal((await send('PUT', `/api/assessments/${attemptId}/answers`, { answers }, c.cookie)).status, 200);
  const res = await send('POST', `/api/assessments/${attemptId}/submit`, undefined, c.cookie);
  assert.equal(res.status, 200);
  return (await res.json()).data.result;
}
const snapshotOf = async (attemptId, questionId) =>
  (await Attempt.findById(attemptId).select('+questions.correctOptionIndex').lean()).questions.find((q) => String(q.questionId) === String(questionId));
const difficultyCounts = async (ids) => {
  const qs = await Question.find({ _id: { $in: ids } }).select('difficulty').lean();
  return ['easy', 'medium', 'hard'].map((d) => qs.filter((q) => q.difficulty === d).length);
};

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.init(), Domain.init(), Level.init(), Question.init(), Enrollment.init(), Progress.init(), Attempt.init(), Certificate.init(), Score.init()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  await User.create({ name: 'Bank Admin', email: 'bank-admin@example.com', password: 'Password123', role: 'admin' });
  adminCookie = cookieOf(await send('POST', '/api/auth/login', { email: 'bank-admin@example.com', password: 'Password123' }));
});

afterEach(() => {
  setStartHookForTests(null);
  setQuestionBankHookForTests(null);
  setConfigOverrideForTests(null);
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

// ================= access =================
test('A. every new route is admin-only', async () => {
  const d = await makeLevel('Access', [1, 1, 1]);
  const q = await Question.findOne({ level: d.level._id });
  const c = await candidate(d);
  const routes = [
    ['PATCH', `/api/admin/questions/${q._id}`, { explanation: 'x' }],
    ['POST', `/api/admin/levels/${d.level._id}/questions/bulk`, { questions: [item()] }],
    ['GET', `/api/admin/levels/${d.level._id}/readiness`],
    ['GET', '/api/admin/readiness'],
  ];
  for (const [m, p, b] of routes) {
    assert.equal((await send(m, p, b)).status, 401, `${m} ${p} anonymous`);
    assert.equal((await send(m, p, b, c.cookie)).status, 403, `${m} ${p} candidate`);
    assert.ok([200, 201].includes((await send(m, p, b, adminCookie)).status), `${m} ${p} admin`);
  }
});

// ================= edit / retire =================
test('E. editing an unused question (all fields) returns the admin view and readiness', async () => {
  const d = await makeLevel('Edit', [1, 1, 1]);
  const q = await Question.findOne({ level: d.level._id, difficulty: 'easy' });
  const r = await admin('PATCH', `/api/admin/questions/${q._id}`, { questionText: 'A brand new question text', options: ['w', 'x', 'y', 'z'], correctAnswer: 3, difficulty: 'hard', explanation: 'New why' });
  assert.equal(r.status, 200);
  const v = r.body.data.question;
  assert.deepEqual([v.questionText, v.options, v.correctAnswer, v.difficulty, v.explanation, v.contentLockedAt], ['A brand new question text', ['w', 'x', 'y', 'z'], 3, 'hard', 'New why', null]);
  assert.deepEqual(r.body.data.readiness.active, { total: 3, easy: 0, medium: 1, hard: 2 });
});

test('E. edit validation: 400 / 404 / 409', async () => {
  const d = await makeLevel('Edit Validation', [1, 1, 1]);
  const [q1, q2] = await Question.find({ level: d.level._id });
  const p = `/api/admin/questions/${q1._id}`;
  const cases = [
    [{ options: ['a', 'b', 'c', 'd'] }, /correctAnswer is required when options change/],
    [{ level: String(d.level._id) }, /Unexpected field/],
    [{ domain: String(d.domain._id) }, /Unexpected field/],
    [{}, /at least one field/],
    [{ difficulty: 'impossible' }, /difficulty must be one of/],
    [{ correctAnswer: 4 }, /correctAnswer must be/],
    [{ options: ['a', 'a', 'b', 'c'], correctAnswer: 0 }, /options must be unique/],
    [{ isActive: 'no' }, /isActive must be a boolean/],
  ];
  for (const [body, msg] of cases) {
    const r = await admin('PATCH', p, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.body.message, msg);
  }
  assert.equal((await admin('PATCH', '/api/admin/questions/nope', { explanation: 'x' })).status, 400);
  assert.equal((await admin('PATCH', `/api/admin/questions/${oid()}`, { explanation: 'x' })).status, 404);
  const dup = await admin('PATCH', p, { questionText: q2.questionText });
  assert.equal(dup.status, 409);
  assert.match(dup.body.message, /same text/);
});

test('L3/L7. a used question: content edits 409 (all or nothing); explanation, difficulty, isActive stay editable', async () => {
  const d = await makeLevel('Used', [18, 30, 12]);
  const c = await candidate(d);
  const attemptId = await startOk(c, d);
  await answerAndSubmit(c, attemptId, 18);
  const used = (await Attempt.findById(attemptId)).questions[0].questionId;
  const p = `/api/admin/questions/${used}`;
  const before = await Question.findById(used).select('+correctAnswer +explanation').lean();
  assert.ok(before.contentLockedAt instanceof Date);
  for (const body of [{ questionText: 'Changed text here' }, { options: ['1', '2', '3', '4'], correctAnswer: 0 }, { correctAnswer: (before.correctAnswer + 1) % 4 }, { questionText: 'Mixed change', explanation: 'mixed' }]) {
    const r = await admin('PATCH', p, body);
    assert.equal(r.status, 409, JSON.stringify(body));
    assert.match(r.body.message, /Retire it/);
  }
  const unchanged = await Question.findById(used).select('+correctAnswer +explanation').lean();
  assert.deepEqual([unchanged.questionText, unchanged.options, unchanged.correctAnswer, unchanged.explanation], [before.questionText, before.options, before.correctAnswer, before.explanation]);
  assert.equal((await admin('PATCH', p, { explanation: 'Better explanation' })).status, 200);
  assert.equal((await admin('PATCH', p, { difficulty: before.difficulty === 'hard' ? 'easy' : 'hard' })).status, 200);
  const retired = await admin('PATCH', p, { isActive: false });
  assert.deepEqual([retired.status, retired.body.data.question.isActive], [200, false]);
  assert.equal((await admin('PATCH', p, { isActive: true })).status, 200);
});

test('L4. legacy attempt (no lock recorded): content edit is refused and the question gets locked', async () => {
  const d = await makeLevel('Legacy', [1, 1, 1]);
  const q = await Question.findOne({ level: d.level._id });
  await Attempt.collection.insertOne({
    user: oid(), domain: d.domain._id, level: d.level._id, attemptNumber: 1, status: 'submitted', startedAt: new Date(Date.now() - 7200000), expiresAt: new Date(Date.now() - 5400000),
    submittedAt: new Date(Date.now() - 6000000), totalQuestions: 1, correctCount: 1, score: 1, percentage: 100, passed: true,
    configSnapshot: { passPercentage: 70, questionCount: 1, durationMinutes: 30, negativeMarking: false, randomizeQuestions: true, randomizeOptions: true },
    questions: [{ questionId: q._id, questionText: q.questionText, options: q.options, correctOptionIndex: 0 }], answers: [],
  });
  assert.equal(q.contentLockedAt, null);
  const r = await admin('PATCH', `/api/admin/questions/${q._id}`, { questionText: 'Rewritten legacy question' });
  assert.equal(r.status, 409);
  assert.ok((await Question.findById(q._id)).contentLockedAt instanceof Date);
});

// ================= locking interleavings (reservation boundary) =================
test('L1. admin content edit wins before the lock: the attempt snapshots the UPDATED content', async () => {
  const d = await makeLevel('Edit Wins', [18, 30, 12]);
  const c = await candidate(d);
  let target = null;
  let editStatus = null;
  setStartHookForTests(async (point, ctx) => {
    if (point !== 'selected' || target) return;
    target = ctx.questionIds[0];
    const r = await admin('PATCH', `/api/admin/questions/${target}`, { questionText: 'Edited before reservation', options: ['p', 'q', 'r', 's'], correctAnswer: 2 });
    editStatus = r.status;
  });
  const attemptId = await startOk(c, d);
  assert.equal(editStatus, 200);
  const snap = await snapshotOf(attemptId, target);
  assert.equal(snap.questionText, 'Edited before reservation');
  assert.deepEqual([...snap.options].sort(), ['p', 'q', 'r', 's']);
  assert.equal(snap.options[snap.correctOptionIndex], 'r'); // the new answer, in displayed order
  assert.ok((await Question.findById(target)).contentLockedAt instanceof Date);
  assert.equal((await admin('PATCH', `/api/admin/questions/${target}`, { questionText: 'Second edit' })).status, 409);
});

test('L2. the lock wins: a content edit after reservation is 409 and the snapshot equals the stored content', async () => {
  const d = await makeLevel('Lock Wins', [18, 30, 12]);
  const c = await candidate(d);
  let editStatus = null;
  let target = null;
  setStartHookForTests(async (point, ctx) => {
    if (point === 'selected' && !target) target = ctx.questionIds[0];
    if (point !== 'before-insert' || editStatus) return;
    editStatus = (await admin('PATCH', `/api/admin/questions/${target}`, { questionText: 'Too late edit', options: ['p', 'q', 'r', 's'], correctAnswer: 1 })).status;
  });
  const attemptId = await startOk(c, d);
  assert.equal(editStatus, 409);
  const stored = await Question.findById(target).select('+correctAnswer').lean();
  const snap = await snapshotOf(attemptId, target);
  assert.equal(snap.questionText, stored.questionText);
  assert.deepEqual([...snap.options].sort(), [...stored.options].sort());
  assert.equal(snap.options[snap.correctOptionIndex], stored.options[stored.correctAnswer]);
});

test('L5. a question retired before the lock is excluded (selection retries); quotas still hold', async () => {
  const d = await makeLevel('Retire Before Lock', [19, 31, 13]);
  const c = await candidate(d);
  let retired = null;
  setStartHookForTests(async (point, ctx) => {
    if (point !== 'selected' || retired) return;
    retired = ctx.questionIds[0];
    assert.equal((await admin('PATCH', `/api/admin/questions/${retired}`, { isActive: false })).status, 200);
  });
  const attemptId = await startOk(c, d);
  const ids = (await Attempt.findById(attemptId)).questions.map((q) => String(q.questionId));
  assert.ok(!ids.includes(retired));
  assert.deepEqual(await difficultyCounts(ids), [6, 10, 4]);
});

test('L6. a start that fails after locking leaves its questions locked (conservative), and creates no attempt', async () => {
  const d = await makeLevel('Fail After Lock', [18, 30, 12]);
  const c = await candidate(d);
  let reserved = null;
  setStartHookForTests(async (point, ctx) => {
    if (point === 'selected') reserved = ctx.questionIds;
    if (point === 'before-insert') throw new Error('simulated crash after locking');
  });
  const res = await start(c, d);
  assert.equal(res.status, 500);
  assert.equal(await Attempt.countDocuments({ user: c.id }), 0);
  const locked = await Question.countDocuments({ _id: { $in: reserved }, contentLockedAt: { $ne: null } });
  assert.equal(locked, 20);
  assert.equal(await Question.countDocuments({ level: d.level._id, contentLockedAt: { $ne: null } }), 20); // nothing else
});

test('R. metadata changes AFTER reservation: the attempt keeps its snapshot; readiness and future selection follow the change', async () => {
  const d = await makeLevel('After Reservation', [19, 31, 13]);
  const c = await candidate(d);
  let regraded = null;
  let retired = null;
  setStartHookForTests(async (point, ctx) => {
    if (point === 'selected' && !regraded) [regraded, retired] = ctx.questionIds;
    if (point !== 'before-insert' || !regraded) return;
    const reg = await Question.findById(regraded);
    assert.equal((await admin('PATCH', `/api/admin/questions/${regraded}`, { difficulty: reg.difficulty === 'hard' ? 'easy' : 'hard', explanation: 'reviewed' })).status, 200);
    assert.equal((await admin('PATCH', `/api/admin/questions/${retired}`, { isActive: false })).status, 200);
  });
  const attemptId = await startOk(c, d);
  setStartHookForTests(null);
  const attempt = await Attempt.findById(attemptId).select('+questions.correctOptionIndex').lean();
  assert.equal(attempt.questions.length, 20);
  const ids = attempt.questions.map((q) => String(q.questionId));
  assert.ok(ids.includes(regraded) && ids.includes(retired)); // reserved snapshot kept as is
  const result = await answerAndSubmit(c, attemptId, 20);
  assert.deepEqual([result.totalQuestions, result.correctCount, result.passed], [20, 20, true]); // scored from its snapshot

  const r = await admin('GET', `/api/admin/levels/${d.level._id}/readiness`);
  assert.equal(r.body.data.readiness.inactive, 1);
  assert.equal(r.body.data.readiness.active.total, 62);
  const c2 = await candidate(d);
  const next = await startOk(c2, d);
  const nextIds = (await Attempt.findById(next)).questions.map((q) => String(q.questionId));
  assert.ok(!nextIds.includes(retired)); // future selection no longer uses the retired question
  assert.deepEqual(await difficultyCounts(nextIds), [6, 10, 4]); // quotas computed with the NEW difficulty
});

test('D. retiring below the minimum: level not ready for new starts; an in-progress attempt is unaffected', async () => {
  const d = await makeLevel('Below Minimum', [18, 30, 12]);
  const c1 = await candidate(d);
  const running = await startOk(c1, d);
  const easy = await Question.findOne({ level: d.level._id, difficulty: 'easy' });
  const r = await admin('PATCH', `/api/admin/questions/${easy._id}`, { isActive: false });
  assert.deepEqual([r.status, r.body.data.readiness.ready, r.body.data.readiness.shortfall.easy], [200, false, 1]);
  const c2 = await candidate(d);
  const blocked = await start(c2, d);
  assert.equal(blocked.status, 409);
  const result = await answerAndSubmit(c1, running, 16);
  assert.deepEqual([result.totalQuestions, result.percentage, result.passed], [20, 80, true]);
});

test('H. edits never change history, scores, certificates or domain scores of past attempts', async () => {
  const d = await makeLevel('History Safe', [18, 30, 12]);
  const c = await candidate(d);
  const attemptId = await startOk(c, d);
  await answerAndSubmit(c, attemptId, 17);
  const read = async () => ({
    history: (await (await send('GET', `/api/assessments/history/${attemptId}`, undefined, c.cookie)).json()).data.result,
    cert: await Certificate.findOne({ user: c.id }).lean(),
    score: (await Score.findOne({ user: c.id }).lean()).scoreE4,
  });
  const before = await read();
  for (const q of (await Attempt.findById(attemptId)).questions.slice(0, 5)) {
    assert.equal((await admin('PATCH', `/api/admin/questions/${q.questionId}`, { explanation: 'edited', difficulty: 'hard', isActive: false })).status, 200);
  }
  assert.deepEqual(await read(), before);
});

// ================= bulk import =================
test('B8. bulk import of 60 valid questions makes the level ready; a start then succeeds at production settings', async () => {
  const d = await makeLevel('Bulk Ready');
  const r = await admin('POST', `/api/admin/levels/${d.level._id}/questions/bulk`, { questions: items([18, 30, 12]) });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.data.inserted.length, r.body.data.skipped.length, r.body.data.readiness.ready], [60, 0, true]);
  assert.ok(r.body.data.inserted.every((x, i) => x.index === i && /^[0-9a-f]{24}$/.test(x.id)));
  const q = await Question.findById(r.body.data.inserted[0].id).lean();
  assert.deepEqual([String(q.domain), q.source, q.contentLockedAt], [String(d.domain._id), 'manual', null]);
  await startOk(await candidate(d), d);
});

test('B1. validation failure inserts nothing (invalid item, in-batch duplicate, same-text conflict)', async () => {
  const d = await makeLevel('Bulk Invalid', [1, 1, 1]);
  const existing = await Question.findOne({ level: d.level._id }).select('+correctAnswer +explanation').lean();
  const a = item();
  const batch = [
    item(),
    { ...item(), correctAnswer: 9 },
    { ...a },
    { ...a, options: ['m1', 'm2', 'm3', 'm4'] }, // same text as item 2
    { questionText: existing.questionText, options: ['n1', 'n2', 'n3', 'n4'], correctAnswer: 0 }, // conflicts with stored
    { ...item(), domain: String(d.domain._id) },
  ];
  const countBefore = await Question.countDocuments();
  const r = await admin('POST', `/api/admin/levels/${d.level._id}/questions/bulk`, { questions: batch });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /no questions were inserted/);
  assert.deepEqual(r.body.data.errors.map((e) => e.index), [1, 3, 4, 5]);
  assert.match(r.body.data.errors[1].messages[0], /duplicates item 2/);
  assert.match(r.body.data.errors[2].messages[0], /conflicts with existing question/);
  assert.equal(await Question.countDocuments(), countBefore);
});

test('B10/B5. dry run writes nothing; re-running an identical import skips everything (idempotent)', async () => {
  const d = await makeLevel('Bulk Dry');
  const batch = items([18, 30, 12]);
  const dry = await admin('POST', `/api/admin/levels/${d.level._id}/questions/bulk`, { questions: batch, dryRun: true });
  assert.equal(dry.status, 200);
  assert.deepEqual([dry.body.data.dryRun, dry.body.data.wouldInsert.length, dry.body.data.inserted.length, dry.body.data.readiness.ready], [true, 60, 0, true]);
  assert.equal(await Question.countDocuments({ level: d.level._id }), 0);
  assert.equal((await admin('POST', `/api/admin/levels/${d.level._id}/questions/bulk`, { questions: batch })).status, 201);
  const again = await admin('POST', `/api/admin/levels/${d.level._id}/questions/bulk`, { questions: batch });
  assert.equal(again.status, 200);
  assert.deepEqual([again.body.data.inserted.length, again.body.data.skipped.length], [0, 60]);
  assert.ok(again.body.data.skipped.every((s) => s.reason === 'already-exists'));
  assert.equal(await Question.countDocuments({ level: d.level._id }), 60);
});

test('B11. batch limits and envelope validation', async () => {
  const d = await makeLevel('Bulk Limits');
  const p = `/api/admin/levels/${d.level._id}/questions/bulk`;
  assert.equal((await admin('POST', p, { questions: items([0, 201, 0]) })).status, 400);
  assert.equal((await admin('POST', p, { questions: [] })).status, 400);
  assert.equal((await admin('POST', p, { questions: [item()], extra: 1 })).status, 400);
  assert.equal((await admin('POST', p, { questions: [item()], dryRun: 'yes' })).status, 400);
  assert.equal((await admin('POST', `/api/admin/levels/${oid()}/questions/bulk`, { questions: [item()] })).status, 404);
  assert.equal((await admin('POST', '/api/admin/levels/nope/questions/bulk', { questions: [item()] })).status, 400);
  assert.equal(await Question.countDocuments({ level: d.level._id }), 0);
});

test('B2. a concurrent duplicate during the write is reported as skipped; the other items are inserted', async () => {
  const d = await makeLevel('Bulk Concurrent');
  const batch = items([0, 5, 0]);
  let competitorId = null;
  setQuestionBankHookForTests(async (point) => {
    if (point !== 'before-insert') return;
    const q = await Question.create({ ...batch[2], level: d.level._id, domain: d.domain._id }); // someone else inserts item 2 first
    competitorId = String(q._id);
  });
  const r = await admin('POST', `/api/admin/levels/${d.level._id}/questions/bulk`, { questions: batch });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.data.inserted.map((x) => x.index), [0, 1, 3, 4]);
  assert.deepEqual(r.body.data.skipped, [{ index: 2, reason: 'concurrent-duplicate', existingId: competitorId }]);
  assert.equal(await Question.countDocuments({ level: d.level._id }), 5);
  assert.equal(await Question.countDocuments({ level: d.level._id, questionText: batch[2].questionText }), 1);
});

test('B3. two simultaneous identical imports never create duplicates; counts add up', async () => {
  const d = await makeLevel('Bulk Twins');
  const batch = items([6, 10, 4]);
  const [r1, r2] = await Promise.all([1, 2].map(() => admin('POST', `/api/admin/levels/${d.level._id}/questions/bulk`, { questions: batch })));
  for (const r of [r1, r2]) {
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
    assert.equal(r.body.data.inserted.length + r.body.data.skipped.length, 20);
  }
  const insertedIdx = [...r1.body.data.inserted, ...r2.body.data.inserted].map((x) => x.index).sort((a, b) => a - b);
  assert.deepEqual(insertedIdx, Array.from({ length: 20 }, (_, i) => i)); // each item inserted exactly once
  assert.equal(await Question.countDocuments({ level: d.level._id }), 20);
});

test('B4. unexpected database errors are 500, never reported as success; a rerun is safe', async (t) => {
  t.mock.method(console, 'error', () => {});
  const d = await makeLevel('Bulk Failure');
  const p = `/api/admin/levels/${d.level._id}/questions/bulk`;
  const batch = items([0, 4, 0]);
  const original = Question.insertMany.bind(Question);

  const diskFailure = t.mock.method(Question, 'insertMany', () => Promise.reject(Object.assign(new Error('disk failure'), { code: 13 })));
  let r = await admin('POST', p, { questions: batch });
  diskFailure.mock.restore();
  assert.deepEqual([r.status, r.body.success, r.body.data], [500, false, undefined]);
  assert.equal(await Question.countDocuments({ level: d.level._id }), 0);

  // Mixed: one document written, then a duplicate-key error AND an unrelated error.
  const mixed = t.mock.method(Question, 'insertMany', async (docs) => {
    await original(docs.slice(0, 1));
    const err = new Error('bulk write failed');
    err.writeErrors = [{ code: 11000, errmsg: 'E11000 duplicate key error index: level_1_questionText_1 dup key' }, { code: 121, errmsg: 'Document failed validation' }];
    throw err;
  });
  r = await admin('POST', p, { questions: batch });
  assert.deepEqual([r.status, r.body.success], [500, false]);
  assert.equal(await Question.countDocuments({ level: d.level._id }), 1); // what was written stays (no transactions)

  mixed.mock.restore();
  r = await admin('POST', p, { questions: batch }); // rerun: idempotent
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.data.inserted.length, r.body.data.skipped.length, r.body.data.skipped[0].reason], [3, 1, 'already-exists']);
  assert.equal(await Question.countDocuments({ level: d.level._id }), 4);
});

// ================= readiness and listing =================
test('Readiness: exact counts from the 8H rules (production 60 / 18 / 30 / 12)', async () => {
  const d = await makeLevel('Readiness', [18, 30, 12]);
  await Question.insertMany([item('easy', { isActive: false }), item('hard', { isActive: false })].map((q) => ({ ...q, domain: d.domain._id, level: d.level._id })));
  const r = (await admin('GET', `/api/admin/levels/${d.level._id}/readiness`)).body.data.readiness;
  assert.deepEqual(
    [r.ready, r.required, r.active, r.shortfall, r.inactive, r.perAttemptQuota],
    [true, { total: 60, easy: 18, medium: 30, hard: 12 }, { total: 60, easy: 18, medium: 30, hard: 12 }, { total: 0, easy: 0, medium: 0, hard: 0 }, 2, { easy: 6, medium: 10, hard: 4 }],
  );
  const small = await makeLevel('Seed Like', [1, 1, 1]);
  const s = (await admin('GET', `/api/admin/levels/${small.level._id}/readiness`)).body.data.readiness;
  assert.deepEqual([s.ready, s.shortfall], [false, { total: 57, easy: 17, medium: 29, hard: 11 }]);
  assert.equal((await admin('GET', `/api/admin/levels/${oid()}/readiness`)).status, 404);
});

test('Readiness overview: every level, one aggregation for the counts', async () => {
  await makeLevel('Overview Ready', [18, 30, 12]);
  const notReady = await makeLevel('Overview Small', [1, 1, 1]);
  let queries = 0;
  mongoose.set('debug', () => { queries += 1; });
  const r = await admin('GET', '/api/admin/readiness');
  mongoose.set('debug', false);
  assert.equal(r.status, 200);
  const levels = await Level.countDocuments();
  assert.equal(r.body.data.readiness.length, levels);
  const small = r.body.data.readiness.find((x) => x.levelId === String(notReady.level._id));
  assert.deepEqual([small.ready, small.active.total, small.domainName.startsWith('Overview Small')], [false, 3, true]);
  assert.ok(queries <= 6, `queries: ${queries}`); // auth user lookup + levels + domains + one aggregation
});

test('List: isActive filter; correctAnswer never reaches candidate endpoints', async () => {
  const d = await makeLevel('List Filter', [2, 0, 0]);
  const [q] = await Question.find({ level: d.level._id });
  await admin('PATCH', `/api/admin/questions/${q._id}`, { isActive: false });
  const inactive = await admin('GET', `/api/admin/questions?levelId=${d.level._id}&isActive=false`);
  assert.deepEqual(inactive.body.data.items.map((x) => String(x.id)), [String(q._id)]);
  assert.equal((await admin('GET', `/api/admin/questions?levelId=${d.level._id}&isActive=true`)).body.data.items.length, 1);
  assert.equal((await admin('GET', '/api/admin/questions?isActive=maybe')).status, 400);
  const c = await candidate(d);
  const text = await (await send('GET', `/api/domains/${d.domain._id}/levels`, undefined, c.cookie)).text();
  assert.doesNotMatch(text, /correctAnswer|explanation|contentLockedAt/);
});

// ================= command line =================
const BACKEND = path.join(__dirname, '..');
function runCli(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['scripts/importQuestions.js', ...args], {
      cwd: BACKEND, timeout: 90000,
      env: { ...process.env, NODE_ENV: 'test', MONGO_URI: process.env.MONGO_URI, JWT_SECRET: process.env.JWT_SECRET },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, killed: Boolean(err?.killed), stdout, stderr }));
  });
}
const lastJson = (stdout) => JSON.parse(stdout.trim().split('\n').pop());
function writeFile(name, content) {
  const file = path.join(os.tmpdir(), `skillcertify-${process.pid}-${name}.json`);
  fs.writeFileSync(file, JSON.stringify(content));
  return file;
}

test('CLI: dry run, import, idempotent rerun, readiness exit codes, multi-batch partial failure, clean exit', async () => {
  const d = await makeLevel('CLI Bank');
  const domainSlug = d.domain.slug;
  const files = [];
  try {
    const small = writeFile('small', { domain: domainSlug, level: 1, questions: items([1, 2, 2]) });
    files.push(small);
    let run = await runCli([small, '--dry-run']);
    assert.deepEqual([run.code, run.killed, lastJson(run.stdout).wouldInsert], [2, false, 5]); // not ready -> 2
    assert.equal(await Question.countDocuments({ level: d.level._id }), 0);
    run = await runCli([small]);
    assert.deepEqual([run.code, lastJson(run.stdout).inserted], [2, 5]);
    run = await runCli([small]);
    assert.deepEqual([run.code, lastJson(run.stdout).inserted, lastJson(run.stdout).skipped], [2, 0, 5]);

    // 250 questions: batch 1 (200) is fine, batch 2 has an invalid item -> exit 1, batch 1 stays imported.
    const big = items([60, 120, 70]);
    big[230] = { ...big[230], correctAnswer: 7 };
    const bigFile = writeFile('big', { domain: domainSlug, level: 1, questions: big });
    files.push(bigFile);
    run = await runCli([bigFile]);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /item 230: correctAnswer must be/);
    assert.match(run.stderr, /earlier batches remain imported/);
    assert.equal(await Question.countDocuments({ level: d.level._id }), 205);
    big[230] = { ...big[230], correctAnswer: 1 };
    fs.writeFileSync(bigFile, JSON.stringify({ domain: domainSlug, level: 1, questions: big }));
    run = await runCli([bigFile]); // fixed: rerun is safe
    const s = lastJson(run.stdout);
    assert.deepEqual([run.code, s.inserted, s.skipped, s.readiness.ready], [0, 50, 200, true]);
    assert.equal(await Question.countDocuments({ level: d.level._id }), 255);

    const dupFile = writeFile('dup', { domain: domainSlug, level: 1, questions: [item(), item()].map((q, i, a) => ({ ...q, questionText: a[0].questionText })) });
    files.push(dupFile);
    run = await runCli([dupFile]);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /Duplicate question texts in the file/);
    assert.equal((await runCli([])).code, 1);
    assert.equal((await runCli([small, '--force'])).code, 1);
    const badDomain = writeFile('baddomain', { domain: 'no-such-domain', level: 1, questions: [item()] });
    files.push(badDomain);
    run = await runCli([badDomain]);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /not found/);
  } finally {
    for (const f of files) fs.rmSync(f, { force: true });
  }
});
