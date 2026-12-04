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
const { snapshotOf } = require('../src/config/assessment');
const { setConfigOverrideForTests } = require('../src/services/assessment.service');

const QCOUNT = 4;
let server;
let base;
let admin;
let seq = 0;
let A;
let B;
let L; // [_, A1, A2, A3]
let BL1;

const send = (method, path, body, cookie) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];
const ghost = () => new mongoose.Types.ObjectId().toString();
const get = (c, path) => send('GET', path, undefined, c.cookie);
const ids = (list) => list.map(String).sort();
const LEAK = /correctOptionIndex|correctAnswer|explanation|SECRET-EXPLANATION|configSnapshot|answersRevision|"__v"|"_id"|"user"/;

async function candidate(...domains) {
  const email = `h${++seq}@example.com`;
  const cookie = cookieOf(await send('POST', '/api/auth/register', { name: 'Cand', email, password: 'Password123' }));
  const u = await User.findOne({ email });
  for (const d of domains) await Enrollment.create({ user: u._id, domain: d._id });
  return { cookie, id: u._id };
}
const begin = async (c, domain, level) => {
  const res = await send('POST', '/api/assessments/start', { domainId: String(domain._id), levelId: String(level._id) }, c.cookie);
  assert.ok([200, 201].includes(res.status), `start failed: ${res.status}`);
  return (await res.json()).data.assessment.attemptId;
};
const keyOf = async (id) => {
  const a = await Attempt.findById(id).select('+questions.correctOptionIndex');
  return a.questions.map((q) => ({ questionId: String(q.questionId), correct: q.correctOptionIndex, wrong: (q.correctOptionIndex + 1) % 4 }));
};
const put = (c, id, answers) => send('PUT', `/api/assessments/${id}/answers`, { answers }, c.cookie);
const answerN = async (c, id, n) => {
  const key = await keyOf(id);
  await put(c, id, key.map((k, i) => ({ questionId: k.questionId, selectedOptionIndex: i < n ? k.correct : k.wrong })));
};
const submit = (c, id) => send('POST', `/api/assessments/${id}/submit`, undefined, c.cookie);
const expire = (id) => Attempt.updateOne({ _id: id }, { startedAt: new Date(Date.now() - 31 * 60000), expiresAt: new Date(Date.now() - 1000) });
const passLevel = async (c, domain, level) => {
  const id = await begin(c, domain, level);
  await answerN(c, id, QCOUNT);
  return (await (await submit(c, id)).json()).data.result;
};
const levelsOf = (p) => Object.fromEntries(p.levels.map((l) => [l.levelNumber, l.status]));

const fakeQ = () => ({ questionId: new mongoose.Types.ObjectId(), questionText: 'Fake question text', options: ['a', 'b', 'c', 'd'], correctOptionIndex: 0 });
// Inserts a valid, already-finalized attempt directly (fast way to build history).
async function makeAttempt(userId, domain, level, n, over = {}) {
  const t = new Date(Date.UTC(2026, 0, 1, 10, 0, 0) + n * 3600 * 1000);
  return Attempt.create({
    user: userId, domain: domain._id, level: level._id, attemptNumber: n, status: 'submitted',
    startedAt: t, expiresAt: new Date(t.getTime() + 30 * 60000), submittedAt: new Date(t.getTime() + 10 * 60000),
    totalQuestions: 4, correctCount: 3, score: 3, percentage: 75, passed: true,
    configSnapshot: snapshotOf(), questions: [fakeQ(), fakeQ(), fakeQ(), fakeQ()], ...over,
  });
}
async function addQuestions(domain, level, n) {
  for (let i = 0; i < n; i++) {
    await Question.create({
      domain: domain._id, level: level._id, questionText: `${domain.name} L${level.levelNumber} question ${i}`,
      options: [`o${i}-a`, `o${i}-b`, `o${i}-c`, `o${i}-d`], correctAnswer: i % 4, explanation: 'SECRET-EXPLANATION',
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
  admin = cookieOf(await send('POST', '/api/auth/login', { email: 'admin@example.com', password: 'Password123' }));

  A = await Domain.create({ name: 'HDomain A' });
  B = await Domain.create({ name: 'HDomain B' });
  L = [null];
  for (const n of [1, 2, 3]) {
    L[n] = await Level.create({ domain: A._id, levelNumber: n, name: `A-Level ${n}` });
    await addQuestions(A, L[n], 6);
  }
  BL1 = await Level.create({ domain: B._id, levelNumber: 1, name: 'B-Level 1' });
  await addQuestions(B, BL1, 6);
});

beforeEach(() => setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT }));

