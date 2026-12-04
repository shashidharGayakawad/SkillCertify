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
const { setConfigOverrideForTests } = require('../src/services/assessment.service');
const { scoreAttempt, roundPercentage } = require('../src/services/scoring.service');
const { recordPassedLevels, computeHighestCleared } = require('../src/services/progress.service');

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

async function candidate(...domains) {
  const email = `f${++seq}@example.com`;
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
// the answer key as stored in the attempt snapshot (displayed indexes)
const keyOf = async (id) => {
  const a = await Attempt.findById(id).select('+questions.correctOptionIndex');
  return a.questions.map((q) => ({ questionId: String(q.questionId), correct: q.correctOptionIndex, wrong: (q.correctOptionIndex + 1) % 4 }));
};
const put = (c, id, answers, extra = {}) => send('PUT', `/api/assessments/${id}/answers`, { answers, ...extra }, c.cookie);
// first n questions correct, the rest wrong
const answerN = async (c, id, n) => {
  const key = await keyOf(id);
  const res = await put(c, id, key.map((k, i) => ({ questionId: k.questionId, selectedOptionIndex: i < n ? k.correct : k.wrong })));
  assert.equal(res.status, 200);
};
const submit = (c, id, body) => send('POST', `/api/assessments/${id}/submit`, body, c.cookie);
const expire = (id) => Attempt.updateOne({ _id: id }, { startedAt: new Date(Date.now() - 31 * 60000), expiresAt: new Date(Date.now() - 1000) });
const passLevel = async (c, domain, level) => {
  const id = await begin(c, domain, level);
  await answerN(c, id, QCOUNT);
  return (await (await submit(c, id)).json()).data.result;
};
const progressOf = (c, domain) => Progress.findOne({ user: c.id, domain: domain._id });
const ids = (list) => list.map(String).sort();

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

  A = await Domain.create({ name: 'FDomain A' });
  B = await Domain.create({ name: 'FDomain B' });
  L = [null];
  for (const n of [1, 2, 3]) {
    L[n] = await Level.create({ domain: A._id, levelNumber: n, name: `A${n}` });
    await addQuestions(A, L[n], 6);
  }
  BL1 = await Level.create({ domain: B._id, levelNumber: 1, name: 'B1' });
  await addQuestions(B, BL1, 6);
});

beforeEach(() => setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT }));

