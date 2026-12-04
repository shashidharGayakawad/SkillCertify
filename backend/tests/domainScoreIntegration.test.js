process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

// Stage 8C: domain scores are refreshed automatically after a PASSING assessment is finalized (onPassed), last and
// best-effort. Exercised through the real HTTP flow, like the existing assessment tests.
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
const Certificate = require('../src/models/Certificate');
const Score = require('../src/models/CandidateDomainScore');
const domainScores = require('../src/services/domainScore.service');
const { computeDomainScore } = require('../src/services/rankingMath');
const { rebuildDomainScores } = require('../src/services/domainScoreRebuild.service');
const { setConfigOverrideForTests } = require('../src/services/assessment.service');

const QCOUNT = 4; // 4 questions: 3 correct = 75% (pass), 4 = 100%, 1 = 25% (fail)
let server;
let base;
let seq = 0;
let D; // domain
let L; // [_, L1, L2, L3]

const send = (method, path, body, cookie) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];

async function candidate() {
  const email = `ds${++seq}@example.com`;
  const cookie = cookieOf(await send('POST', '/api/auth/register', { name: 'Cand', email, password: 'Password123' }));
  const u = await User.findOne({ email });
  await Enrollment.create({ user: u._id, domain: D._id });
  return { cookie, id: u._id };
}
const begin = async (c, level) => {
  const res = await send('POST', '/api/assessments/start', { domainId: String(D._id), levelId: String(level._id) }, c.cookie);
  assert.equal(res.status, 201, `start failed: ${res.status}`);
  return (await res.json()).data.assessment.attemptId;
};
const answer = async (c, id, correct) => {
  const a = await Attempt.findById(id).select('+questions.correctOptionIndex');
  const answers = a.questions.map((q, i) => ({ questionId: String(q.questionId), selectedOptionIndex: i < correct ? q.correctOptionIndex : (q.correctOptionIndex + 1) % 4 }));
  assert.equal((await send('PUT', `/api/assessments/${id}/answers`, { answers }, c.cookie)).status, 200);
};
const submit = (c, id) => send('POST', `/api/assessments/${id}/submit`, undefined, c.cookie);
const take = async (c, level, correct) => {
  const id = await begin(c, level);
  await answer(c, id, correct);
  const res = await submit(c, id);
  assert.equal(res.status, 200);
  return { id, result: (await res.json()).data.result };
};
const expire = (id) => Attempt.updateOne({ _id: id }, { startedAt: new Date(Date.now() - 31 * 60000), expiresAt: new Date(Date.now() - 1000) });
const recordOf = (c) => Score.findOne({ user: c.id, domain: D._id }).lean();
const expected = async (c) => computeDomainScore((await domainScores.loadDomainInputs(c.id, [D._id])).get(String(D._id)));
const VALID = ['rankingVersion', 'catalogHash', 'fingerprint', 'status', 'qualifies', 'scoreE4', 'weightedNumerator', 'levels', 'validComputedAt', 'lastChange'];
const validPart = (r) => Object.fromEntries(VALID.map((k) => [k, r[k]]));

function captureLogs(t) {
  const events = [];
  t.mock.method(console, 'error', (line) => {
    try {
      events.push(JSON.parse(line));
    } catch {
      events.push({ event: 'other', line: String(line) });
    }
  });
  return events;
}

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.init(), Domain.init(), Level.init(), Question.init(), Enrollment.init(), Progress.init(), Attempt.init(), Certificate.init(), Score.init()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  D = await Domain.create({ name: 'Integration Domain' });
  L = [null];
  for (const n of [1, 2, 3]) {
    L[n] = await Level.create({ domain: D._id, levelNumber: n, name: `I${n}` });
    for (let i = 0; i < 6; i++) {
      await Question.create({ domain: D._id, level: L[n]._id, questionText: `Integration L${n} question ${i}`, options: [`${i}a`, `${i}b`, `${i}c`, `${i}d`], correctAnswer: i % 4 });
    }
  }
});

