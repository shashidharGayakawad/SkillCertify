process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/User');
const Domain = require('../src/models/Domain');
const Level = require('../src/models/Level');
const Question = require('../src/models/Question');
const Enrollment = require('../src/models/CandidateDomainEnrollment');
const Progress = require('../src/models/CandidateDomainProgress');
const Attempt = require('../src/models/AssessmentAttempt');
const { assessmentConfig } = require('../src/config/assessment');
const { setConfigOverrideForTests, buildQuestionSnapshot } = require('../src/services/assessment.service');

const QCOUNT = 4;
let server;
let base;
let adminCookie;
let seq = 0;
let A; // domain with levels 1-3
let B; // second domain
let L; // [_, L1, L2, L3] of domain A
let BL1;
let BL2;

const send = (method, path, body, cookie) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];
const ghost = () => new mongoose.Types.ObjectId().toString();
const start = (cookie, domain, level, extra = {}) => send('POST', '/api/assessments/start', { domainId: String(domain._id), levelId: String(level._id), ...extra }, cookie);

// Registers a fresh candidate, optionally enrolled in the given domains.
async function candidate(...domains) {
  const email = `c${++seq}@example.com`;
  const cookie = cookieOf(await send('POST', '/api/auth/register', { name: 'Cand', email, password: 'Password123' }));
  const u = await User.findOne({ email });
  for (const d of domains) await Enrollment.create({ user: u._id, domain: d._id });
  return { cookie, id: u._id };
}

async function addQuestions(domain, level, n, tag = 'q') {
  for (let i = 0; i < n; i++) {
    await Question.create({
      domain: domain._id, level: level._id, questionText: `${tag} ${domain.name} L${level.levelNumber} question ${i}`,
      options: [`${tag}${i}-a`, `${tag}${i}-b`, `${tag}${i}-c`, `${tag}${i}-d`], correctAnswer: i % 4, explanation: 'SECRET-EXPLANATION',
    });
  }
}

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.init(), Domain.init(), Level.init(), Question.init(), Enrollment.init(), Progress.init(), Attempt.init()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  await User.create({ name: 'Admin', email: 'admin@example.com', password: 'Password123', role: 'admin' });
  adminCookie = cookieOf(await send('POST', '/api/auth/login', { email: 'admin@example.com', password: 'Password123' }));

  A = await Domain.create({ name: 'Domain A' });
  B = await Domain.create({ name: 'Domain B' });
  L = [null];
  for (const n of [1, 2, 3]) {
    L[n] = await Level.create({ domain: A._id, levelNumber: n, name: `A${n}` });
    await addQuestions(A, L[n], 6);
  }
  BL1 = await Level.create({ domain: B._id, levelNumber: 1, name: 'B1' });
  BL2 = await Level.create({ domain: B._id, levelNumber: 2, name: 'B2' });
  await addQuestions(B, BL1, 6);
  await addQuestions(B, BL2, 6);
});

beforeEach(() => setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT }));