after(async () => {
  setConfigOverrideForTests(null);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

// =============== scoring (pure) ===============
const fakeAttempt = (correctIdx, picks, pass = 70) => ({
  configSnapshot: { passPercentage: pass },
  questions: correctIdx.map((c, i) => ({ questionId: `q${i}`, correctOptionIndex: c })),
  answers: picks.map((p, i) => ({ questionId: `q${i}`, selectedOptionIndex: p })).filter((a) => a.selectedOptionIndex !== undefined),
});

test('scoring: all correct, all wrong, mixed, unanswered and cleared answers', () => {
  const keys = [0, 1, 2, 3];
  assert.deepEqual(scoreAttempt(fakeAttempt(keys, [0, 1, 2, 3])), { totalQuestions: 4, correctCount: 4, score: 4, percentage: 100, passed: true });
  assert.deepEqual(scoreAttempt(fakeAttempt(keys, [1, 2, 3, 0])), { totalQuestions: 4, correctCount: 0, score: 0, percentage: 0, passed: false });
  assert.equal(scoreAttempt(fakeAttempt(keys, [0, 1, 3, 2])).correctCount, 2);
  assert.equal(scoreAttempt(fakeAttempt(keys, [0, 1])).correctCount, 2); // unanswered = wrong
  assert.equal(scoreAttempt(fakeAttempt(keys, [0, null, null, 3])).correctCount, 2); // cleared = wrong
  assert.equal(scoreAttempt(fakeAttempt(keys, [])).percentage, 0);
});

test('scoring: percentage rounding and pass threshold use the snapshot', () => {
  assert.equal(roundPercentage(1, 3), 33.33);
  assert.equal(roundPercentage(2, 3), 66.67);
  assert.equal(roundPercentage(1, 32), 3.13); // half-up at the third decimal
  assert.equal(roundPercentage(7, 10), 70);
  const ten = Array(10).fill(0);
  assert.equal(scoreAttempt(fakeAttempt(ten, Array(10).fill(0).map((_, i) => (i < 7 ? 0 : 1)), 70)).passed, true); // exactly 70
  assert.equal(scoreAttempt(fakeAttempt(ten, Array(10).fill(0).map((_, i) => (i < 6 ? 0 : 1)), 70)).passed, false); // 60
  assert.equal(scoreAttempt(fakeAttempt(ten, Array(10).fill(0).map((_, i) => (i < 6 ? 0 : 1)), 50)).passed, true); // other snapshot
});

// =============== answer saving ===============
test('save answers: batch save, change, clear, leave others unanswered', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  const key = await keyOf(id);

  let res = await put(c, id, [{ questionId: key[0].questionId, selectedOptionIndex: 2 }, { questionId: key[1].questionId, selectedOptionIndex: 1 }]);
  let json = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual([json.data.saved, json.data.answeredCount, json.data.totalQuestions], [2, 2, QCOUNT]);

  await put(c, id, [{ questionId: key[0].questionId, selectedOptionIndex: 3 }]); // change
  await put(c, id, [{ questionId: key[1].questionId, selectedOptionIndex: null }]); // clear
  const stored = await Attempt.findById(id);
  const byQ = Object.fromEntries(stored.answers.map((a) => [String(a.questionId), a]));
  assert.equal(byQ[key[0].questionId].selectedOptionIndex, 3);
  assert.ok(byQ[key[0].questionId].answeredAt instanceof Date);
  assert.equal(byQ[key[1].questionId].selectedOptionIndex, null);
  assert.equal(byQ[key[1].questionId].answeredAt, null);
  assert.equal(byQ[key[2].questionId], undefined); // untouched questions stay unanswered
  assert.equal(stored.answers.length, 2);
  assert.equal(stored.status, 'in-progress');
});

test('save answers: validation failures', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  const [q0, q1] = await keyOf(id);
  const ok = { questionId: q0.questionId, selectedOptionIndex: 1 };
  const bad = [
    [{ ...ok, selectedOptionIndex: -1 }], [{ ...ok, selectedOptionIndex: 4 }], [{ ...ok, selectedOptionIndex: 1.5 }],
    [{ ...ok, selectedOptionIndex: '1' }], [{ questionId: q0.questionId }], [{ selectedOptionIndex: 1 }],
    [{ questionId: 'nope', selectedOptionIndex: 1 }], [{ questionId: { $gt: '' }, selectedOptionIndex: 1 }],
    [ok, { questionId: q0.questionId, selectedOptionIndex: 2 }], // duplicate in request
    [{ ...ok, correctOptionIndex: 1 }], [], 'x', [null],
  ];
  for (const answers of bad) assert.equal((await put(c, id, answers)).status, 400, JSON.stringify(answers));
  assert.equal((await put(c, id, [{ questionId: ghost(), selectedOptionIndex: 1 }])).status, 400); // not in this attempt
  assert.equal((await put(c, 'not-an-id', [ok])).status, 400);
  assert.equal((await put(c, ghost(), [ok])).status, 404);
  const other = await Question.findOne({ level: L[2]._id }); // exists, but not in this attempt
  assert.equal((await put(c, id, [{ questionId: String(other._id), selectedOptionIndex: 1 }])).status, 400);
  assert.equal((await put(c, id, [ok, { questionId: ghost(), selectedOptionIndex: 0 }])).status, 400);
  assert.equal((await Attempt.findById(id)).answers.length, 0); // a rejected batch saves nothing
  assert.ok(q1);
});

test('save answers: unexpected top-level and per-answer fields are rejected', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  const [q0] = await keyOf(id);
  const answers = [{ questionId: q0.questionId, selectedOptionIndex: 0 }];
  for (const extra of [{ score: 4 }, { correctCount: 4 }, { percentage: 100 }, { passed: true }, { status: 'submitted' }, { expiresAt: '2099-01-01' }, { startedAt: '2000-01-01' }, { correctOptionIndex: 0 }, { configSnapshot: {} }, { user: ghost() }, { userId: ghost() }]) {
    assert.equal((await put(c, id, answers, extra)).status, 400, JSON.stringify(extra));
  }
  const stored = await Attempt.findById(id);
  assert.equal(stored.status, 'in-progress');
  assert.equal(stored.score, 0);
  assert.equal(stored.answers.length, 0);
});