beforeEach(() => setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT }));

after(async () => {
  setConfigOverrideForTests(null);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

test('1. passing an assessment creates the domain score', async () => {
  const c = await candidate();
  const { result } = await take(c, L[1], 3);
  assert.equal(result.passed, true);
  const rec = await recordOf(c);
  assert.deepEqual([rec.scoreE4, rec.qualifies, rec.status, rec.revision, rec.lastChange.reason], [166667, true, 'qualified', 1, 'initial']); // 2·7500·100/9
});

test('2. a better passing retake updates the score', async () => {
  const c = await candidate();
  await take(c, L[1], 3);
  await take(c, L[1], 4);
  const rec = await recordOf(c);
  assert.deepEqual([rec.scoreE4, rec.revision, rec.lastChange.reason, rec.lastChange.previousScoreE4], [222222, 2, 'attempt-passed', 166667]);
});

test('3. a failed retake and a worse passing retake leave the score unchanged (no write)', async () => {
  const c = await candidate();
  await take(c, L[1], 4);
  const before = await recordOf(c);
  const failed = await take(c, L[1], 1);
  assert.equal(failed.result.passed, false);
  await take(c, L[1], 3); // passes, but worse than the best
  const rec = await recordOf(c);
  assert.deepEqual([rec.scoreE4, rec.revision, String(rec.updatedAt)], [before.scoreE4, before.revision, String(before.updatedAt)]);
});

test('4. expired passing attempts refresh the score, whichever path finalizes them', async () => {
  const c = await candidate();
  await take(c, L[1], 4);
  const id2 = await begin(c, L[2]);
  await answer(c, id2, 4);
  await expire(id2);
  assert.equal((await send('GET', '/api/assessments/history', undefined, c.cookie)).status, 200); // finalizes overdue attempts
  assert.equal((await Attempt.findById(id2)).status, 'expired');
  let rec = await recordOf(c);
  assert.deepEqual([rec.scoreE4, rec.highestConsecutiveClearedLevelNumber], [555556, 2]); // (2·10000 + 3·10000)·100/9

  const c2 = await candidate();
  const id = await begin(c2, L[1]);
  await answer(c2, id, 3);
  await expire(id);
  assert.equal((await send('GET', `/api/assessments/${id}`, undefined, c2.cookie)).status, 200); // GET finalizes it
  rec = await recordOf(c2);
  assert.equal(rec.scoreE4, 166667);
});

test('5-6. a ranking refresh failure never fails the submission, progress or certificate', async (t) => {
  const events = captureLogs(t);
  const c = await candidate();
  t.mock.method(Score, 'findOne', () => {
    throw new Error('ranking store unavailable');
  });
  const { id, result } = await take(c, L[1], 3);
  assert.equal(result.passed, true); // submission succeeded (200 checked in take)
  assert.equal((await Attempt.findById(id)).status, 'submitted');
  assert.deepEqual((await Progress.findOne({ user: c.id, domain: D._id })).completedLevels.map(String), [String(L[1]._id)]);
  assert.equal(await Certificate.countDocuments({ user: c.id, domain: D._id, level: L[1]._id }), 1);
  const failures = events.filter((e) => e.event === 'domain-score-refresh-failed');
  assert.equal(failures.length, 1);
  assert.deepEqual([failures[0].userId, failures[0].domainId, failures[0].attemptId], [String(c.id), String(D._id), String(id)]);
  assert.match(failures[0].error, /ranking store unavailable/);
  t.mock.restoreAll();
  assert.equal(await recordOf(c), null); // nothing partial was written
  assert.equal((await domainScores.refreshDomainScore(c.id, D._id)).state, 'created'); // later refresh heals it
});

test('7. a certificate failure does not affect the domain score', async (t) => {
  captureLogs(t);
  const c = await candidate();
  t.mock.method(Certificate, 'create', () => Promise.reject(new Error('certificate store down')));
  const { result } = await take(c, L[1], 4);
  assert.equal(result.passed, true);
  t.mock.restoreAll();
  assert.equal(await Certificate.countDocuments({ user: c.id }), 0);
  const rec = await recordOf(c);
  assert.deepEqual([rec.scoreE4, rec.fingerprint], [222222, (await expected(c)).fingerprint]);
});

test('8. repeated finalization (submit x3) creates no duplicate and no extra write', async () => {
  const c = await candidate();
  const id = await begin(c, L[1]);
  await answer(c, id, 4);
  for (let i = 0; i < 3; i++) assert.equal((await submit(c, id)).status, 200);
  assert.equal(await Score.countDocuments({ user: c.id }), 1);
  assert.equal((await recordOf(c)).revision, 1);
});

test('9. concurrent finalizations in the same domain converge on the correct score', async () => {
  const c = await candidate();
  await take(c, L[1], 3);
  const retake = await begin(c, L[1]);
  const next = await begin(c, L[2]);
  await answer(c, retake, 4);
  await answer(c, next, 4);
  const [r1, r2] = await Promise.all([submit(c, retake), submit(c, next)]);
  assert.deepEqual([r1.status, r2.status], [200, 200]);
  const rec = await recordOf(c);
  assert.equal(rec.scoreE4, 555556);
  assert.equal(rec.fingerprint, (await expected(c)).fingerprint);
  assert.equal(await Score.countDocuments({ user: c.id }), 1);
});

test('10. the refresh sees the persisted, finalized attempt', async () => {
  const c = await candidate();
  const { id } = await take(c, L[1], 4);
  const rec = await recordOf(c);
  assert.equal(String(rec.levels[0].bestAttempt), String(id));
  assert.equal(rec.fingerprint, (await expected(c)).fingerprint);
});

test('11. a missed refresh (crash before it ran) is invisible to stale-only and recovered by a full rebuild', async (t) => {
  const c = await candidate();
  t.mock.method(domainScores, 'updateDomainScoreSafely', async () => ({ state: 'skipped' })); // simulates the crash
  await take(c, L[1], 4);
  t.mock.restoreAll();
  assert.equal(await recordOf(c), null);

  const stale = await rebuildDomainScores({ staleOnly: true });
  assert.equal(stale.failed, 0);
  assert.equal(await recordOf(c), null); // stale-only cannot discover a missing record

  const full = await rebuildDomainScores({});
  assert.equal(full.failed, 0);
  const rec = await recordOf(c);
  assert.deepEqual([rec.scoreE4, rec.lastChange.reason], [222222, 'initial']);
});

test('13. integrity corruption found by the hook preserves the previous valid score', async (t) => {
  const events = captureLogs(t);
  const c = await candidate();
  await take(c, L[1], 3);
  const valid = validPart(await recordOf(c));
  // A failed attempt whose stored flag contradicts its own pass mark (data changed outside the application).
  await Attempt.collection.insertOne({
    user: c.id, domain: D._id, level: L[1]._id, attemptNumber: 999, status: 'submitted', startedAt: new Date(), expiresAt: new Date(Date.now() + 60000),
    submittedAt: new Date(), totalQuestions: 4, correctCount: 4, score: 4, percentage: 100, passed: false,
    configSnapshot: { passPercentage: 70, questionCount: 4, durationMinutes: 30, negativeMarking: false, randomizeQuestions: true, randomizeOptions: true }, questions: [], answers: [],
  });
  const { result } = await take(c, L[2], 4); // the next pass triggers the refresh
  assert.equal(result.passed, true);
  const rec = await recordOf(c);
  assert.equal(rec.integrity.status, 'needs-investigation');
  assert.deepEqual(rec.integrity.issues.map((i) => i.code), ['PASS_FLAG_MISMATCH']);
  assert.deepEqual(validPart(rec), valid);
  assert.equal(events.filter((e) => e.event === 'domain-score-integrity').length, 1);
});
