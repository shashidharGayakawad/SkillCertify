process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

// Stage 8D: GET /api/rankings/me, /api/rankings/me/domains/:domainId, /api/rankings/methodology.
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
const { rankingConfig } = require('../src/config/ranking');
const { setConfigOverrideForTests } = require('../src/services/assessment.service');

const QCOUNT = 4; // 3 correct = 75% (pass), 4 = 100%, 1 = 25% (fail)
let server;
let base;
let adminCookie;
let seq = 0;

const send = (method, path, body, cookie) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];
const oid = () => new mongoose.Types.ObjectId();

async function makeDomain(name, specs = [1, 2, 3]) {
  const domain = await Domain.create({ name });
  const L = {};
  for (const n of specs) {
    L[n] = await Level.create({ domain: domain._id, levelNumber: n, name: `${name} L${n}` });
    for (let i = 0; i < 6; i++) {
      await Question.create({ domain: domain._id, level: L[n]._id, questionText: `${name} L${n} question ${i}`, options: [`${i}a`, `${i}b`, `${i}c`, `${i}d`], correctAnswer: i % 4 });
    }
  }
  return { domain, L };
}

async function candidate(...domains) {
  const email = `rk${++seq}@example.com`;
  const cookie = cookieOf(await send('POST', '/api/auth/register', { name: 'Rank Cand', email, password: 'Password123' }));
  const u = await User.findOne({ email });
  for (const d of domains) await Enrollment.create({ user: u._id, domain: d.domain._id });
  return { cookie, id: u._id, email };
}

async function begin(c, d, level) {
  const res = await send('POST', '/api/assessments/start', { domainId: String(d.domain._id), levelId: String(d.L[level]._id) }, c.cookie);
  assert.equal(res.status, 201, `start failed: ${res.status}`);
  return (await res.json()).data.assessment.attemptId;
}
async function answer(c, id, correct) {
  const a = await Attempt.findById(id).select('+questions.correctOptionIndex');
  const answers = a.questions.map((q, i) => ({ questionId: String(q.questionId), selectedOptionIndex: i < correct ? q.correctOptionIndex : (q.correctOptionIndex + 1) % 4 }));
  assert.equal((await send('PUT', `/api/assessments/${id}/answers`, { answers }, c.cookie)).status, 200);
}
const submit = (c, id) => send('POST', `/api/assessments/${id}/submit`, undefined, c.cookie);
async function take(c, d, level, correct) {
  const id = await begin(c, d, level);
  await answer(c, id, correct);
  assert.equal((await submit(c, id)).status, 200);
  return id;
}

// Raw attempt (bypasses the assessment flow and its hook): simulates missed refreshes and corrupted data.
async function addAttempt(user, d, level, pct, opts = {}) {
  seq += 1;
  await Attempt.collection.insertOne({
    user, domain: d.domain._id, level: d.L[level]._id, attemptNumber: 1000 + seq, status: 'submitted',
    startedAt: new Date(), expiresAt: new Date(Date.now() + 60000), submittedAt: new Date(Date.now() + seq),
    totalQuestions: 100, correctCount: pct, score: pct, percentage: pct, passed: opts.passed ?? pct >= 70,
    configSnapshot: { passPercentage: 70, questionCount: 100, durationMinutes: 30, negativeMarking: false, randomizeQuestions: true, randomizeOptions: true },
    questions: [{ questionId: oid(), questionText: 'SECRET QUESTION TEXT', options: ['a', 'b', 'c', 'd'], correctOptionIndex: 2 }],
    answers: [{ questionId: oid(), selectedOptionIndex: 1 }],
  });
}