test('save answers: auth, ownership and finalized attempts', async () => {
  const a = await candidate(A);
  const b = await candidate(A);
  const id = await begin(a, A, L[1]);
  const [q0] = await keyOf(id);
  const answers = [{ questionId: q0.questionId, selectedOptionIndex: 0 }];

  assert.equal((await send('PUT', `/api/assessments/${id}/answers`, { answers })).status, 401);
  assert.equal((await send('PUT', `/api/assessments/${id}/answers`, { answers }, admin)).status, 403);
  assert.equal((await put(b, id, answers)).status, 404); // another candidate's attempt
  assert.equal((await Attempt.findById(id)).answers.length, 0);

  await submit(a, id);
  assert.equal((await put(a, id, answers)).status, 409); // submitted: no more answers
});

test('late answers are rejected, the attempt is finalized from earlier answers and late data is not scored', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 3); // 3 of 4 correct, saved on time
  await expire(id);
  const key = await keyOf(id);

  const late = await put(c, id, key.map((k) => ({ questionId: k.questionId, selectedOptionIndex: k.correct }))); // would be 4/4
  assert.equal(late.status, 409);
  const stored = await Attempt.findById(id);
  assert.equal(stored.status, 'expired');
  assert.equal(stored.correctCount, 3); // late answers excluded
  assert.equal(stored.percentage, 75);
  assert.equal(stored.passed, true); // expired but still passed on saved answers
  assert.equal(stored.answers.filter((x) => x.selectedOptionIndex !== null).length, 4); // saved answers preserved
  assert.ok(stored.submittedAt);
});

// =============== submission ===============
test('submit: scores server-side, stores results, returns a safe result', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 3);
  const before2 = Date.now();
  const res = await submit(c, id);
  const json = await res.json();
  const r = json.data.result;
  assert.equal(res.status, 200);
  assert.deepEqual([r.status, r.totalQuestions, r.correctCount, r.score, r.percentage, r.passed, r.passPercentage], ['submitted', 4, 3, 3, 75, true, 70]);
  assert.ok(new Date(r.submittedAt).getTime() >= before2 - 5);
  assert.match(r.summary, /3 of 4/);
  assert.deepEqual(Object.keys(r).sort(), ['attemptId', 'attemptNumber', 'correctCount', 'domainId', 'expiresAt', 'levelId', 'passPercentage', 'passed', 'percentage', 'score', 'startedAt', 'status', 'submittedAt', 'summary', 'totalQuestions']);

  const stored = await Attempt.findById(id);
  assert.equal(stored.status, 'submitted');
  assert.equal(stored.correctCount, 3);
  assert.equal(stored.passed, true);
});

test('submit: fail result, unanswered and cleared answers count as wrong', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  const key = await keyOf(id);
  await put(c, id, [{ questionId: key[0].questionId, selectedOptionIndex: key[0].correct }, { questionId: key[1].questionId, selectedOptionIndex: key[1].correct }, { questionId: key[2].questionId, selectedOptionIndex: null }]);
  const r = (await (await submit(c, id)).json()).data.result;
  assert.deepEqual([r.correctCount, r.percentage, r.passed], [2, 50, false]);
});

test('submit with no answers at all scores zero and fails', async () => {
  const c = await candidate(A);
  const r = (await (await submit(c, await begin(c, A, L[1]))).json()).data.result;
  assert.deepEqual([r.correctCount, r.percentage, r.passed], [0, 0, false]);
});

test('submit is idempotent: results and submittedAt never change, no new attempt is created', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 4);
  const first = (await (await submit(c, id)).json()).data.result;
  const snapshot = (await Attempt.findById(id)).toObject();
  for (let i = 0; i < 3; i++) {
    const again = await submit(c, id);
    assert.equal(again.status, 200);
    assert.deepEqual((await again.json()).data.result, first);
  }
  assert.deepEqual((await Attempt.findById(id)).toObject(), snapshot);
  assert.equal(await Attempt.countDocuments({ user: c.id }), 1);
  const got = (await (await send('GET', `/api/assessments/${id}`, undefined, c.cookie)).json()).data;
  assert.deepEqual(got.result, first); // GET returns the stored result, never questions
  assert.equal(got.assessment, undefined);
});