after(async () => {
  setConfigOverrideForTests(null);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

// =============== progress API ===============
test('progress: 401 unauthenticated, 403 admin', async () => {
  for (const p of ['/api/progress', `/api/progress/${A._id}`]) {
    assert.equal((await send('GET', p)).status, 401, p);
    assert.equal((await send('GET', p, undefined, admin)).status, 403, p);
  }
});

test('progress overview: enrolled domains, level 1 available, others locked, explicit fields only', async () => {
  const c = await candidate(A, B);
  const res = await get(c, '/api/progress');
  const text = await res.text();
  const json = JSON.parse(text);
  assert.equal(res.status, 200);
  assert.deepEqual(json.data.progress.map((p) => p.domainName), ['HDomain A', 'HDomain B']);
  const a = json.data.progress[0];
  assert.deepEqual(Object.keys(a).sort(), [
    'active', 'completedLevels', 'domainId', 'domainName', 'domainSlug', 'enrolled', 'highestClearedLevel',
    'highestConsecutiveClearedLevelNumber', 'highestPassedLevelNumber', 'levels', 'nextLevel', 'trackComplete',
  ]);
  assert.deepEqual([a.highestConsecutiveClearedLevelNumber, a.highestPassedLevelNumber, a.trackComplete], [0, 0, false]);
  assert.deepEqual(a.nextLevel, { levelNumber: 1, status: 'available', levelId: String(L[1]._id), levelName: L[1].name });
  assert.deepEqual(Object.keys(a.levels[0]).sort(), ['available', 'completed', 'levelId', 'levelName', 'levelNumber', 'retakeAvailableAt', 'status']);
  assert.deepEqual([a.enrolled, a.active, a.highestClearedLevel, a.completedLevels], [true, true, 0, []]);
  assert.deepEqual(levelsOf(a), { 1: 'available', 2: 'locked', 3: 'locked' });
  assert.deepEqual(a.levels.map((l) => [l.completed, l.available]), [[false, true], [false, false], [false, false]]);
  assert.doesNotMatch(text, /questionText|options|SECRET|correct|explanation|configSnapshot|passPercentage/i);
});

test('progress: completing levels unlocks sequentially and stays per domain', async () => {
  const c = await candidate(A, B);
  await passLevel(c, A, L[1]);
  let p = (await (await get(c, '/api/progress')).json()).data.progress;
  assert.deepEqual(levelsOf(p[0]), { 1: 'completed', 2: 'available', 3: 'locked' });
  assert.equal(p[0].highestClearedLevel, 1);
  assert.deepEqual(p[0].completedLevels, [String(L[1]._id)]);
  assert.deepEqual(levelsOf(p[1]), { 1: 'available' }); // domain B untouched
  assert.equal(p[1].highestClearedLevel, 0);

  await passLevel(c, A, L[2]);
  p = (await (await get(c, '/api/progress')).json()).data.progress;
  assert.deepEqual(levelsOf(p[0]), { 1: 'completed', 2: 'completed', 3: 'available' });
  assert.equal(p[0].highestClearedLevel, 2);
});

test('progress: failed attempts unlock nothing', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 1);
  await submit(c, id);
  const p = (await (await get(c, `/api/progress/${A._id}`)).json()).data.progress;
  assert.deepEqual(levelsOf(p), { 1: 'available', 2: 'locked', 3: 'locked' });
});