after(async () => {
  setConfigOverrideForTests(null);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

// ---------- auth ----------
test('start: 401 unauthenticated, 403 admin', async () => {
  assert.equal((await start(undefined, A, L[1])).status, 401);
  assert.equal((await start(adminCookie, A, L[1])).status, 403);
  assert.equal((await send('GET', `/api/assessments/${ghost()}`)).status, 401);
  assert.equal((await send('GET', `/api/assessments/${ghost()}`, undefined, adminCookie)).status, 403);
});

test('user is derived from the session; client-supplied user/config fields are rejected', async () => {
  const c = await candidate(A);
  for (const extra of [{ user: String(new mongoose.Types.ObjectId()) }, { userId: ghost() }, { expiresAt: '2099-01-01' }, { durationMinutes: 999 }, { questionCount: 1 }]) {
    assert.equal((await start(c.cookie, A, L[1], extra)).status, 400, JSON.stringify(extra));
  }
  const res = await start(c.cookie, A, L[1]);
  assert.equal(res.status, 201);
  const attempt = await Attempt.findById((await res.json()).data.assessment.attemptId);
  assert.equal(String(attempt.user), String(c.id));
});

test('attempts are private to their owner', async () => {
  const a = await candidate(A);
  const b = await candidate(A);
  const id = (await (await start(a.cookie, A, L[1])).json()).data.assessment.attemptId;
  assert.equal((await send('GET', `/api/assessments/${id}`, undefined, a.cookie)).status, 200);
  assert.equal((await send('GET', `/api/assessments/${id}`, undefined, b.cookie)).status, 404);
  assert.equal((await send('GET', '/api/assessments/not-an-id', undefined, a.cookie)).status, 400);
  assert.equal((await send('GET', `/api/assessments/${ghost()}`, undefined, a.cookie)).status, 404);
});

// ---------- domain / level / enrollment ----------
test('invalid ids and bad bodies', async () => {
  const c = await candidate(A);
  const post = (b) => send('POST', '/api/assessments/start', b, c.cookie);
  const good = { domainId: String(A._id), levelId: String(L[1]._id) };
  for (const body of [{}, [], { domainId: 'x', levelId: good.levelId }, { domainId: good.domainId, levelId: 'x' }, { domainId: good.domainId }, { levelId: good.levelId }, { domainId: { $gt: '' }, levelId: good.levelId }]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await post({ domainId: ghost(), levelId: good.levelId })).status, 404);
  assert.equal((await post({ domainId: good.domainId, levelId: ghost() })).status, 404);
});

test('inactive domain, inactive level, and level of another domain are rejected', async () => {
  const dom = await Domain.create({ name: 'Temp Domain' });
  const lvl = await Level.create({ domain: dom._id, levelNumber: 1, name: 'T1' });
  await addQuestions(dom, lvl, 6, 'tmp');
  const c = await candidate(A, dom);
  assert.equal((await start(c.cookie, dom, lvl)).status, 201);

  await Level.updateOne({ _id: lvl._id }, { isActive: false });
  assert.equal((await start(c.cookie, dom, lvl)).status, 404);
  await Level.updateOne({ _id: lvl._id }, { isActive: true });
  await Domain.updateOne({ _id: dom._id }, { isActive: false });
  assert.equal((await start(c.cookie, dom, lvl)).status, 404);

  assert.equal((await start(c.cookie, A, BL1)).status, 404); // level belongs to domain B
});

test('enrollment is required (and must be for the right domain)', async () => {
  const none = await candidate();
  assert.equal((await start(none.cookie, A, L[1])).status, 403);
  const other = await candidate(B);
  assert.equal((await start(other.cookie, A, L[1])).status, 403);
  assert.equal(await Attempt.countDocuments({ user: other.id }), 0);
});

// ---------- progression ----------
test('level 1 open; level 2 and 3 locked until previous levels are cleared', async () => {
  const c = await candidate(A);
  assert.equal((await start(c.cookie, A, L[2])).status, 403);
  assert.equal((await start(c.cookie, A, L[3])).status, 403);
  assert.equal((await start(c.cookie, A, L[1])).status, 201);

  await Progress.create({ user: c.id, domain: A._id, completedLevels: [L[1]._id] });
  assert.equal((await start(c.cookie, A, L[2])).status, 201);
  assert.equal((await start(c.cookie, A, L[3])).status, 403); // level 2 not cleared: no skipping
});

test('highestClearedLevel alone is not trusted; only completedLevels counts', async () => {
  const c = await candidate(A);
  await Progress.create({ user: c.id, domain: A._id, highestClearedLevel: 2, completedLevels: [] });
  assert.equal((await start(c.cookie, A, L[2])).status, 403);
});

test('progress is independent per domain', async () => {
  const c = await candidate(A, B);
  await Progress.create({ user: c.id, domain: A._id, completedLevels: [L[1]._id, L[2]._id] });
  assert.equal((await start(c.cookie, B, BL2)).status, 403);
  assert.equal((await start(c.cookie, B, BL1)).status, 201);
});

test('retaking a cleared level works and leaves progress untouched', async () => {
  const c = await candidate(A);
  await Progress.create({ user: c.id, domain: A._id, highestClearedLevel: 1, completedLevels: [L[1]._id] });
  assert.equal((await start(c.cookie, A, L[1])).status, 201);
  const p = await Progress.findOne({ user: c.id, domain: A._id });
  assert.deepEqual(p.completedLevels.map(String), [String(L[1]._id)]);
  assert.equal(p.highestClearedLevel, 1);
});

test('an inactive level blocks the prerequisite chain (strict sequential progression)', async () => {
  const dom = await Domain.create({ name: 'Skip Domain' });
  const l1 = await Level.create({ domain: dom._id, levelNumber: 1, name: 'S1' });
  await Level.create({ domain: dom._id, levelNumber: 2, name: 'S2', isActive: false });
  const l3 = await Level.create({ domain: dom._id, levelNumber: 3, name: 'S3' });
  await addQuestions(dom, l3, 6, 'skip');
  const c = await candidate(dom);
  let res = await start(c.cookie, dom, l3);
  assert.equal(res.status, 403); // level 1 not cleared
  assert.equal((await res.json()).message, 'You must pass Level 1 before starting this level.');
  await Progress.create({ user: c.id, domain: dom._id, completedLevels: [l1._id] });
  res = await start(c.cookie, dom, l3);
  assert.equal(res.status, 403); // inactive level 2 can't be skipped
  assert.equal((await res.json()).message, 'Level 2 is currently unavailable. Higher levels unlock after it returns and you pass it.');
  assert.equal(await Attempt.countDocuments({ user: c.id }), 0);
});

// ---------- question bank readiness ----------
test('insufficient questions: clear message, no attempt created (default 20-question config)', async () => {
  setConfigOverrideForTests(null); // production defaults: 20 questions, bank has 6
  assert.equal(assessmentConfig.questionCount, 20);
  const c = await candidate(A);
  const res = await start(c.cookie, A, L[1]);
  const json = await res.json();
  assert.equal(res.status, 409);
  assert.match(json.message, /not ready for assessment yet/);
  assert.equal(await Attempt.countDocuments({ user: c.id }), 0);
});

test('question selection: exact count, only active questions of this domain and level', async () => {
  const dom = await Domain.create({ name: 'Select Domain' });
  const l1 = await Level.create({ domain: dom._id, levelNumber: 1, name: 'X1' });
  const l2 = await Level.create({ domain: dom._id, levelNumber: 2, name: 'X2' });
  await addQuestions(dom, l1, 3, 'good'); // only 3 usable
  await addQuestions(dom, l2, 10, 'otherlevel');
  await addQuestions(A, L[1], 0);
  await Question.create({ domain: dom._id, level: l1._id, questionText: 'inactive one here', options: ['a', 'b', 'c', 'd'], correctAnswer: 0, isActive: false });
  const c = await candidate(dom);
  assert.equal((await start(c.cookie, dom, l1)).status, 409); // 3 active < 4: other levels/domains/inactive don't count

  await addQuestions(dom, l1, 1, 'extra');
  const res = await start(c.cookie, dom, l1);
  assert.equal(res.status, 201);
  const json = await res.json();
  assert.equal(json.data.assessment.questions.length, QCOUNT);
  const ids = json.data.assessment.questions.map((q) => q.questionId);
  const used = await Question.find({ _id: { $in: ids } });
  assert.ok(used.every((q) => q.isActive && String(q.level) === String(l1._id) && String(q.domain) === String(dom._id)));
});

test('assessment has exactly the configured number of questions, no duplicates', async () => {
  const c = await candidate(A);
  const json = await (await start(c.cookie, A, L[1])).json();
  const qs = json.data.assessment.questions;
  assert.equal(qs.length, QCOUNT);
  assert.equal(json.data.assessment.totalQuestions, QCOUNT);
  assert.equal(new Set(qs.map((q) => q.questionId)).size, QCOUNT);
  assert.ok(qs.every((q) => q.options.length === 4));
});

// ---------- randomization ----------
test('option shuffling keeps a valid permutation and a correct answer mapping (unit)', () => {
  const q = { _id: new mongoose.Types.ObjectId(), questionText: 'text here', options: ['w', 'x', 'y', 'z'] };
  for (let i = 0; i < 300; i++) {
    const correctAnswer = i % 4;
    const snap = buildQuestionSnapshot({ ...q, correctAnswer }, { randomizeOptions: true });
    assert.deepEqual([...snap.options].sort(), ['w', 'x', 'y', 'z']);
    assert.equal(snap.options[snap.correctOptionIndex], q.options[correctAnswer]);
  }
  const plain = buildQuestionSnapshot({ ...q, correctAnswer: 2 }, { randomizeOptions: false });
  assert.deepEqual(plain.options, q.options);
  assert.equal(plain.correctOptionIndex, 2);
});

test('stored snapshots map the correct answer after randomization', async () => {
  const c = await candidate(A);
  const id = (await (await start(c.cookie, A, L[1])).json()).data.assessment.attemptId;
  const attempt = await Attempt.findById(id).select('+questions.correctOptionIndex');
  for (const snap of attempt.questions) {
    const orig = await Question.findById(snap.questionId).select('+correctAnswer');
    assert.equal(snap.options.length, 4);
    assert.equal(snap.options[snap.correctOptionIndex], orig.options[orig.correctAnswer]);
    assert.deepEqual([...snap.options].sort(), [...orig.options].sort());
    assert.equal(snap.questionText, orig.questionText);
  }
});

test('randomization settings are respected when disabled', async () => {
  setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT, randomizeQuestions: false, randomizeOptions: false });
  const c = await candidate(A);
  const json = await (await start(c.cookie, A, L[1])).json();
  const expected = await Question.find({ level: L[1]._id }).sort({ createdAt: 1, _id: 1 }).limit(QCOUNT).select('+correctAnswer');
  assert.deepEqual(json.data.assessment.questions.map((q) => q.questionId), expected.map((q) => String(q._id)));
  json.data.assessment.questions.forEach((q, i) => assert.deepEqual(q.options, expected[i].options));
  const attempt = await Attempt.findById(json.data.assessment.attemptId);
  assert.equal(attempt.configSnapshot.randomizeQuestions, false);
});