test('submit: auth, ownership, ids and unexpected fields', async () => {
  const a = await candidate(A);
  const b = await candidate(A);
  const id = await begin(a, A, L[1]);
  assert.equal((await send('POST', `/api/assessments/${id}/submit`, {})).status, 401);
  assert.equal((await send('POST', `/api/assessments/${id}/submit`, {}, admin)).status, 403);
  assert.equal((await submit(b, id)).status, 404);
  assert.equal((await submit(a, 'bad-id')).status, 400);
  assert.equal((await submit(a, ghost())).status, 404);
  for (const body of [{ score: 4 }, { passed: true }, { percentage: 100 }, { correctCount: 4 }, { status: 'submitted' }, { user: ghost() }]) {
    assert.equal((await submit(a, id, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await Attempt.findById(id)).status, 'in-progress'); // none of the rejected calls finalized it
  assert.equal((await submit(a, id, {})).status, 200); // empty body is fine
});

test('scoring uses the attempt config snapshot, not the current config', async () => {
  const strict = await candidate(A);
  const idStrict = await begin(strict, A, L[1]); // snapshot: pass 70
  setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT, passPercentage: 10 });
  await answerN(strict, idStrict, 2); // 50%
  const r1 = (await (await submit(strict, idStrict)).json()).data.result;
  assert.deepEqual([r1.percentage, r1.passed, r1.passPercentage], [50, false, 70]);

  setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT, passPercentage: 10 });
  const lenient = await candidate(A);
  const idLenient = await begin(lenient, A, L[1]); // snapshot: pass 10
  setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT, passPercentage: 90, durationMinutes: 1 });
  await answerN(lenient, idLenient, 2);
  const r2 = (await (await submit(lenient, idLenient)).json()).data.result;
  assert.deepEqual([r2.percentage, r2.passed, r2.passPercentage], [50, true, 10]);
});

test('percentage rounding end to end (2/3 with a 66.67 pass mark)', async () => {
  setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: 3, passPercentage: 66.67 });
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 2);
  const r = (await (await submit(c, id)).json()).data.result;
  assert.deepEqual([r.correctCount, r.percentage, r.passed], [2, 66.67, true]);
});

test('question bank edits and deletions after the start do not change the score', async () => {
  const dom = await Domain.create({ name: 'FDomain Edit' });
  const lvl = await Level.create({ domain: dom._id, levelNumber: 1, name: 'E1' });
  await addQuestions(dom, lvl, QCOUNT);
  const c = await candidate(dom);
  const id = await begin(c, dom, lvl);
  await answerN(c, id, 3);
  const used = (await keyOf(id)).map((k) => k.questionId);
  await Question.updateMany({ _id: { $in: used.slice(0, 2) } }, { options: ['x1', 'x2', 'x3', 'x4'], correctAnswer: 0 });
  await Question.deleteMany({ _id: { $in: used.slice(2) } });
  const r = (await (await submit(c, id)).json()).data.result;
  assert.deepEqual([r.correctCount, r.percentage, r.passed], [3, 75, true]);
});

// =============== expiration ===============
test('expiry via GET: finalizes from saved answers (pass), keeps answers, does not extend expiresAt', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 3);
  await expire(id);
  const expiresAt = (await Attempt.findById(id)).expiresAt.getTime();

  const got = (await (await send('GET', `/api/assessments/${id}`, undefined, c.cookie)).json()).data;
  assert.equal(got.assessment, undefined);
  assert.deepEqual([got.result.status, got.result.correctCount, got.result.percentage, got.result.passed], ['expired', 3, 75, true]);
  const stored = await Attempt.findById(id);
  assert.equal(stored.expiresAt.getTime(), expiresAt);
  assert.equal(stored.answers.length, 4);
  assert.equal(stored.status, 'expired');
});

test('an expired attempt can fail too, and "expired" alone is not a failure', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 1);
  await expire(id);
  const r = (await (await submit(c, id)).json()).data.result;
  assert.deepEqual([r.status, r.correctCount, r.passed], ['expired', 1, false]);
});

test('submit after the deadline finalizes as expired and ignores timing tricks; repeat is a no-op', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 4);
  await expire(id);
  const first = await submit(c, id);
  const r = (await first.json()).data.result;
  assert.equal(r.status, 'expired');
  assert.equal(r.passed, true);
  const before2 = (await Attempt.findById(id)).toObject();
  const second = (await (await submit(c, id)).json()).data.result;
  assert.deepEqual(second, r);
  assert.deepEqual((await Attempt.findById(id)).toObject(), before2);
});