test('domain progress: own data, not-enrolled / unknown / invalid ids, other candidates and query ids', async () => {
  const alice = await candidate(A);
  const bob = await candidate(B);
  await passLevel(alice, A, L[1]);

  const mine = await get(alice, `/api/progress/${A._id}`);
  const json = await mine.json();
  assert.equal(mine.status, 200);
  assert.equal(json.data.progress.domainName, 'HDomain A');
  assert.equal(json.data.progress.highestClearedLevel, 1);

  assert.equal((await get(bob, `/api/progress/${A._id}`)).status, 403); // Bob is not enrolled in A
  assert.equal((await get(alice, `/api/progress/${B._id}`)).status, 403);
  assert.equal((await get(alice, `/api/progress/${ghost()}`)).status, 403);
  assert.equal((await get(alice, '/api/progress/not-an-id')).status, 400);

  const bobs = (await (await get(bob, '/api/progress')).json()).data.progress;
  assert.deepEqual(bobs.map((p) => p.domainName), ['HDomain B']);
  assert.equal(bobs[0].completedLevels.length, 0);
  assert.equal((await get(bob, `/api/progress?userId=${alice.id}`)).status, 400); // client ids are rejected
  assert.equal((await get(bob, `/api/progress/${B._id}?user=${alice.id}`)).status, 400);
});

test('progress does not trust highestClearedLevel; completedLevels decides', async () => {
  const c = await candidate(A);
  await Progress.create({ user: c.id, domain: A._id, highestClearedLevel: 3, completedLevels: [] });
  const p = (await (await get(c, `/api/progress/${A._id}`)).json()).data.progress;
  assert.equal(p.highestClearedLevel, 0);
  assert.deepEqual(levelsOf(p), { 1: 'available', 2: 'locked', 3: 'locked' });
});

test('progress: an inactive level blocks higher levels; inactive domains show no levels but keep their records', async () => {
  const dom = await Domain.create({ name: 'HDomain C' });
  const l1 = await Level.create({ domain: dom._id, levelNumber: 1, name: 'C1' });
  const l2 = await Level.create({ domain: dom._id, levelNumber: 2, name: 'C2', isActive: false });
  const l3 = await Level.create({ domain: dom._id, levelNumber: 3, name: 'C3' });
  const c = await candidate(dom);
  await Progress.create({ user: c.id, domain: dom._id, completedLevels: [l1._id, l2._id] });

  let p = (await (await get(c, `/api/progress/${dom._id}`)).json()).data.progress;
  assert.deepEqual(p.levels.map((l) => l.levelNumber), [1, 3]); // inactive level 2 is not listed
  assert.deepEqual(levelsOf(p), { 1: 'completed', 3: 'locked' }); // but it blocks level 3 (no skipping)
  assert.deepEqual(p.nextLevel, { levelNumber: 2, status: 'unavailable', levelId: null, levelName: null });
  assert.equal(p.highestClearedLevel, 1);
  assert.equal(p.highestConsecutiveClearedLevelNumber, 1);
  assert.equal(p.highestPassedLevelNumber, 2); // the historical pass of inactive level 2 is reported, informational only
  assert.equal(p.trackComplete, false);
  assert.ok(!p.completedLevels.includes(String(l2._id)));
  assert.ok(l3);

  await Domain.updateOne({ _id: dom._id }, { isActive: false });
  p = (await (await get(c, '/api/progress')).json()).data.progress.find((x) => x.domainSlug === dom.slug);
  assert.deepEqual([p.active, p.levels, p.enrolled], [false, [], true]);
  assert.equal(await Enrollment.countDocuments({ user: c.id, domain: dom._id }), 1); // nothing deleted
  assert.equal(await Progress.countDocuments({ user: c.id, domain: dom._id }), 1);
});

// =============== history ===============
test('history: auth and empty state', async () => {
  assert.equal((await send('GET', '/api/assessments/history')).status, 401);
  assert.equal((await send('GET', '/api/assessments/history', undefined, admin)).status, 403);
  const c = await candidate(A);
  const json = await (await get(c, '/api/assessments/history')).json();
  assert.deepEqual(json.data, { history: [], pagination: { page: 1, limit: 10, total: 0, totalPages: 0 } });
});

