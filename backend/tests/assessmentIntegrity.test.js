process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

// Stage 8H: answer-integrity protection, at PRODUCTION settings (60-minute cooldown, 60-question banks with
// 18/30/12 difficulty minimums, 20 questions per attempt) unless a test says otherwise.
const { test, before, after, afterEach } = require('node:test');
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
const Certificate = require('../src/models/Certificate');
const Score = require('../src/models/CandidateDomainScore');
const domainScores = require('../src/services/domainScore.service');
const { computeDomainScore } = require('../src/services/rankingMath');
const { assessmentConfig } = require('../src/config/assessment');
const { setConfigOverrideForTests, setStartHookForTests } = require('../src/services/assessment.service');

const HOUR = 60 * 60 * 1000;
let server;
let base;
let seq = 0;

const send = (method, path, body, cookie) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];

// A level with a bank of `easy/medium/hard` questions (each with 4 unique options).
async function addBank(domain, level, [easy, medium, hard]) {
  const docs = [];
  for (const [difficulty, count] of [['easy', easy], ['medium', medium], ['hard', hard]]) {
    for (let i = 0; i < count; i++) {
      seq += 1;
      docs.push({ domain: domain._id, level: level._id, questionText: `Integrity question ${seq} (${difficulty})`, options: [`${seq}a`, `${seq}b`, `${seq}c`, `${seq}d`], correctAnswer: seq % 4, difficulty });
    }
  }
  await Question.insertMany(docs);
}
async function makeDomain(name, banks = { 1: [18, 30, 12], 2: [18, 30, 12] }) {
  const domain = await Domain.create({ name });
  const L = {};
  for (const [n, sizes] of Object.entries(banks)) {
    L[n] = await Level.create({ domain: domain._id, levelNumber: Number(n), name: `${name} L${n}` });
    await addBank(domain, L[n], sizes);
  }
  return { domain, L };
}
async function candidate(d) {
  const email = `ai${++seq}@example.com`;
  const cookie = cookieOf(await send('POST', '/api/auth/register', { name: 'Integrity Cand', email, password: 'Password123' }));
  const u = await User.findOne({ email });
  if (d) await Enrollment.create({ user: u._id, domain: d.domain._id });
  return { cookie, id: u._id };
}

const start = (c, d, n) => send('POST', '/api/assessments/start', { domainId: String(d.domain._id), levelId: String(d.L[n]._id) }, c.cookie);
async function answerAndSubmit(c, attemptId, correct) {
  const a = await Attempt.findById(attemptId).select('+questions.correctOptionIndex');
  const answers = a.questions.map((q, i) => ({ questionId: String(q.questionId), selectedOptionIndex: i < correct ? q.correctOptionIndex : (q.correctOptionIndex + 1) % 4 }));
  assert.equal((await send('PUT', `/api/assessments/${attemptId}/answers`, { answers }, c.cookie)).status, 200);
  const res = await send('POST', `/api/assessments/${attemptId}/submit`, undefined, c.cookie);
  assert.equal(res.status, 200);
  return (await res.json()).data.result;
}
async function takeLevel(c, d, n, correct) {
  const res = await start(c, d, n);
  assert.equal(res.status, 201, `start: ${res.status}`);
  const { attemptId } = (await res.json()).data.assessment;
  return { attemptId, result: await answerAndSubmit(c, attemptId, correct) };
}
// Moves an attempt into the past (as if finalized `hoursAgo` hours ago) so the cooldown is over.
const age = (attemptId, hoursAgo) => Attempt.updateOne({ _id: attemptId }, {
  startedAt: new Date(Date.now() - hoursAgo * HOUR - 20 * 60000), expiresAt: new Date(Date.now() - hoursAgo * HOUR + 10 * 60000), submittedAt: new Date(Date.now() - hoursAgo * HOUR),
});
const countAttempts = (c, d, n) => Attempt.countDocuments({ user: c.id, domain: d.domain._id, level: d.L[n]._id });
const LEAK = /isCorrect|correctOptionIndex|correctAnswer|explanation|"correct"/;

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.init(), Domain.init(), Level.init(), Question.init(), Enrollment.init(), Progress.init(), Attempt.init(), Certificate.init(), Score.init()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
});