const me = async (c) => {
  const res = await send('GET', '/api/rankings/me', undefined, c.cookie);
  return { status: res.status, text: await res.text() };
};
const meJson = async (c) => {
  const r = await me(c);
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text).data;
};
const itemOf = async (c, d) => (await meJson(c)).domains.find((x) => x.domainId === String(d.domain._id));
const detail = async (c, domainId, query = '') => {
  const res = await send('GET', `/api/rankings/me/domains/${domainId}${query}`, undefined, c.cookie);
  return { status: res.status, text: await res.text() };
};
const detailJson = async (c, d) => {
  const r = await detail(c, String(d.domain._id));
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text).data.domainScore;
};
const recordOf = (c, d) => Score.findOne({ user: c.id, domain: d.domain._id }).lean();
const expectedScore = async (c, d) => {
  const r = computeDomainScore((await domainScores.loadDomainInputs(c.id, [d.domain._id])).get(String(d.domain._id)));
  return r.qualifies ? r.scoreE4 / 10000 : null;
};
const quiet = (t) => {
  const events = [];
  t.mock.method(console, 'error', (line) => {
    try {
      events.push(JSON.parse(line));
    } catch {
      events.push({ event: 'other' });
    }
  });
  return events;
};

const SUMMARY_KEYS = ['activeLevelCount', 'calculatedAt', 'domainActive', 'domainId', 'domainName', 'domainSlug', 'enrolled', 'highestConsecutiveClearedLevelNumber',
  'highestPassedLevelNumber', 'nextLevel', 'qualifies', 'score', 'scoreState', 'status', 'trackComplete'];
const DETAIL_KEYS = [...SUMMARY_KEYS, 'calculation', 'lastChange', 'levels', 'rankingVersion'].sort();
const LEVEL_KEYS = ['achievedAt', 'attemptNumber', 'bestPercentage', 'blockedBy', 'countsTowardScore', 'levelId', 'levelName', 'levelNumber', 'passed', 'position', 'weight'];
const LEAK = /questionText|SECRET|"options"|correctOptionIndex|correctAnswer|selectedOptionIndex|"answers"|fingerprint|catalogHash|catalogSnapshot|integrity|issues|PASS_FLAG|bestAttempt|attemptId|revision|"_id"|"user"|email|password|"__v"/;

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.init(), Domain.init(), Level.init(), Question.init(), Enrollment.init(), Progress.init(), Attempt.init(), Certificate.init(), Score.init()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  await User.create({ name: 'Admin', email: 'rank-admin@example.com', password: 'Password123', role: 'admin' });
  adminCookie = cookieOf(await send('POST', '/api/auth/login', { email: 'rank-admin@example.com', password: 'Password123' }));
});

beforeEach(() => setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT }));