test('history: newest first, finalized only, names included, explicit fields only', async () => {
  const c = await candidate(A, B);
  const failId = await begin(c, A, L[1]);
  await answerN(c, failId, 1);
  await submit(c, failId); // attempt 1: fail
  await new Promise((r) => setTimeout(r, 15));
  const passId = await begin(c, A, L[1]);
  await answerN(c, passId, 4);
  await submit(c, passId); // attempt 2: pass
  await new Promise((r) => setTimeout(r, 15));
  const activeId = await begin(c, B, BL1); // still in progress: must not appear

  const res = await get(c, '/api/assessments/history');
  const text = await res.text();
  const json = JSON.parse(text);
  assert.equal(res.status, 200);
  assert.deepEqual(json.data.history.map((h) => h.attemptId), [passId, failId]);
  const first = json.data.history[0];
  assert.deepEqual(Object.keys(first).sort(), ['attemptId', 'attemptNumber', 'correctCount', 'domainId', 'domainName', 'expiresAt', 'levelId', 'levelName', 'levelNumber', 'passed', 'percentage', 'score', 'startedAt', 'status', 'submittedAt', 'totalQuestions']);
  assert.deepEqual([first.domainName, first.levelNumber, first.levelName, first.attemptNumber, first.status, first.passed, first.percentage], ['HDomain A', 1, 'A-Level 1', 2, 'submitted', true, 100]);
  assert.equal(json.data.history[1].passed, false);
  assert.ok(!text.includes(activeId));
  assert.doesNotMatch(text, LEAK);
  assert.doesNotMatch(text, /questionText|"questions"|"answers"/);
});

test('history: a timed-out attempt nobody finalized is finalized and listed as expired', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 3);
  await expire(id);
  const json = await (await get(c, '/api/assessments/history')).json();
  assert.equal(json.data.history.length, 1);
  assert.deepEqual([json.data.history[0].status, json.data.history[0].correctCount, json.data.history[0].passed], ['expired', 3, true]);
});

test('history: pagination, defaults, limits and validation', async () => {
  const c = await candidate(A);
  for (let n = 1; n <= 12; n++) await makeAttempt(c.id, A, L[1], n);

  const p1 = (await (await get(c, '/api/assessments/history')).json()).data;
  assert.equal(p1.history.length, 10);
  assert.deepEqual(p1.pagination, { page: 1, limit: 10, total: 12, totalPages: 2 });
  assert.deepEqual(p1.history.map((h) => h.attemptNumber), [12, 11, 10, 9, 8, 7, 6, 5, 4, 3]); // newest first

  const p2 = (await (await get(c, '/api/assessments/history?page=2')).json()).data;
  assert.deepEqual(p2.history.map((h) => h.attemptNumber), [2, 1]);

  const small = (await (await get(c, '/api/assessments/history?limit=5&page=3')).json()).data;
  assert.deepEqual(small.history.map((h) => h.attemptNumber), [2, 1]);
  assert.equal(small.pagination.totalPages, 3);

  assert.equal((await get(c, '/api/assessments/history?limit=50')).status, 200);
  for (const q of ['page=0', 'page=-1', 'page=abc', 'page=1.5', 'limit=0', 'limit=51', 'limit=abc', 'limit=10.5']) {
    assert.equal((await get(c, `/api/assessments/history?${q}`)).status, 400, q);
  }
  assert.equal((await get(c, `/api/assessments/history?userId=${c.id}`)).status, 400); // unknown params rejected
  const beyond = (await (await get(c, '/api/assessments/history?page=9')).json()).data;
  assert.deepEqual(beyond.history, []);
});