afterEach(() => {
  setStartHookForTests(null);
  setConfigOverrideForTests(null); // production settings by default
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

// ================= answer protection =================
test('1. history detail shows text, options and own selection - never correctness', async () => {
  const d = await makeDomain('History Shape');
  const c = await candidate(d);
  const { attemptId, result } = await takeLevel(c, d, 1, 15);
  assert.deepEqual([result.correctCount, result.percentage, result.passed], [15, 75, true]);
  const res = await send('GET', `/api/assessments/history/${attemptId}`, undefined, c.cookie);
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.doesNotMatch(text, LEAK);
  const r = JSON.parse(text).data.result;
  assert.deepEqual([r.correctCount, r.percentage, r.passed, r.passPercentage], [15, 75, true, 70]);
  assert.equal(r.questions.length, 20);
  for (const q of r.questions) {
    assert.deepEqual(Object.keys(q).sort(), ['answered', 'options', 'questionId', 'questionText', 'selectedOptionIndex']);
    assert.equal(q.options.length, 4);
    assert.equal(q.answered, true);
  }
});

test('2. older attempts (stored the old way) are returned in the same safe shape', async () => {
  const d = await makeDomain('History Old', { 1: [18, 30, 12] });
  const c = await candidate(d);
  const qid = new mongoose.Types.ObjectId();
  const { insertedId } = await Attempt.collection.insertOne({
    user: c.id, domain: d.domain._id, level: d.L[1]._id, attemptNumber: 1, status: 'submitted', startedAt: new Date(Date.now() - 3 * HOUR),
    expiresAt: new Date(Date.now() - 2.5 * HOUR), submittedAt: new Date(Date.now() - 2.9 * HOUR), totalQuestions: 1, correctCount: 1, score: 1, percentage: 100, passed: true,
    configSnapshot: { passPercentage: 70, questionCount: 1, durationMinutes: 30, negativeMarking: false, randomizeQuestions: true, randomizeOptions: true },
    questions: [{ questionId: qid, questionText: 'Old question', options: ['a', 'b', 'c', 'd'], correctOptionIndex: 2 }],
    answers: [{ questionId: qid, selectedOptionIndex: 2 }],
  });
  const res = await send('GET', `/api/assessments/history/${insertedId}`, undefined, c.cookie);
  const text = await res.text();
  assert.doesNotMatch(text, LEAK);
  assert.deepEqual(JSON.parse(text).data.result.questions, [{ questionId: String(qid), questionText: 'Old question', options: ['a', 'b', 'c', 'd'], selectedOptionIndex: 2, answered: true }]);
});

test('3. finished attempts and the history list expose no questions or keys', async () => {
  const d = await makeDomain('History List', { 1: [18, 30, 12] });
  const c = await candidate(d);
  const { attemptId } = await takeLevel(c, d, 1, 20);
  for (const path of [`/api/assessments/${attemptId}`, '/api/assessments/history']) {
    const text = await (await send('GET', path, undefined, c.cookie)).text();
    assert.doesNotMatch(text, LEAK);
    assert.doesNotMatch(text, /questionText|"options"/);
  }
});

// ================= cooldown =================
test('4-5. retake immediately after a failed or a passed attempt -> 429 with retakeAvailableAt', async () => {
  const d = await makeDomain('Cooldown Basic');
  const c = await candidate(d);
  const { attemptId, result } = await takeLevel(c, d, 1, 5); // fail
  assert.equal(result.passed, false);
  let res = await start(c, d, 1);
  assert.equal(res.status, 429);
  const body = await res.json();
  const submittedAt = (await Attempt.findById(attemptId)).submittedAt;
  const expected = new Date(submittedAt.getTime() + HOUR).toISOString();
  assert.deepEqual([body.success, body.data.retakeAvailableAt], [false, expected]);
  assert.match(body.message, /retake this level after/);
  assert.equal(await countAttempts(c, d, 1), 1);

  await age(attemptId, 2);
  const passed = await takeLevel(c, d, 1, 20); // pass after the cooldown
  assert.equal(passed.result.passed, true);
  res = await start(c, d, 1);
  assert.equal(res.status, 429); // cooldown applies after passes too (retakes would inflate best scores)
  assert.equal(await countAttempts(c, d, 1), 2);
});

test('6. retake allowed once the cooldown is over', async () => {
  const d = await makeDomain('Cooldown Over', { 1: [18, 30, 12] });
  const c = await candidate(d);
  const { attemptId } = await takeLevel(c, d, 1, 5);
  await Attempt.updateOne({ _id: attemptId }, { submittedAt: new Date(Date.now() - HOUR - 60000) }); // 61 minutes ago
  assert.equal((await start(c, d, 1)).status, 201);
});

test('8-9. resume is never blocked; another level is not affected by this level\'s cooldown', async () => {
  const d = await makeDomain('Cooldown Resume');
  const c = await candidate(d);
  await takeLevel(c, d, 1, 20); // passes level 1: level 2 becomes available
  const res2 = await start(c, d, 2);
  assert.equal(res2.status, 201); // a different level: no cooldown
  const id2 = (await res2.json()).data.assessment.attemptId;
  const again = await start(c, d, 2);
  assert.equal(again.status, 200); // resume
  assert.equal((await again.json()).data.assessment.attemptId, id2);
});

test('11. progress shows retakeAvailableAt during the cooldown, null otherwise (and while in progress)', async () => {
  const d = await makeDomain('Cooldown Progress');
  const c = await candidate(d);
  const { attemptId } = await takeLevel(c, d, 1, 20);
  const submittedAt = (await Attempt.findById(attemptId)).submittedAt;
  let p = (await (await send('GET', `/api/progress/${d.domain._id}`, undefined, c.cookie)).json()).data.progress;
  const byNum = (prog) => Object.fromEntries(prog.levels.map((l) => [l.levelNumber, l.retakeAvailableAt]));
  assert.deepEqual(byNum(p), { 1: new Date(submittedAt.getTime() + HOUR).toISOString(), 2: null });
  await age(attemptId, 2);
  p = (await (await send('GET', `/api/progress/${d.domain._id}`, undefined, c.cookie)).json()).data.progress;
  assert.deepEqual(byNum(p), { 1: null, 2: null });
});

// ================= race tests (deterministic interleaving through the test-only start hook) =================
test('R1. a start paused before insert cannot create a second attempt after another start creates AND finalizes one', async () => {
  const d = await makeDomain('Race One', { 1: [18, 30, 12] });
  const c = await candidate(d);
  const first = await takeLevel(c, d, 1, 5);
  await age(first.attemptId, 2); // cooldown over: both requests below are allowed to start
  let competitor = null;
  let paused = false;
  setStartHookForTests(async (point) => {
    if (point !== 'before-insert' || paused) return;
    paused = true; // B has decided (latest = old attempt, cooldown over) and chosen questions; now A runs fully
    competitor = await takeLevel(c, d, 1, 5); // A: created (attempt 2) AND finalized just now
  });
  const res = await start(c, d, 1); // B
  assert.ok(competitor, 'the competitor ran inside the paused request');
  assert.equal(res.status, 429); // B's insert of attempt 2 collided; it re-decided from A (finalized now) -> cooldown
  const body = await res.json();
  const aSubmitted = (await Attempt.findById(competitor.attemptId)).submittedAt;
  assert.equal(body.data.retakeAvailableAt, new Date(aSubmitted.getTime() + HOUR).toISOString());
  assert.equal(await countAttempts(c, d, 1), 2); // the old attempt + A only
  assert.equal(await Attempt.countDocuments({ user: c.id, status: 'in-progress' }), 0);
});

test('R2. finalization during a start\'s decision: the start re-decides and is blocked', async () => {
  const d = await makeDomain('Race Two', { 1: [18, 30, 12] });
  const c = await candidate(d);
  const res0 = await start(c, d, 1);
  const aId = (await res0.json()).data.assessment.attemptId; // A in progress
  let submitted = false;
  setStartHookForTests(async (point, { latest }) => {
    if (point !== 'decided' || submitted || latest?.status !== 'in-progress') return;
    submitted = true; // B read A as in progress; A is submitted before B acts on it
    setStartHookForTests(null);
    await answerAndSubmit(c, aId, 5);
  });
  const res = await start(c, d, 1); // B
  assert.ok(submitted);
  assert.equal(res.status, 429); // not a resume of a finished attempt, not a new attempt
  assert.equal(await countAttempts(c, d, 1), 1);
  assert.equal((await Attempt.findById(aId)).status, 'submitted');
});

test('R3. two starts interleaved: the paused one resumes the winner\'s attempt', async () => {
  const d = await makeDomain('Race Three', { 1: [18, 30, 12] });
  const c = await candidate(d);
  const first = await takeLevel(c, d, 1, 5);
  await age(first.attemptId, 2);
  let aId = null;
  setStartHookForTests(async (point) => {
    if (point !== 'before-insert' || aId) return;
    aId = 'pending';
    const resA = await start(c, d, 1); // A runs fully (hook ignores it: aId already set)
    assert.equal(resA.status, 201);
    aId = (await resA.json()).data.assessment.attemptId;
  });
  const res = await start(c, d, 1); // B
  assert.equal(res.status, 200);
  assert.equal((await res.json()).data.assessment.attemptId, aId);
  assert.equal(await countAttempts(c, d, 1), 2);
  assert.equal(await Attempt.countDocuments({ user: c.id, status: 'in-progress' }), 1);
});

test('R4. ten simultaneous starts: one creation, the rest resume it', async () => {
  const d = await makeDomain('Race Four', { 1: [18, 30, 12] });
  const c = await candidate(d);
  const results = await Promise.all(Array.from({ length: 10 }, () => start(c, d, 1)));
  const bodies = await Promise.all(results.map((r) => r.json()));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(bodies.map((b) => b.data.assessment.attemptId)).size, 1);
  assert.equal(await countAttempts(c, d, 1), 1);
});

test('R5. expired latest attempt: finalized as expired; cooldown counted from expiresAt', async () => {
  const d = await makeDomain('Race Five', { 1: [18, 30, 12] });
  const c = await candidate(d);
  // Expired 2 hours ago -> finalized and a new attempt starts.
  let res = await start(c, d, 1);
  let oldId = (await res.json()).data.assessment.attemptId;
  await Attempt.updateOne({ _id: oldId }, { startedAt: new Date(Date.now() - 2.5 * HOUR), expiresAt: new Date(Date.now() - 2 * HOUR) });
  res = await start(c, d, 1);
  assert.equal(res.status, 201);
  assert.equal((await Attempt.findById(oldId)).status, 'expired');
  // Expired 10 minutes ago -> finalized, then blocked until expiresAt + 60 minutes.
  oldId = (await res.json()).data.assessment.attemptId;
  const expiresAt = new Date(Date.now() - 10 * 60000);
  await Attempt.updateOne({ _id: oldId }, { startedAt: new Date(Date.now() - 40 * 60000), expiresAt });
  res = await start(c, d, 1);
  assert.equal(res.status, 429);
  assert.equal((await res.json()).data.retakeAvailableAt, new Date(expiresAt.getTime() + HOUR).toISOString());
  assert.equal((await Attempt.findById(oldId)).status, 'expired');
});

// ================= question bank =================
test('12. every attempt is stratified 6 easy / 10 medium / 4 hard with no duplicates', async () => {
  const d = await makeDomain('Stratified', { 1: [30, 50, 20] });
  const c = await candidate(d);
  setConfigOverrideForTests({ cooldownMinutes: 0 });
  for (let i = 0; i < 4; i++) {
    const { attemptId } = await takeLevel(c, d, 1, 0);
    const a = await Attempt.findById(attemptId);
    const ids = a.questions.map((q) => q.questionId);
    assert.equal(new Set(ids.map(String)).size, 20);
    const diffs = (await Question.find({ _id: { $in: ids } }).select('difficulty').lean()).map((q) => q.difficulty);
    assert.deepEqual(['easy', 'medium', 'hard'].map((x) => diffs.filter((y) => y === x).length), [6, 10, 4]);
  }
});

test('13-14. unseen first, least-recently-seen when exhausted; selection and option order are randomized', async () => {
  const d = await makeDomain('Unseen First', { 1: [18, 30, 12] });
  const c = await candidate(d);
  const c2 = await candidate(d);
  setConfigOverrideForTests({ cooldownMinutes: 0 });
  const sets = [];
  for (let i = 0; i < 4; i++) {
    const { attemptId } = await takeLevel(c, d, 1, 0);
    const a = await Attempt.findById(attemptId);
    sets.push({ ids: new Set(a.questions.map((q) => String(q.questionId))), options: new Map(a.questions.map((q) => [String(q.questionId), q.options.join('|')])) });
  }
  const [s1, s2, s3, s4] = sets.map((s) => s.ids);
  for (const [x, y] of [[s1, s2], [s1, s3], [s2, s3]]) assert.ok([...x].every((id) => !y.has(id)), 'first three attempts must be disjoint');
  assert.deepEqual(s4, s1); // all 60 seen: the least recently seen 20 come back first
  const reordered = [...s1].some((id) => sets[0].options.get(id) !== sets[3].options.get(id));
  assert.ok(reordered, 'option order is reshuffled for repeated questions');
  const other = await takeLevel(c2, d, 1, 0); // another candidate gets an independent random selection
  const otherIds = new Set((await Attempt.findById(other.attemptId)).questions.map((q) => String(q.questionId)));
  assert.ok(![s1, s2, s3].some((s) => [...s].every((id) => otherIds.has(id))), 'selection is random per candidate');
});

test('15. a too-small bank (overall or for one difficulty) is not ready: 409 and no attempt', async () => {
  const d = await makeDomain('Small Banks', { 1: [18, 30, 11], 2: [17, 31, 12] });
  const c = await candidate(d);
  let res = await start(c, d, 1);
  assert.equal(res.status, 409);
  assert.match((await res.json()).message, /not ready/);
  await Progress.create({ user: c.id, domain: d.domain._id, completedLevels: [d.L[1]._id] });
  res = await start(c, d, 2); // 60 in total, but only 17 easy: no backfilling
  assert.equal(res.status, 409);
  assert.equal(await Attempt.countDocuments({ user: c.id }), 0);
});

test('16-17. scoring, certificate and domain score are unchanged by 8H', async () => {
  const d = await makeDomain('Regression', { 1: [18, 30, 12] });
  const c = await candidate(d);
  const { attemptId, result } = await takeLevel(c, d, 1, 17);
  assert.deepEqual([result.correctCount, result.totalQuestions, result.percentage, result.passed], [17, 20, 85, true]);
  const cert = await Certificate.findOne({ user: c.id, level: d.L[1]._id });
  assert.deepEqual([String(cert.assessmentAttempt), cert.percentage], [attemptId, 85]);
  const rec = await Score.findOne({ user: c.id, domain: d.domain._id }).lean();
  const fresh = computeDomainScore((await domainScores.loadDomainInputs(c.id, [d.domain._id])).get(String(d.domain._id)));
  assert.deepEqual([rec.scoreE4, rec.fingerprint], [fresh.scoreE4, fresh.fingerprint]);
  assert.equal(rec.scoreE4, 850000); // one active level: D = S = 85.0000
});

test('18. production cannot use the test-only hooks; production config is the 8H configuration', async () => {
  assert.deepEqual([assessmentConfig.cooldownMinutes, assessmentConfig.minBankSize, assessmentConfig.questionCount], [60, 60, 20]);
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(() => setStartHookForTests(() => {}), /only available in tests/);
    assert.throws(() => setConfigOverrideForTests({ cooldownMinutes: 0 }), /only available in tests/);
  } finally {
    process.env.NODE_ENV = previous;
  }
});