after(async () => {
  setConfigOverrideForTests(null);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

// ================= authentication, authorization, ownership =================
test('1. unauthenticated requests are rejected', async () => {
  assert.equal((await send('GET', '/api/rankings/me')).status, 401);
  assert.equal((await send('GET', `/api/rankings/me/domains/${oid()}`)).status, 401);
});

test('2. admins get 403 on candidate endpoints; methodology is public and identical for everyone', async () => {
  assert.equal((await send('GET', '/api/rankings/me', undefined, adminCookie)).status, 403);
  assert.equal((await send('GET', `/api/rankings/me/domains/${oid()}`, undefined, adminCookie)).status, 403);
  const anon = await send('GET', '/api/rankings/methodology');
  const admin = await send('GET', '/api/rankings/methodology', undefined, adminCookie);
  assert.deepEqual([anon.status, admin.status], [200, 200]);
  assert.deepEqual(await anon.json(), await admin.json());
});

test('3. a candidate never sees another candidate\'s scores; unrelated and unknown domains look the same', async () => {
  const d = await makeDomain('Owner X');
  const owner = await candidate(d);
  await take(owner, d, 1, 4);
  const other = await candidate();
  assert.deepEqual((await meJson(other)).domains, []);
  const unrelated = await detail(other, String(d.domain._id));
  const unknown = await detail(other, String(oid()));
  assert.deepEqual([unrelated.status, unknown.status], [404, 404]);
  assert.deepEqual(JSON.parse(unrelated.text), JSON.parse(unknown.text));
  assert.equal(JSON.parse(unknown.text).message, 'Domain score not found');
  assert.equal(await Score.countDocuments({ user: other.id }), 0);
});

// ================= states =================
test('4. empty candidate state', async () => {
  const c = await candidate();
  assert.deepEqual(await meJson(c), { rankingVersion: 1, domains: [] });
});

test('5. enrolled domain without attempts: not-started, computed read-only, no record created', async () => {
  const d = await makeDomain('Fresh Domain');
  const c = await candidate(d);
  const item = await itemOf(c, d);
  assert.deepEqual(
    [item.status, item.scoreState, item.qualifies, item.score, item.activeLevelCount, item.highestConsecutiveClearedLevelNumber, item.nextLevel, item.calculatedAt, item.enrolled],
    ['not-started', 'current', false, null, 3, 0, { levelNumber: 1, status: 'available' }, null, true],
  );
  const det = await detailJson(c, d);
  assert.deepEqual(det.levels.map((l) => [l.levelNumber, l.weight, l.passed, l.bestPercentage]), [[1, 1, false, null], [2, 1.5, false, null], [3, 2, false, null]]);
  assert.deepEqual([det.status, det.score, det.lastChange], ['not-started', null, null]);
  assert.equal(await Score.countDocuments({ user: c.id }), 0);
});

test('6. failed attempts only: not-started and no record; once unenrolled, not listed', async () => {
  const d = await makeDomain('Failing Domain');
  const c = await candidate(d);
  await take(c, d, 1, 1);
  const item = await itemOf(c, d);
  assert.deepEqual([item.status, item.score], ['not-started', null]);
  assert.equal(await Score.countDocuments({ user: c.id }), 0);
  assert.equal((await send('DELETE', `/api/candidate/domains/${d.domain._id}`, undefined, c.cookie)).status, 200);
  assert.equal(await itemOf(c, d), undefined);
  assert.equal((await detail(c, String(d.domain._id))).status, 404);
});

test('7. passing domain score, level breakdown, and summary/detail agreement', async () => {
  const d = await makeDomain('Passing Domain');
  const c = await candidate(d);
  await take(c, d, 1, 3);
  await take(c, d, 2, 4);
  const item = await itemOf(c, d);
  assert.deepEqual([item.status, item.scoreState, item.qualifies, item.score], ['qualified', 'current', true, 50]); // (2·7500 + 3·10000)·100/9
  assert.equal(item.score, await expectedScore(c, d));
  const det = await detailJson(c, d);
  assert.deepEqual(det.calculation, { numerator: 45000, denominator: 9, activeLevelCount: 3, formula: det.calculation.formula });
  assert.deepEqual(det.levels.map((l) => [l.weight, l.bestPercentage, l.countsTowardScore, l.passed]), [[1, 75, true, true], [1.5, 100, true, true], [2, null, false, false]]);
  assert.equal(det.levels[0].levelName, 'Passing Domain L1');
  assert.equal(det.levels[0].attemptNumber, 1);
  assert.ok(det.levels[0].achievedAt);
  assert.equal(det.rankingVersion, rankingConfig.rankingVersion);
  for (const k of SUMMARY_KEYS) assert.deepEqual(det[k], item[k], k); // same semantics on both endpoints
});

test('8. a missing score record is repaired on read', async () => {
  const d = await makeDomain('Missing Record');
  const c = await candidate(d);
  await addAttempt(c.id, d, 1, 85); // finalized without the hook
  assert.equal(await recordOf(c, d), null);
  const item = await itemOf(c, d);
  assert.deepEqual([item.status, item.scoreState, item.score], ['qualified', 'current', 18.8889]);
  assert.equal((await recordOf(c, d)).scoreE4, 188889);
});

test('9. a stale catalog hash is refreshed on read', async () => {
  const d = await makeDomain('Catalog Change');
  const c = await candidate(d);
  await take(c, d, 1, 3);
  await take(c, d, 2, 4);
  await Level.create({ domain: d.domain._id, levelNumber: 4, name: 'Catalog Change L4' });
  const item = await itemOf(c, d);
  assert.deepEqual([item.score, item.activeLevelCount, item.scoreState], [32.1429, 4, 'current']); // 4500000/14
  const det = await detailJson(c, d);
  assert.deepEqual([det.lastChange.reason, det.lastChange.previousScore], ['catalog-changed', 50]);
});

test('10. a ranking-version mismatch is refreshed on read', async () => {
  const d = await makeDomain('Version Change');
  const c = await candidate(d);
  await take(c, d, 1, 4);
  await Score.updateOne({ user: c.id, domain: d.domain._id }, { rankingVersion: 0 });
  assert.equal((await itemOf(c, d)).scoreState, 'current');
  const rec = await recordOf(c, d);
  assert.deepEqual([rec.rankingVersion, rec.lastChange.reason], [1, 'version-changed']);
});

test('11. integrity problem: under-review with the last valid score, no internal details', async (t) => {
  quiet(t);
  const d = await makeDomain('Review Domain')  /* name must not contain leak-pattern words */;
  const c = await candidate(d);
  await take(c, d, 1, 3);
  await addAttempt(c.id, d, 2, 80, { passed: false }); // stored as failed although 80 ≥ 70
  const r = await me(c);
  assert.doesNotMatch(r.text, LEAK);
  const item = JSON.parse(r.text).data.domains.find((x) => x.domainId === String(d.domain._id));
  assert.deepEqual([item.status, item.scoreState, item.score], ['qualified', 'under-review', 16.6667]);
  const det = await detail(c, String(d.domain._id));
  assert.doesNotMatch(det.text, LEAK);
  const ds = JSON.parse(det.text).data.domainScore;
  assert.deepEqual([ds.scoreState, ds.score], ['under-review', 16.6667]);
});

test('12. integrity-only (never valid): pending, under-review, null score', async (t) => {
  quiet(t);
  const d = await makeDomain('Pending Domain');
  const c = await candidate(d);
  await addAttempt(c.id, d, 1, 80, { passed: false });
  const item = await itemOf(c, d);
  assert.deepEqual([item.status, item.scoreState, item.score, item.qualifies, item.calculatedAt], ['pending', 'under-review', null, false, null]);
  const det = await detailJson(c, d);
  assert.deepEqual([det.status, det.scoreState, det.levels, det.calculation], ['pending', 'under-review', [], null]);
});

test('13. refresh failures: stored data returned as stale (or pending), never as current; logged', async (t) => {
  const events = quiet(t);
  const d = await makeDomain('Refresh Failure');
  const e = await makeDomain('Refresh Failure Empty');
  const c = await candidate(d, e);
  await take(c, d, 1, 4);
  await addAttempt(c.id, d, 2, 100); // a newer pass the failing refresh cannot see
  t.mock.method(domainScores, 'refreshCandidateScores', () => Promise.reject(new Error('refresh down')));
  t.mock.method(domainScores, 'refreshDomainScore', () => Promise.reject(new Error('refresh down')));
  const data = await meJson(c);
  const item = data.domains.find((x) => x.domainId === String(d.domain._id));
  assert.deepEqual([item.status, item.scoreState, item.score], ['qualified', 'stale', 22.2222]); // stored, not the newer value
  const empty = data.domains.find((x) => x.domainId === String(e.domain._id));
  assert.deepEqual([empty.status, empty.scoreState, empty.score], ['pending', 'stale', null]);
  const det = await detailJson(c, d);
  assert.deepEqual([det.scoreState, det.score], ['stale', 22.2222]);
  const detEmpty = await detailJson(c, e);
  assert.deepEqual([detEmpty.status, detEmpty.scoreState], ['pending', 'stale']);
  const logged = events.filter((x) => x.event === 'domain-score-read-refresh-failed');
  assert.ok(logged.length >= 3);
  assert.ok(logged.every((x) => x.userId === String(c.id) && /refresh down/.test(x.error)));
});

test('14. contended refresh: stored data returned as stale', async (t) => {
  const d = await makeDomain('Contended Domain');
  const c = await candidate(d);
  await take(c, d, 1, 4);
  t.mock.method(domainScores, 'refreshDomainScore', async () => ({ state: 'contended', result: null, record: null }));
  t.mock.method(domainScores, 'refreshCandidateScores', async () => [{ domainId: String(d.domain._id), state: 'contended', result: null, record: null }]);
  const det = await detailJson(c, d);
  assert.deepEqual([det.status, det.scoreState, det.score], ['qualified', 'stale', 22.2222]);
  const item = await itemOf(c, d);
  assert.deepEqual([item.status, item.scoreState, item.score], ['qualified', 'stale', 22.2222]);
});

test('15. inactive domain: domain-inactive, null score, still visible', async () => {
  const d = await makeDomain('Inactive Later');
  const c = await candidate(d);
  await take(c, d, 1, 4);
  await Domain.updateOne({ _id: d.domain._id }, { isActive: false });
  const item = await itemOf(c, d);
  assert.deepEqual([item.status, item.qualifies, item.score, item.domainActive, item.scoreState], ['domain-inactive', false, null, false, 'current']);
  assert.equal((await detailJson(c, d)).status, 'domain-inactive');
});

test('16. achievements survive unenrollment', async () => {
  const d = await makeDomain('Unenrolled Later');
  const c = await candidate(d);
  await take(c, d, 1, 4);
  assert.equal((await send('DELETE', `/api/candidate/domains/${d.domain._id}`, undefined, c.cookie)).status, 200);
  const item = await itemOf(c, d);
  assert.deepEqual([item.enrolled, item.status, item.score], [false, 'qualified', 22.2222]);
  assert.deepEqual([(await detailJson(c, d)).enrolled, (await detailJson(c, d)).score], [false, 22.2222]);
});

test('17. malformed ids (400), unknown ids (404), unknown query parameters (400)', async () => {
  const c = await candidate();
  assert.equal((await detail(c, 'nope')).status, 400);
  assert.equal((await detail(c, String(oid()))).status, 404);
  assert.equal((await detail(c, String(oid()), '?userId=x')).status, 400);
  assert.equal((await send('GET', `/api/rankings/me?userId=${oid()}`, undefined, c.cookie)).status, 400);
  assert.equal((await send('GET', '/api/rankings/methodology?x=1')).status, 400);
});

test('18. responses expose only whitelisted fields (no answers, keys, hashes, ids or account data)', async () => {
  const d = await makeDomain('Leak Domain');
  const c = await candidate(d);
  await take(c, d, 1, 4);
  await addAttempt(c.id, d, 2, 90); // carries question/answer snapshots
  const r = await me(c);
  assert.doesNotMatch(r.text, LEAK);
  assert.doesNotMatch(r.text, new RegExp(c.email));
  const item = JSON.parse(r.text).data.domains[0];
  assert.deepEqual(Object.keys(item).sort(), SUMMARY_KEYS);
  const det = await detail(c, String(d.domain._id));
  assert.doesNotMatch(det.text, LEAK);
  const ds = JSON.parse(det.text).data.domainScore;
  assert.deepEqual(Object.keys(ds).sort(), DETAIL_KEYS);
  assert.deepEqual(Object.keys(ds.levels[0]).sort(), LEVEL_KEYS);
  assert.deepEqual(Object.keys(ds.lastChange).sort(), ['at', 'previousScore', 'reason']);
  const m = await (await send('GET', '/api/rankings/methodology')).text();
  assert.doesNotMatch(m, LEAK);
});

test('19. methodology is derived from the frozen ranking configuration', async () => {
  const m = (await (await send('GET', '/api/rankings/methodology')).json()).data.methodology;
  assert.deepEqual([m.rankingVersion, m.scoreScale, m.decimals], [rankingConfig.rankingVersion, rankingConfig.scoreScale, 4]);
  assert.deepEqual(m.levelWeight.examples, [1, 2, 3, 4, 5].map((p) => ({ position: p, weight: rankingConfig.weightX2(p) / 2 })));
  assert.deepEqual(m.levelWeight.examples.map((x) => x.weight), [1, 1.5, 2, 2.5, 3]);
  assert.deepEqual(m.statuses.status, ['qualified', 'no-cleared-run', 'domain-inactive', 'no-active-levels', 'not-started', 'pending']);
  assert.deepEqual(m.statuses.scoreState, ['current', 'under-review', 'stale']);
});

// ================= concurrency =================
test('20. concurrent reads converge on one record and the same current score', async () => {
  const d = await makeDomain('Concurrent Reads');
  const c = await candidate(d);
  await take(c, d, 1, 3);
  await addAttempt(c.id, d, 1, 95); // better pass found only by reads
  const results = await Promise.all(Array.from({ length: 10 }, () => meJson(c)));
  const scores = results.map((r) => r.domains.find((x) => x.domainId === String(d.domain._id)));
  assert.ok(scores.every((s) => s.score === 21.1111 && s.scoreState === 'current'));
  assert.equal(await Score.countDocuments({ user: c.id, domain: d.domain._id }), 1);
  assert.ok((await recordOf(c, d)).revision <= 3);
});

test('21. reads during assessment submissions end consistent with a fresh calculation', async () => {
  const d = await makeDomain('Reads During Submit');
  const c = await candidate(d);
  await take(c, d, 1, 3);
  const retake = await begin(c, d, 1);
  const next = await begin(c, d, 2);
  await answer(c, retake, 4);
  await answer(c, next, 4);
  const [s1, s2, r1, r2] = await Promise.all([submit(c, retake), submit(c, next), me(c), detail(c, String(d.domain._id))]);
  assert.deepEqual([s1.status, s2.status, r1.status, r2.status], [200, 200, 200, 200]);
  const item = await itemOf(c, d);
  assert.deepEqual([item.score, item.scoreState], [await expectedScore(c, d), 'current']);
  assert.equal(item.score, 55.5556);
  assert.equal(await Score.countDocuments({ user: c.id, domain: d.domain._id }), 1);
});

// ================= edge cases and failures =================
test('deterministic ordering by domain name', async () => {
  const z = await makeDomain('Zeta Order');
  const a = await makeDomain('Alpha Order');
  const m = await makeDomain('Mu Order');
  const c = await candidate(z, a, m);
  assert.deepEqual((await meJson(c)).domains.map((x) => x.domainName), ['Alpha Order', 'Mu Order', 'Zeta Order']);
});

test('a score record whose domain was deleted: listed without leaking data; detail 404', async (t) => {
  quiet(t);
  const d = await makeDomain('Deleted Later');
  const c = await candidate(d);
  await take(c, d, 1, 4);
  await Domain.deleteOne({ _id: d.domain._id }); // only possible with direct database edits
  const r = await me(c);
  assert.doesNotMatch(r.text, LEAK);
  const item = JSON.parse(r.text).data.domains.find((x) => x.domainId === String(d.domain._id));
  assert.deepEqual([item.domainName, item.domainActive, item.scoreState], [null, false, 'under-review']);
  assert.equal((await detail(c, String(d.domain._id))).status, 404);
});

test('database unavailable: existing 500 convention', async (t) => {
  quiet(t);
  const c = await candidate();
  t.mock.method(Enrollment, 'find', () => {
    throw new Error('database unavailable');
  });
  let res = await send('GET', '/api/rankings/me', undefined, c.cookie);
  assert.equal(res.status, 500);
  assert.equal((await res.json()).success, false);
  t.mock.method(Domain, 'findById', () => {
    throw new Error('database unavailable');
  });
  res = await send('GET', `/api/rankings/me/domains/${oid()}`, undefined, c.cookie);
  assert.equal(res.status, 500);
  assert.equal((await res.json()).success, false);
});