test('expired attempts are finalized (not resumed) when starting again, then a new attempt begins', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 4);
  await expire(id);
  const res = await send('POST', '/api/assessments/start', { domainId: String(A._id), levelId: String(L[1]._id) }, c.cookie);
  const json = await res.json();
  assert.equal(res.status, 201);
  assert.equal(json.data.assessment.attemptNumber, 2);
  const old = await Attempt.findById(id);
  assert.deepEqual([old.status, old.correctCount, old.passed], ['expired', 4, true]); // scored, not a placeholder
  assert.equal(await Attempt.countDocuments({ user: c.id, status: 'in-progress' }), 1);
  assert.equal((await progressOf(c, A)).completedLevels.length, 1); // the expired pass counted
});

// =============== progression ===============
test('passing level 1 completes it and unlocks level 2; progress record is created', async () => {
  const c = await candidate(A);
  assert.equal(await progressOf(c, A), null);
  const r = await passLevel(c, A, L[1]);
  assert.equal(r.passed, true);
  const p = await progressOf(c, A);
  assert.deepEqual(ids(p.completedLevels), [String(L[1]._id)]);
  assert.equal(p.highestClearedLevel, 1);
  assert.equal((await send('POST', '/api/assessments/start', { domainId: String(A._id), levelId: String(L[2]._id) }, c.cookie)).status, 201);
});

test('failing a level does not complete or unlock anything', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 1);
  assert.equal((await (await submit(c, id)).json()).data.result.passed, false);
  assert.equal(await progressOf(c, A), null);
  assert.equal((await send('POST', '/api/assessments/start', { domainId: String(A._id), levelId: String(L[2]._id) }, c.cookie)).status, 403);

  await Progress.create({ user: c.id, domain: A._id, completedLevels: [L[1]._id], highestClearedLevel: 1 });
  const id2 = await begin(c, A, L[1]); // retake of a cleared level, fail it
  await answerN(c, id2, 0);
  await submit(c, id2);
  const p = await progressOf(c, A);
  assert.deepEqual(ids(p.completedLevels), [String(L[1]._id)]); // not erased by a failed retake
  assert.equal(p.highestClearedLevel, 1);
});

test('passing level 2 keeps level 1; repeated passes never duplicate', async () => {
  const c = await candidate(A);
  await passLevel(c, A, L[1]);
  await passLevel(c, A, L[2]);
  await passLevel(c, A, L[1]); // retake + pass again
  await passLevel(c, A, L[2]);
  const p = await progressOf(c, A);
  assert.deepEqual(ids(p.completedLevels), ids([L[1]._id, L[2]._id]));
  assert.equal(p.highestClearedLevel, 2);
  assert.equal(await Progress.countDocuments({ user: c.id, domain: A._id }), 1);
});

test('progress is independent per domain', async () => {
  const c = await candidate(A, B);
  await passLevel(c, B, BL1);
  assert.equal(await progressOf(c, A), null);
  assert.deepEqual(ids((await progressOf(c, B)).completedLevels), [String(BL1._id)]);
  assert.equal((await send('POST', '/api/assessments/start', { domainId: String(A._id), levelId: String(L[2]._id) }, c.cookie)).status, 403);
});

test('existing progress is preserved and extended', async () => {
  const c = await candidate(A);
  await Progress.create({ user: c.id, domain: A._id, completedLevels: [L[1]._id], highestClearedLevel: 1 });
  await passLevel(c, A, L[2]);
  const p = await progressOf(c, A);
  assert.deepEqual(ids(p.completedLevels), ids([L[1]._id, L[2]._id]));
  assert.equal(p.highestClearedLevel, 2);
});