test('history: candidates only see their own attempts', async () => {
  const a = await candidate(A);
  const b = await candidate(A);
  await makeAttempt(a.id, A, L[1], 1);
  await makeAttempt(a.id, A, L[1], 2);
  await makeAttempt(b.id, A, L[1], 1);
  assert.equal((await (await get(a, '/api/assessments/history')).json()).data.pagination.total, 2);
  const bText = await (await get(b, '/api/assessments/history')).text();
  assert.equal(JSON.parse(bText).data.pagination.total, 1);
  const aIds = (await Attempt.find({ user: a.id }).select('_id')).map((x) => String(x._id));
  assert.ok(aIds.every((id) => !bText.includes(id)));
});

// =============== detailed result ===============
test('result detail: per-question outcomes without any answer-key data', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  const key = await keyOf(id);
  await put(c, id, [
    { questionId: key[0].questionId, selectedOptionIndex: key[0].correct }, // correct
    { questionId: key[1].questionId, selectedOptionIndex: key[1].wrong }, // wrong
    { questionId: key[2].questionId, selectedOptionIndex: key[2].correct }, // answered correctly then cleared
  ]);
  await put(c, id, [{ questionId: key[2].questionId, selectedOptionIndex: null }]);
  // key[3] never answered
  await submit(c, id);

  const res = await get(c, `/api/assessments/history/${id}`);
  const text = await res.text();
  const r = JSON.parse(text).data.result;
  assert.equal(res.status, 200);
  assert.deepEqual([r.status, r.totalQuestions, r.correctCount, r.score, r.percentage, r.passed, r.passPercentage], ['submitted', 4, 1, 1, 25, false, 70]);
  assert.deepEqual([r.domainName, r.levelNumber, r.levelName], ['HDomain A', 1, 'A-Level 1']);

  const q = Object.fromEntries(r.questions.map((x) => [x.questionId, x]));
  // Stage 8H: the candidate's own selection is shown, but never whether it was correct.
  assert.deepEqual([q[key[0].questionId].answered, q[key[0].questionId].selectedOptionIndex], [true, key[0].correct]);
  assert.deepEqual([q[key[1].questionId].answered, q[key[1].questionId].selectedOptionIndex], [true, key[1].wrong]);
  assert.deepEqual([q[key[2].questionId].answered, q[key[2].questionId].selectedOptionIndex], [false, null]);
  assert.deepEqual([q[key[3].questionId].answered, q[key[3].questionId].selectedOptionIndex], [false, null]);
  assert.ok(r.questions.every((x) => Object.keys(x).sort().join() === 'answered,options,questionId,questionText,selectedOptionIndex' && x.options.length === 4));
  assert.doesNotMatch(text, /isCorrect/);

  assert.doesNotMatch(text, LEAK);
  assert.deepEqual(Object.keys(r).sort(), ['attemptId', 'attemptNumber', 'correctCount', 'domainId', 'domainName', 'expiresAt', 'levelId', 'levelName', 'levelNumber', 'passPercentage', 'passed', 'percentage', 'questions', 'score', 'startedAt', 'status', 'submittedAt', 'totalQuestions']);
});

test('result detail: expired attempts (finalized on demand) and passed answers', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 3);
  await expire(id); // overdue but nobody has finalized it yet
  assert.equal((await Attempt.findById(id)).status, 'in-progress');
  const r = (await (await get(c, `/api/assessments/history/${id}`)).json()).data.result;
  assert.deepEqual([r.status, r.correctCount, r.passed], ['expired', 3, true]);
  assert.equal(r.questions.filter((x) => x.answered).length, 4); // own answers kept (3 right + 1 wrong); correctness never shown
  assert.ok(r.questions.every((x) => !('isCorrect' in x)));
  assert.equal((await Attempt.findById(id)).status, 'expired');
  assert.equal((await Progress.findOne({ user: c.id, domain: A._id })).completedLevels.length, 1);
});