// ---------- start / resume ----------
test('start creates attempt 1 with a server-side config snapshot; retakes number sequentially', async () => {
  const c = await candidate(A);
  const res = await start(c.cookie, A, L[1]);
  const json = await res.json();
  assert.equal(res.status, 201);
  assert.equal(json.data.resumed, false);
  assert.equal(json.data.assessment.attemptNumber, 1);
  assert.equal(json.data.assessment.status, 'in-progress');

  const id = json.data.assessment.attemptId;
  const attempt = await Attempt.findById(id);
  assert.equal(attempt.configSnapshot.passPercentage, 70);
  assert.equal(attempt.configSnapshot.durationMinutes, 30);
  assert.equal(attempt.configSnapshot.questionCount, QCOUNT);

  // finalize attempt 1 (no submit API yet) then retake
  await Attempt.updateOne({ _id: id }, { status: 'submitted', submittedAt: new Date() });
  const second = await (await start(c.cookie, A, L[1])).json();
  assert.equal(second.data.assessment.attemptNumber, 2);
  assert.notEqual(second.data.assessment.attemptId, id);
  assert.equal(await Attempt.countDocuments({ user: c.id, level: L[1]._id }), 2); // history preserved

  await Attempt.updateOne({ _id: second.data.assessment.attemptId }, { status: 'expired' });
  assert.equal((await (await start(c.cookie, A, L[1])).json()).data.assessment.attemptNumber, 3);
});