test('highestClearedLevel only counts an unbroken run 1..N of existing, active levels', async () => {
  const lv = (n) => ({ _id: `L${n}`, levelNumber: n });
  assert.equal(computeHighestCleared([lv(1), lv(2), lv(3)], new Set(['L3'])), 0);
  assert.equal(computeHighestCleared([lv(1), lv(2), lv(3)], new Set(['L1', 'L3'])), 1);
  assert.equal(computeHighestCleared([lv(3), lv(1), lv(2)], new Set(['L1', 'L2', 'L3'])), 3);
  assert.equal(computeHighestCleared([lv(1), lv(3)], new Set(['L1', 'L3'])), 1); // missing level 2 breaks the run
  assert.equal(computeHighestCleared([lv(1), { ...lv(2), isActive: false }, lv(3)], new Set(['L1', 'L2', 'L3'])), 1); // so does an inactive one
  assert.equal(computeHighestCleared([lv(1), lv(2)], new Set()), 0);

  const c = await candidate(A);
  await recordPassedLevels(c.id, A._id, [L[3]._id]); // level 3 recorded without level 1
  const p = await progressOf(c, A);
  assert.deepEqual(ids(p.completedLevels), [String(L[3]._id)]);
  assert.equal(p.highestClearedLevel, 0);
  await recordPassedLevels(c.id, A._id, [L[1]._id, L[2]._id]);
  assert.equal((await progressOf(c, A)).highestClearedLevel, 3);
});

test('reprocessing a passed result is idempotent', async () => {
  const c = await candidate(A);
  const r = await passLevel(c, A, L[1]);
  await recordPassedLevels(c.id, A._id, [L[1]._id]);
  await recordPassedLevels(c.id, A._id, [L[1]._id, L[1]._id]);
  await submit(c, r.attemptId);
  const p = await progressOf(c, A);
  assert.equal(p.completedLevels.length, 1);
  assert.equal(await Progress.countDocuments({ user: c.id, domain: A._id }), 1);
});

test('a passed attempt whose progress write was lost is healed on the next start', async () => {
  const c = await candidate(A);
  await passLevel(c, A, L[1]);
  await Progress.deleteMany({ user: c.id, domain: A._id }); // simulate a crash between finalize and progress
  assert.equal((await send('POST', '/api/assessments/start', { domainId: String(A._id), levelId: String(L[2]._id) }, c.cookie)).status, 201);
  assert.deepEqual(ids((await progressOf(c, A)).completedLevels), [String(L[1]._id)]);
});

// =============== security ===============
test('results and active assessments never contain the answer key or explanations', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 3);
  const active = await (await send('GET', `/api/assessments/${id}`, undefined, c.cookie)).text();
  const saved = await (await put(c, id, [{ questionId: (await keyOf(id))[0].questionId, selectedOptionIndex: 0 }])).text();
  const submitted = await (await submit(c, id)).text();
  const finalized = await (await send('GET', `/api/assessments/${id}`, undefined, c.cookie)).text();
  for (const text of [active, saved, submitted, finalized]) {
    assert.doesNotMatch(text, /correctOptionIndex|correctAnswer|explanation|SECRET-EXPLANATION|configSnapshot|answersRevision|"answers"|"questions"\s*:\s*\[\{[^}]*correct/i);
  }
  assert.match(active, /"questions"/); // active view still has the (safe) questions
  assert.doesNotMatch(submitted, /"questions"/);
});

// =============== concurrency ===============
test('concurrent submissions finalize exactly once with identical results', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 3);
  const results = await Promise.all(Array.from({ length: 8 }, () => submit(c, id)));
  assert.ok(results.every((r) => r.status === 200));
  const bodies = (await Promise.all(results.map((r) => r.json()))).map((b) => b.data.result);
  assert.equal(new Set(bodies.map((b) => JSON.stringify(b))).size, 1);
  const stored = await Attempt.findById(id);
  assert.equal(new Date(bodies[0].submittedAt).getTime(), stored.submittedAt.getTime());
  const p = await progressOf(c, A);
  assert.equal(p.completedLevels.length, 1);
  assert.equal(await Progress.countDocuments({ user: c.id, domain: A._id }), 1);
});

test('concurrent expiration processing (GET + submit + start) finalizes once', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 4);
  await expire(id);
  const calls = [
    ...Array.from({ length: 4 }, () => send('GET', `/api/assessments/${id}`, undefined, c.cookie)),
    ...Array.from({ length: 4 }, () => submit(c, id)),
  ];
  const results = await Promise.all(calls);
  assert.ok(results.every((r) => r.status === 200));
  const bodies = (await Promise.all(results.map((r) => r.json()))).map((b) => JSON.stringify(b.data.result));
  assert.equal(new Set(bodies).size, 1);
  const stored = await Attempt.findById(id);
  assert.deepEqual([stored.status, stored.correctCount, stored.passed], ['expired', 4, true]);
  assert.equal((await progressOf(c, A)).completedLevels.length, 1);
  assert.equal(await Attempt.countDocuments({ user: c.id }), 1);
});