test('result detail: ids, ownership, in-progress and auth', async () => {
  const a = await candidate(A);
  const b = await candidate(A);
  const active = await begin(a, A, L[1]);
  assert.equal((await get(a, `/api/assessments/history/${active}`)).status, 409); // not finished
  assert.equal((await Attempt.findById(active)).status, 'in-progress'); // and left untouched
  await submit(a, active);

  assert.equal((await get(a, `/api/assessments/history/${active}`)).status, 200);
  assert.equal((await get(b, `/api/assessments/history/${active}`)).status, 404); // someone else's
  assert.equal((await get(a, `/api/assessments/history/${ghost()}`)).status, 404);
  assert.equal((await get(a, '/api/assessments/history/not-an-id')).status, 400);
  assert.equal((await send('GET', `/api/assessments/history/${active}`)).status, 401);
  assert.equal((await send('GET', `/api/assessments/history/${active}`, undefined, admin)).status, 403);
});

test('result detail never rescores: stored results are returned as they are', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 2);
  await submit(c, id);
  await Attempt.updateOne({ _id: id }, { correctCount: 3, score: 3, percentage: 75, passed: true }); // tamper with the stored result
  const before2 = (await Attempt.findById(id)).toObject();
  const r = (await (await get(c, `/api/assessments/history/${id}`)).json()).data.result;
  assert.deepEqual([r.correctCount, r.percentage, r.passed], [3, 75, true]); // stored values, not recomputed
  assert.deepEqual((await Attempt.findById(id)).toObject(), before2);
});

// =============== active answer restoration ===============
test('active assessment restores saved answers in displayed order, nulls for unanswered/cleared, timer unchanged', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  const key = await keyOf(id);
  await put(c, id, [{ questionId: key[0].questionId, selectedOptionIndex: 2 }, { questionId: key[1].questionId, selectedOptionIndex: 1 }]);
  await put(c, id, [{ questionId: key[1].questionId, selectedOptionIndex: null }]); // cleared

  const stored = await Attempt.findById(id);
  const readOnce = async () => {
    const res = await get(c, `/api/assessments/${id}`);
    const text = await res.text();
    assert.equal(res.status, 200);
    return { text, a: JSON.parse(text).data.assessment };
  };
  const first = await readOnce();
  const sel = first.a.questions.map((q) => q.selectedOptionIndex);
  assert.deepEqual(sel, [2, null, null, null]);
  assert.equal(first.a.questions[0].options[2], stored.questions[0].options[2]); // index refers to the displayed list

  const again = await readOnce();
  assert.deepEqual(again.a.questions, first.a.questions); // refresh changes nothing
  assert.equal(again.a.expiresAt, first.a.expiresAt);
  assert.equal(again.a.startedAt, first.a.startedAt);
  assert.equal(new Date(again.a.expiresAt).getTime(), stored.expiresAt.getTime());
  assert.equal((await Attempt.findById(id)).expiresAt.getTime(), stored.expiresAt.getTime());

  for (const { text } of [first, again]) {
    assert.doesNotMatch(text, LEAK);
    assert.doesNotMatch(text, /"score"|"passed"|"percentage"|"correctCount"|"answers"/);
  }
  assert.ok(first.a.questions.every((q) => Object.keys(q).sort().join() === 'options,questionId,questionText,selectedOptionIndex'));

  // resuming through start returns the same restored state
  const resumed = await (await send('POST', '/api/assessments/start', { domainId: String(A._id), levelId: String(L[1]._id) }, c.cookie)).json();
  assert.deepEqual(resumed.data.assessment.questions, first.a.questions);
});

test('fresh assessments report every question as unanswered', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  const a = (await (await get(c, `/api/assessments/${id}`)).json()).data.assessment;
  assert.ok(a.questions.every((q) => q.selectedOptionIndex === null));
});