test('starting again resumes the same attempt: same id, timer and questions', async () => {
  const c = await candidate(A);
  const first = await (await start(c.cookie, A, L[1])).json();
  const res = await start(c.cookie, A, L[1]);
  const again = await res.json();
  assert.equal(res.status, 200);
  assert.equal(again.data.resumed, true);
  assert.equal(again.data.assessment.attemptId, first.data.assessment.attemptId);
  assert.equal(again.data.assessment.startedAt, first.data.assessment.startedAt);
  assert.equal(again.data.assessment.expiresAt, first.data.assessment.expiresAt);
  assert.deepEqual(again.data.assessment.questions, first.data.assessment.questions);
  assert.equal(await Attempt.countDocuments({ user: c.id }), 1);

  const got = await (await send('GET', `/api/assessments/${first.data.assessment.attemptId}`, undefined, c.cookie)).json();
  assert.deepEqual(got.data.assessment.questions, first.data.assessment.questions);
  assert.equal(got.data.assessment.expiresAt, first.data.assessment.expiresAt);
});

test('concurrent start requests produce exactly one active attempt', async () => {
  const c = await candidate(A);
  const results = await Promise.all(Array.from({ length: 8 }, () => start(c.cookie, A, L[1])));
  const bodies = await Promise.all(results.map((r) => r.json()));
  assert.ok(results.every((r) => r.status === 200 || r.status === 201), results.map((r) => r.status).join());
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(new Set(bodies.map((b) => b.data.assessment.attemptId)).size, 1);
  assert.equal(await Attempt.countDocuments({ user: c.id, status: 'in-progress' }), 1);
  assert.equal(await Attempt.countDocuments({ user: c.id }), 1);
});