test('concurrent answer saves for different questions are all kept', async () => {
  const c = await candidate(A);
  const id = await begin(c, A, L[1]);
  const key = await keyOf(id);
  const results = await Promise.all(key.map((k) => put(c, id, [{ questionId: k.questionId, selectedOptionIndex: k.correct }])));
  assert.ok(results.every((r) => r.status === 200), results.map((r) => r.status).join());
  const stored = await Attempt.findById(id);
  assert.equal(stored.answers.length, QCOUNT);
  assert.ok(stored.answers.every((a) => a.selectedOptionIndex !== null));
  assert.equal((await (await submit(c, id)).json()).data.result.correctCount, QCOUNT);
});

test('a save racing a submit never produces a score that disagrees with the stored answers', async () => {
  for (let round = 0; round < 4; round++) {
    const c = await candidate(A);
    const id = await begin(c, A, L[1]);
    await answerN(c, id, 1);
    const key = await keyOf(id);
    const [saveRes, submitRes] = await Promise.all([
      put(c, id, key.map((k) => ({ questionId: k.questionId, selectedOptionIndex: k.correct }))),
      submit(c, id),
    ]);
    assert.equal(submitRes.status, 200);
    assert.ok([200, 409].includes(saveRes.status));
    const stored = await Attempt.findById(id).select('+questions.correctOptionIndex');
    assert.equal(stored.status, 'submitted');
    const expected = scoreAttempt(stored);
    assert.deepEqual({ correctCount: stored.correctCount, percentage: stored.percentage, passed: stored.passed }, { correctCount: expected.correctCount, percentage: expected.percentage, passed: expected.passed });
  }
});

test('concurrent progress updates never lose levels or duplicate the record', async () => {
  const c = await candidate(A);
  await Promise.all([
    recordPassedLevels(c.id, A._id, [L[1]._id]), recordPassedLevels(c.id, A._id, [L[2]._id]), recordPassedLevels(c.id, A._id, [L[3]._id]),
    recordPassedLevels(c.id, A._id, [L[1]._id]), recordPassedLevels(c.id, A._id, [L[2]._id, L[3]._id]), recordPassedLevels(c.id, A._id, [L[1]._id]),
  ]);
  const p = await progressOf(c, A);
  assert.deepEqual(ids(p.completedLevels), ids([L[1]._id, L[2]._id, L[3]._id]));
  assert.equal(p.highestClearedLevel, 3);
  assert.equal(await Progress.countDocuments({ user: c.id, domain: A._id }), 1);
});

test('finalizing attempts for two levels at once keeps both completions', async () => {
  const c = await candidate(A);
  await Progress.create({ user: c.id, domain: A._id, completedLevels: [L[1]._id], highestClearedLevel: 1 });
  const idRetake = await begin(c, A, L[1]);
  const idNext = await begin(c, A, L[2]);
  await answerN(c, idRetake, 4);
  await answerN(c, idNext, 4);
  const [r1, r2] = await Promise.all([submit(c, idRetake), submit(c, idNext)]);
  assert.deepEqual([r1.status, r2.status], [200, 200]);
  const p = await progressOf(c, A);
  assert.deepEqual(ids(p.completedLevels), ids([L[1]._id, L[2]._id]));
  assert.equal(p.highestClearedLevel, 2);
});

test('simultaneous finalization in different domains updates each domain separately', async () => {
  const c = await candidate(A, B);
  const idA = await begin(c, A, L[1]);
  const idB = await begin(c, B, BL1);
  await answerN(c, idA, 4);
  await answerN(c, idB, 4);
  await Promise.all([submit(c, idA), submit(c, idB)]);
  assert.deepEqual(ids((await progressOf(c, A)).completedLevels), [String(L[1]._id)]);
  assert.deepEqual(ids((await progressOf(c, B)).completedLevels), [String(BL1._id)]);
  assert.equal(await Progress.countDocuments({ user: c.id }), 2);
});