// =============== progress recovery ===============
test('recovery from passing attempts: restores lost progress, is idempotent, keeps existing completions', async () => {
  const c = await candidate(A);
  await Progress.create({ user: c.id, domain: A._id, completedLevels: [L[1]._id], highestClearedLevel: 1 });
  await makeAttempt(c.id, A, L[2], 1, { passed: true }); // finalized pass for level 2 whose progress write was "lost"
  await makeAttempt(c.id, A, L[3], 1, { passed: false, correctCount: 1, score: 1, percentage: 25 }); // failed: must not count

  for (let i = 0; i < 3; i++) {
    const p = (await (await get(c, `/api/progress/${A._id}`)).json()).data.progress;
    assert.deepEqual(levelsOf(p), { 1: 'completed', 2: 'completed', 3: 'available' });
    assert.equal(p.highestClearedLevel, 2);
  }
  const doc = await Progress.findOne({ user: c.id, domain: A._id });
  assert.deepEqual(ids(doc.completedLevels), ids([L[1]._id, L[2]._id])); // existing kept, no duplicates, failed level absent
  assert.equal(doc.highestClearedLevel, 2);
  assert.equal(await Progress.countDocuments({ user: c.id, domain: A._id }), 1);
});

test('recovery creates a missing record and never unlocks levels from failed attempts', async () => {
  const c = await candidate(A);
  await makeAttempt(c.id, A, L[1], 1, { passed: false, correctCount: 0, score: 0, percentage: 0 });
  await makeAttempt(c.id, A, L[1], 2, { status: 'expired', passed: false, correctCount: 1, score: 1, percentage: 25 });
  const p = (await (await get(c, '/api/progress')).json()).data.progress[0];
  assert.deepEqual(levelsOf(p), { 1: 'available', 2: 'locked', 3: 'locked' });
  assert.equal(await Progress.countDocuments({ user: c.id }), 0); // nothing to recover, nothing created

  await makeAttempt(c.id, A, L[1], 3, { status: 'expired', passed: true });
  const q = (await (await get(c, '/api/progress')).json()).data.progress[0];
  assert.deepEqual(levelsOf(q), { 1: 'completed', 2: 'available', 3: 'locked' });
  assert.equal(await Progress.countDocuments({ user: c.id, domain: A._id }), 1);
});

test('recovery only ever touches the authenticated candidate and never changes other domains', async () => {
  const alice = await candidate(A, B);
  const bob = await candidate(A);
  await makeAttempt(alice.id, A, L[1], 1, { passed: true });
  await get(bob, '/api/progress'); // Bob's request must not recover Alice's progress
  assert.equal(await Progress.countDocuments({ user: alice.id }), 0);
  await get(alice, `/api/progress/${A._id}`);
  assert.equal(await Progress.countDocuments({ user: alice.id, domain: A._id }), 1);
  assert.equal(await Progress.countDocuments({ user: alice.id, domain: B._id }), 0); // domain B untouched
  assert.equal(await Progress.countDocuments({ user: bob.id }), 0);
});

// =============== route ordering ===============
test('route ordering: /history is not an attempt id, /history/:id and /:id both work', async () => {
  const c = await candidate(A);
  const activeId = await begin(c, A, L[1]);

  const list = await get(c, '/api/assessments/history');
  assert.equal(list.status, 200);
  assert.ok(Array.isArray((await list.json()).data.history)); // not "Invalid attempt id"

  assert.equal((await get(c, `/api/assessments/${activeId}`)).status, 200); // /:attemptId still works
  assert.equal((await get(c, `/api/assessments/history/${activeId}`)).status, 409); // /history/:id reaches the history handler

  await submit(c, activeId);
  assert.equal((await get(c, `/api/assessments/history/${activeId}`)).status, 200);
  const finished = await (await get(c, `/api/assessments/${activeId}`)).json();
  assert.ok(finished.data.result && !finished.data.assessment); // finalized via /:attemptId still returns a result
  assert.equal((await send('GET', '/api/assessments/history/')).status, 401);
});

test('single-attempt reads ignore client-supplied query parameters (the timer cannot be influenced)', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  const before2 = (await Attempt.findById(id)).expiresAt.getTime();
  const res = await get(c, `/api/assessments/${id}?expiresAt=2099-01-01&user=${ghost()}`);
  assert.equal(res.status, 200);
  assert.equal((await Attempt.findById(id)).expiresAt.getTime(), before2);
});