// ---------- timer ----------
test('timer: startedAt/expiresAt are server-generated and retrieval never extends them', async () => {
  const c = await candidate(A);
  const before = Date.now();
  const json = await (await start(c.cookie, A, L[1])).json();
  const after2 = Date.now();
  const { startedAt, expiresAt, attemptId } = json.data.assessment;
  assert.ok(new Date(startedAt).getTime() >= before - 5 && new Date(startedAt).getTime() <= after2 + 5);
  assert.equal(new Date(expiresAt).getTime() - new Date(startedAt).getTime(), 30 * 60 * 1000);

  for (let i = 0; i < 2; i++) {
    const got = await (await send('GET', `/api/assessments/${attemptId}?expiresAt=2099-01-01&durationMinutes=999`, undefined, c.cookie)).json();
    assert.equal(got.data.assessment.expiresAt, expiresAt);
    assert.equal(got.data.assessment.startedAt, startedAt);
    assert.ok(got.data.assessment.serverTime);
  }
});

test('expired attempts cannot be resumed; they are marked expired, preserved, and a new attempt can start', async () => {
  const c = await candidate(A);
  const first = (await (await start(c.cookie, A, L[1])).json()).data.assessment;
  const past = new Date(Date.now() - 1000);
  await Attempt.updateOne({ _id: first.attemptId }, { expiresAt: past, startedAt: new Date(Date.now() - 31 * 60 * 1000) });

  const got = await (await send('GET', `/api/assessments/${first.attemptId}`, undefined, c.cookie)).json();
  assert.equal(got.data.result.status, 'expired');
  assert.equal(got.data.assessment, undefined); // finalized attempts return a result, never questions
  assert.equal(got.data.result.questions, undefined);
  assert.equal(new Date(got.data.result.expiresAt).getTime(), past.getTime()); // not extended

  const stored = await Attempt.findById(first.attemptId);
  assert.equal(stored.status, 'expired');
  assert.equal(stored.questions.length, QCOUNT); // record preserved

  const next = await start(c.cookie, A, L[1]);
  const nextJson = await next.json();
  assert.equal(next.status, 201);
  assert.equal(nextJson.data.resumed, false);
  assert.equal(nextJson.data.assessment.attemptNumber, 2);
  assert.equal(await Attempt.countDocuments({ user: c.id }), 2);
});

test('start on an overdue active attempt finalizes it instead of resuming it', async () => {
  const c = await candidate(A);
  const first = (await (await start(c.cookie, A, L[1])).json()).data.assessment;
  await Attempt.updateOne({ _id: first.attemptId }, { expiresAt: new Date(Date.now() - 1), startedAt: new Date(Date.now() - 60000) });
  const res = await start(c.cookie, A, L[1]);
  const json = await res.json();
  assert.equal(res.status, 201);
  assert.notEqual(json.data.assessment.attemptId, first.attemptId);
  assert.equal((await Attempt.findById(first.attemptId)).status, 'expired');
});

// ---------- response security ----------
test('responses never leak answers, explanations, scores or config', async () => {
  const c = await candidate(A);
  const startRes = await start(c.cookie, A, L[1]);
  const startText = await startRes.text();
  const id = JSON.parse(startText).data.assessment.attemptId;
  const getText = await (await send('GET', `/api/assessments/${id}`, undefined, c.cookie)).text();
  const resumeText = await (await start(c.cookie, A, L[1])).text();

  for (const text of [startText, getText, resumeText]) {
    assert.doesNotMatch(text, /correctOptionIndex|correctAnswer|explanation|SECRET-EXPLANATION|score|passed|percentage|correctCount|configSnapshot|passPercentage|answers"/i);
  }
  const a = JSON.parse(startText).data.assessment;
  assert.deepEqual(Object.keys(a).sort(), ['attemptId', 'attemptNumber', 'domainId', 'expiresAt', 'levelId', 'questions', 'serverTime', 'startedAt', 'status', 'totalQuestions']);
  assert.ok(a.questions.every((q) => Object.keys(q).sort().join() === 'options,questionId,questionText,selectedOptionIndex'));
});

test('safe mapper is a whitelist even if the answer key is loaded on the attempt', async () => {
  const { toSafeAssessment } = require('../src/services/assessment.service');
  const c = await candidate(A);
  const id = (await (await start(c.cookie, A, L[1])).json()).data.assessment.attemptId;
  const withKey = await Attempt.findById(id).select('+questions.correctOptionIndex');
  assert.notEqual(withKey.questions[0].correctOptionIndex, undefined);
  const text = JSON.stringify(toSafeAssessment(withKey));
  assert.doesNotMatch(text, /correctOptionIndex|configSnapshot|score|passed/);
});
