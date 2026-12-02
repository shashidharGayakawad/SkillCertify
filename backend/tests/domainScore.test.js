process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

// Stage 8B: CandidateDomainScore persistence and the compare-and-set refresh service (real test database).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Domain = require('../src/models/Domain');
const Level = require('../src/models/Level');
const Attempt = require('../src/models/AssessmentAttempt');
const Score = require('../src/models/CandidateDomainScore');
const { rankingConfig } = require('../src/config/ranking');
const { computeDomainScore } = require('../src/services/rankingMath');
const {
  refreshDomainScore, refreshCandidateScores, loadDomainInputs, toScoreFields, changeReason, isRecordUsable,
} = require('../src/services/domainScore.service');

// ---------------- fixtures ----------------
const oid = () => new mongoose.Types.ObjectId();
let seq = 0;
const T0 = Date.UTC(2026, 0, 1);

// A domain with the given level specs ([n] or [n, isActive]); returns { domain, L: { n: level } }.
async function makeDomain(specs = [1, 2, 3], { active = true } = {}) {
  const domain = await Domain.create({ name: `Score Domain ${++seq}`, isActive: active });
  const L = {};
  for (const spec of specs) {
    const [n, isActive = true] = Array.isArray(spec) ? spec : [spec];
    L[n] = await Level.create({ domain: domain._id, levelNumber: n, name: `Level ${n}`, isActive });
  }
  return { domain, L };
}

// Inserts an attempt directly (bypassing validation, so tests can also create corrupt data).
// pct must be an integer unless counts are given. Defaults produce a consistent finalized attempt.
async function addAttempt(user, d, levelNumber, pct, opts = {}) {
  seq += 1;
  const passMark = opts.passMark ?? 70;
  const [correctCount, totalQuestions] = opts.counts ?? [pct, 100];
  const doc = {
    _id: oid(),
    user,
    domain: d.domain._id,
    level: opts.level ?? d.L[levelNumber]._id,
    attemptNumber: seq,
    status: opts.status ?? 'submitted',
    startedAt: new Date(T0 + seq * 1000 - 500),
    expiresAt: new Date(T0 + seq * 1000 + 1800000),
    submittedAt: opts.submittedAt ?? new Date(T0 + seq * 1000),
    totalQuestions,
    correctCount,
    score: correctCount,
    percentage: pct,
    passed: opts.passed ?? pct >= passMark,
    configSnapshot: { passPercentage: passMark, questionCount: totalQuestions, durationMinutes: 30, negativeMarking: false, randomizeQuestions: true, randomizeOptions: true },
    questions: opts.questions ?? [],
    answers: [],
  };
  await Attempt.collection.insertOne(doc);
  return doc;
}

const refresh = (user, d, opts) => refreshDomainScore(user, d.domain._id, opts);
const recordOf = (user, d) => Score.findOne({ user, domain: d.domain._id }).lean();
const expected = async (user, d) => computeDomainScore((await loadDomainInputs(user, [d.domain._id])).get(String(d.domain._id)));
const VALID_FIELDS = ['rankingVersion', 'catalogHash', 'fingerprint', 'status', 'qualifies', 'scoreE4', 'weightedNumerator', 'weightedDenominator',
  'activeLevelCount', 'highestConsecutiveClearedLevelNumber', 'highestPassedLevelNumber', 'highestClearedP', 'nextLevel', 'trackComplete',
  'catalogSnapshot', 'levels', 'validComputedAt', 'lastChange'];
const validPart = (rec) => Object.fromEntries(VALID_FIELDS.map((k) => [k, rec[k]]));

// Captures console.error JSON events for the duration of a test.
function captureLogs(t) {
  const events = [];
  t.mock.method(console, 'error', (line) => {
    try {
      events.push(JSON.parse(line));
    } catch {
      events.push({ event: 'other', line });
    }
  });
  return { count: (name) => events.filter((e) => e.event === name).length, events };
}

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([Domain.init(), Level.init(), Attempt.init(), Score.init()]);
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

// ================= creation and updates =================
test('1. first computation creates a complete, verified record (E1: 48.8889)', async () => {
  const d = await makeDomain();
  const u = oid();
  const a1 = await addAttempt(u, d, 1, 85);
  await addAttempt(u, d, 2, 90);
  const res = await refresh(u, d);
  assert.equal(res.state, 'created');
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.qualifies, rec.status, rec.revision], [488889, true, 'qualified', 1]); // verified without a 2nd write
  assert.deepEqual([rec.weightedNumerator, rec.weightedDenominator, rec.activeLevelCount], [44000, 9, 3]);
  assert.deepEqual([rec.highestConsecutiveClearedLevelNumber, rec.highestPassedLevelNumber, rec.highestClearedP], [2, 2, 9000]);
  assert.deepEqual(rec.nextLevel, { levelNumber: 3, status: 'available' });
  assert.equal(rec.lastChange.reason, 'initial');
  assert.equal(rec.integrity.status, 'ok');
  assert.ok(rec.validComputedAt instanceof Date);
  const exp = await expected(u, d);
  assert.deepEqual([rec.fingerprint, rec.catalogHash, rec.rankingVersion], [exp.fingerprint, exp.catalogHash, 1]);
  assert.equal(String(rec.levels[0].bestAttempt), String(a1._id));
  assert.equal(rec.levels.length, 3);
  assert.equal(rec.catalogSnapshot.levels.length, 3);
  assert.equal((await refresh(u, d)).state, 'current');
  assert.equal((await recordOf(u, d)).revision, 1);
});

test('2. a better passing attempt updates the score and records the previous value', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await addAttempt(u, d, 2, 90);
  await refresh(u, d);
  await addAttempt(u, d, 1, 95);
  const res = await refresh(u, d, { reason: 'attempt-passed' });
  assert.equal(res.state, 'updated');
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.weightedNumerator, rec.revision], [511111, 46000, 2]); // (2·9500 + 3·9000)·100/9
  assert.deepEqual([rec.lastChange.reason, rec.lastChange.previousScoreE4, rec.lastChange.previousStatus], ['attempt-passed', 488889, 'qualified']);
});

test('3. failed attempts never lower the score and cause no write', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await refresh(u, d);
  const before = await recordOf(u, d);
  await addAttempt(u, d, 1, 40);
  await addAttempt(u, d, 2, 55);
  await addAttempt(u, d, 1, 69.99, { counts: [6999, 10000] });
  assert.equal((await refresh(u, d)).state, 'current');
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.revision, rec.scoreE4, String(rec.updatedAt)], [before.revision, before.scoreE4, String(before.updatedAt)]);
});

test('4. clearing the next level raises the score (E2: 82.2222)', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await addAttempt(u, d, 2, 90);
  await refresh(u, d);
  await addAttempt(u, d, 3, 75);
  assert.equal((await refresh(u, d, { reason: 'attempt-passed' })).state, 'updated');
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.highestConsecutiveClearedLevelNumber, rec.trackComplete, rec.nextLevel], [822222, 3, true, null]);
});

test('4b. strict progression: historical pass above an inactive level is stored but does not count', async () => {
  const d = await makeDomain([1, [2, false], 3]);
  const u = oid();
  await addAttempt(u, d, 1, 80);
  await addAttempt(u, d, 2, 90); // passed before level 2 was deactivated
  await addAttempt(u, d, 3, 90);
  await refresh(u, d);
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.weightedDenominator, rec.highestConsecutiveClearedLevelNumber, rec.highestPassedLevelNumber], [320000, 5, 1, 3]);
  const l3 = rec.levels.find((l) => l.levelNumber === 3);
  assert.deepEqual([l3.position, l3.passed, l3.countsTowardScore, l3.blockedBy], [2, true, false, { levelNumber: 2, reason: 'unavailable' }]);
  assert.deepEqual(rec.nextLevel, { levelNumber: 2, status: 'unavailable' });
  assert.deepEqual(rec.catalogSnapshot.levels.map((l) => [l.levelNumber, l.isActive]), [[1, true], [2, false], [3, true]]);
});

// ================= staleness =================
test('5. a catalog change makes the score stale and it is recomputed (E5: 52.8571)', async () => {
  const d = await makeDomain();
  const u = oid();
  for (const [n, p] of [[1, 85], [2, 90], [3, 75]]) await addAttempt(u, d, n, p);
  await refresh(u, d);
  const before = await recordOf(u, d);
  await Level.create({ domain: d.domain._id, levelNumber: 4, name: 'Level 4' });
  assert.equal((await refresh(u, d, { reason: 'attempt-passed' })).state, 'updated');
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.lastChange.reason, rec.lastChange.previousCatalogHash], [528571, 'catalog-changed', before.catalogHash]);
  assert.notEqual(rec.catalogHash, before.catalogHash);
  assert.equal(isRecordUsable(before, rec.catalogHash), false); // the old record no longer matches the live catalog
  assert.equal(isRecordUsable(rec, rec.catalogHash), true);
});

test('6. a ranking version change makes the score stale', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await refresh(u, d);
  const v2 = { ...rankingConfig, rankingVersion: 2 };
  assert.equal((await refresh(u, d, { config: v2 })).state, 'updated');
  let rec = await recordOf(u, d);
  assert.deepEqual([rec.rankingVersion, rec.lastChange.reason, rec.lastChange.previousRankingVersion], [2, 'version-changed', 1]);
  assert.equal(isRecordUsable(rec, rec.catalogHash), false); // current config is version 1
  assert.equal((await refresh(u, d)).state, 'updated');
  rec = await recordOf(u, d);
  assert.deepEqual([rec.rankingVersion, rec.lastChange.reason], [1, 'version-changed']);
});

test('7. a fingerprint mismatch triggers a rewrite; a match does not', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await refresh(u, d);
  const good = (await recordOf(u, d)).fingerprint;
  await Score.updateOne({ user: u, domain: d.domain._id }, { fingerprint: 'f'.repeat(64) });
  assert.equal((await refresh(u, d)).state, 'updated');
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.fingerprint, rec.lastChange.reason], [good, 'recovery']);
  assert.equal((await refresh(u, d)).state, 'current');
});

// ================= non-qualifying =================
test('8. inactive domain: domain-inactive, qualifies false, scoreE4 null (never 0); reactivation restores it', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await addAttempt(u, d, 2, 90);
  await Domain.updateOne({ _id: d.domain._id }, { isActive: false });
  assert.equal((await refresh(u, d)).state, 'created');
  let rec = await recordOf(u, d);
  assert.deepEqual([rec.status, rec.qualifies, rec.scoreE4, rec.weightedNumerator], ['domain-inactive', false, null, 44000]);
  await Domain.updateOne({ _id: d.domain._id }, { isActive: true });
  await refresh(u, d);
  rec = await recordOf(u, d);
  assert.deepEqual([rec.status, rec.qualifies, rec.scoreE4, rec.lastChange.reason], ['qualified', true, 488889, 'catalog-changed']);
});

test('9. zero active levels: no-active-levels, scoreE4 null; only-failed attempts create nothing', async () => {
  const d = await makeDomain([[1, false], [2, false]]);
  const u = oid();
  await addAttempt(u, d, 1, 90);
  await refresh(u, d);
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.status, rec.qualifies, rec.scoreE4, rec.weightedDenominator, rec.activeLevelCount], ['no-active-levels', false, null, 0, 0]);

  const d2 = await makeDomain();
  const u2 = oid();
  await addAttempt(u2, d2, 1, 50);
  const res = await refresh(u2, d2);
  assert.deepEqual([res.state, res.record], ['not-applicable', null]);
  assert.equal(await recordOf(u2, d2), null);
});

// ================= integrity =================
test('I1-I5. invalid failed attempt: flagged, issue changes tracked, then resolved; valid score preserved throughout', async (t) => {
  const logs = captureLogs(t);
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await refresh(u, d);
  const valid = validPart(await recordOf(u, d));

  // I1: a failed attempt whose stored flag contradicts its own pass mark
  const bad = await addAttempt(u, d, 2, 75, { passed: false });
  assert.equal((await refresh(u, d)).state, 'needs-investigation');
  let rec = await recordOf(u, d);
  assert.deepEqual(validPart(rec), valid); // last valid score untouched
  assert.equal(rec.integrity.status, 'needs-investigation');
  assert.deepEqual(rec.integrity.issues, [{ code: 'PASS_FLAG_MISMATCH', attemptId: String(bad._id), levelId: String(d.L[2]._id), detail: 'passed=false percentage=75 passMark=70' }]);
  assert.equal(rec.integrity.issueCount, 1);
  assert.ok(rec.integrity.since && rec.integrity.detectedAt && rec.integrity.inputFingerprint);
  assert.equal(isRecordUsable(rec, rec.catalogHash), false);
  assert.equal(logs.count('domain-score-integrity'), 1);
  const since = rec.integrity.since;

  // I2: nothing changed -> no write, no log
  assert.equal((await refresh(u, d)).state, 'needs-investigation');
  assert.equal((await recordOf(u, d)).revision, rec.revision);
  assert.equal(logs.count('domain-score-integrity'), 1);

  // I3: the invalid attempt's percentage changes (still inconsistent)
  await Attempt.collection.updateOne({ _id: bad._id }, { $set: { percentage: 76, correctCount: 76, score: 76 } });
  await refresh(u, d);
  rec = await recordOf(u, d);
  assert.equal(rec.integrity.issues[0].detail, 'passed=false percentage=76 passMark=70');
  assert.equal(String(rec.integrity.since), String(since)); // first detection kept
  assert.ok(rec.integrity.detectedAt >= since);
  assert.equal(logs.count('domain-score-integrity'), 2);
  assert.deepEqual(validPart(rec), valid);

  // I4: its stored pass threshold changes (76 ≥ 75, still inconsistent)
  await Attempt.collection.updateOne({ _id: bad._id }, { $set: { 'configSnapshot.passPercentage': 75 } });
  await refresh(u, d);
  rec = await recordOf(u, d);
  assert.equal(rec.integrity.issues[0].detail, 'passed=false percentage=76 passMark=75');
  assert.equal(logs.count('domain-score-integrity'), 3);
  assert.deepEqual(validPart(rec), valid);

  // I5: resolved (76 < 80 with passed=false is consistent)
  await Attempt.collection.updateOne({ _id: bad._id }, { $set: { 'configSnapshot.passPercentage': 80 } });
  assert.equal((await refresh(u, d)).state, 'updated');
  rec = await recordOf(u, d);
  assert.deepEqual([rec.integrity.status, rec.integrity.issues, rec.integrity.issueCount, rec.integrity.inputFingerprint, rec.integrity.since], ['ok', [], 0, null, null]);
  assert.ok(rec.integrity.resolvedAt instanceof Date);
  assert.deepEqual([rec.lastChange.reason, rec.scoreE4], ['integrity-resolved', valid.scoreE4]); // a failed attempt can't change the score
  assert.equal(isRecordUsable(rec, rec.catalogHash), true);
  assert.equal(logs.count('domain-score-integrity'), 3);
});

test('I6. resolving a wrongly failed attempt by correcting its flag raises the score', async (t) => {
  captureLogs(t);
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 80);
  await refresh(u, d);
  assert.equal((await recordOf(u, d)).scoreE4, 177778);
  const bad = await addAttempt(u, d, 1, 85, { passed: false });
  assert.equal((await refresh(u, d)).state, 'needs-investigation');
  assert.equal((await recordOf(u, d)).scoreE4, 177778);
  await Attempt.collection.updateOne({ _id: bad._id }, { $set: { passed: true } });
  assert.equal((await refresh(u, d)).state, 'updated');
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.lastChange.reason, rec.lastChange.previousScoreE4, String(rec.levels[0].bestAttempt)], [188889, 'integrity-resolved', 177778, String(bad._id)]);
});

test('I7. integrity-only record (no valid pass) is created, then becomes a normal non-qualifying record', async (t) => {
  captureLogs(t);
  const d = await makeDomain();
  const u = oid();
  const bad = await addAttempt(u, d, 1, 75, { passed: false });
  assert.equal((await refresh(u, d)).state, 'needs-investigation');
  let rec = await recordOf(u, d);
  assert.deepEqual([rec.status, rec.qualifies, rec.scoreE4, rec.validComputedAt, rec.fingerprint, rec.revision], [null, false, null, null, null, 1]);
  assert.equal(rec.integrity.status, 'needs-investigation');
  assert.equal(isRecordUsable(rec, rec.catalogHash), false);

  await Attempt.collection.updateOne({ _id: bad._id }, { $set: { 'configSnapshot.passPercentage': 80 } });
  assert.equal((await refresh(u, d)).state, 'updated');
  rec = await recordOf(u, d);
  assert.deepEqual([rec.status, rec.qualifies, rec.scoreE4, rec.integrity.status, rec.lastChange.reason], ['no-cleared-run', false, null, 'ok', 'integrity-resolved']);
  assert.ok(rec.validComputedAt instanceof Date);
  assert.equal(await Score.countDocuments({ user: u }), 1);
});

test('I8. a change to an invalid attempt that leaves the issue list unchanged causes no write or log', async (t) => {
  const logs = captureLogs(t);
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  const bad = await addAttempt(u, d, 2, 75, { passed: false });
  await refresh(u, d);
  const rev = (await recordOf(u, d)).revision;
  await Attempt.collection.updateOne({ _id: bad._id }, { $set: { attemptNumber: 9999 } });
  assert.equal((await refresh(u, d)).state, 'needs-investigation');
  assert.equal((await recordOf(u, d)).revision, rev);
  assert.equal(logs.count('domain-score-integrity'), 1);
});

test('integrity: invalid passing data, bounded issue storage with the full count', async (t) => {
  captureLogs(t);
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await refresh(u, d);
  const valid = validPart(await recordOf(u, d));
  const broken = await addAttempt(u, d, 2, 90);
  await Attempt.collection.updateOne({ _id: broken._id }, { $set: { percentage: 150 } });
  await refresh(u, d);
  let rec = await recordOf(u, d);
  assert.deepEqual(validPart(rec), valid);
  assert.ok(rec.integrity.issues.some((i) => i.code === 'INVALID_PERCENTAGE'));

  for (let i = 0; i < 60; i++) await addAttempt(u, d, 3, 75, { passed: false });
  await refresh(u, d);
  rec = await recordOf(u, d);
  assert.equal(rec.integrity.issues.length, 50);
  assert.ok(rec.integrity.issueCount >= 61);
  assert.deepEqual(validPart(rec), valid);
});

// ================= concurrency =================
test('12. ten concurrent first computations: one record, one creation, all settle', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await addAttempt(u, d, 2, 90);
  const results = await Promise.all(Array.from({ length: 10 }, () => refresh(u, d)));
  assert.equal(results.filter((r) => r.state === 'created').length, 1);
  assert.ok(results.every((r) => ['created', 'current'].includes(r.state)));
  assert.equal(await Score.countDocuments({ user: u, domain: d.domain._id }), 1);
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.revision], [488889, 1]);

  await addAttempt(u, d, 3, 75);
  const again = await Promise.all(Array.from({ length: 10 }, () => refresh(u, d)));
  assert.ok(again.every((r) => ['updated', 'current'].includes(r.state)));
  assert.equal((await recordOf(u, d)).scoreE4, 822222);
});

test('13. an older computation loses the compare-and-set race and never overwrites the newer result', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 80);
  await refresh(u, d); // revision 1, scoreE4 177778
  await addAttempt(u, d, 1, 85); // A will see this and want to write
  let staleInputs = null;
  const original = Score.updateOne.bind(Score);
  const casFilters = [];
  const spy = (filter, ...rest) => {
    casFilters.push(filter.revision);
    return original(filter, ...rest);
  };
  Score.updateOne = spy;
  let res;
  try {
    res = await refresh(u, d, {
      onInputsLoaded: async ({ pass, inputs }) => {
        if (pass !== 1) return;
        staleInputs = inputs; // A holds older inputs (80, 85) ...
        Score.updateOne = original;
        await addAttempt(u, d, 1, 90);
        await refresh(u, d); // ... while B computes from newer data (90) and writes revision 2
        Score.updateOne = spy;
      },
    });
  } finally {
    Score.updateOne = original;
  }
  assert.equal(staleInputs.attempts.length, 2);
  assert.deepEqual(casFilters, [1]); // A attempted exactly one write, conditioned on the old revision ...
  assert.equal(res.state, 'current'); // ... it failed, A re-read and found B's newer result current
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.revision], [200000, 2]);
});

test('14. a new attempt arriving during computation is picked up by the verification pass', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 80);
  const passes = [];
  const res = await refresh(u, d, {
    onInputsLoaded: async ({ pass }) => {
      passes.push(pass);
      if (pass === 1) await addAttempt(u, d, 2, 90); // lands after pass 1 read its inputs
    },
  });
  assert.equal(res.state, 'updated');
  assert.deepEqual(passes, [1, 2, 3]); // write (stale), verify+rewrite, verify
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.revision, rec.highestConsecutiveClearedLevelNumber], [477778, 2, 2]);
  assert.deepEqual(rec.fingerprint, (await expected(u, d)).fingerprint);
});

test('15. retry exhaustion: contended, logged, computed value returned, record untouched by this call', async (t) => {
  const logs = captureLogs(t);
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 80);
  await refresh(u, d);
  await addAttempt(u, d, 1, 90);
  let calls = 0;
  const res = await refresh(u, d, {
    onInputsLoaded: async () => {
      calls += 1;
      await Score.updateOne({ user: u, domain: d.domain._id }, { $inc: { revision: 1 } }); // someone always writes first
    },
  });
  assert.equal(res.state, 'contended');
  assert.equal(res.result.scoreE4, 200000);
  assert.equal(calls, rankingConfig.maxComputeRetries + 1);
  assert.equal(logs.count('domain-score-contended'), 1);
  assert.equal((await recordOf(u, d)).scoreE4, 177778); // only the competing revision bumps happened
});

// ================= crash and recovery =================
const crashAfterWrite = (before) => async ({ pass }) => {
  if (pass === 2) {
    if (before) await before();
    throw new Error('simulated crash');
  }
};

test('C1. crash after a successful write, before verification: record is complete; next refresh heals the stale score', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 80);
  const oldExpected = await expected(u, d);
  await assert.rejects(refresh(u, d, { onInputsLoaded: crashAfterWrite(() => addAttempt(u, d, 2, 90)) }), /simulated crash/);
  let rec = await recordOf(u, d);
  assert.deepEqual([rec.revision, rec.scoreE4, rec.fingerprint, rec.catalogHash], [1, 177778, oldExpected.fingerprint, oldExpected.catalogHash]);
  const fields = toScoreFields(oldExpected);
  for (const k of ['rankingVersion', 'status', 'qualifies', 'weightedNumerator', 'weightedDenominator', 'activeLevelCount',
    'highestConsecutiveClearedLevelNumber', 'highestPassedLevelNumber', 'highestClearedP', 'trackComplete']) assert.equal(rec[k], fields[k], k);
  assert.ok(rec.validComputedAt instanceof Date);
  assert.equal(rec.levels.length, 3);
  assert.deepEqual([rec.integrity.status, rec.lastChange.reason], ['ok', 'initial']);

  assert.equal((await refresh(u, d)).state, 'updated');
  rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.revision, rec.lastChange.previousScoreE4, rec.lastChange.reason], [477778, 2, 177778, 'recovery']);
  assert.equal(rec.fingerprint, (await expected(u, d)).fingerprint);
});

test('C2. crash before verification with nothing changed: next refresh keeps the valid score (no write)', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await assert.rejects(refresh(u, d, { onInputsLoaded: crashAfterWrite() }), /simulated crash/);
  const before = await recordOf(u, d);
  assert.equal((await refresh(u, d)).state, 'current');
  assert.deepEqual(await recordOf(u, d), before);
});

test('C3. crash, then invalid data: next refresh flags it and preserves the written valid score', async (t) => {
  captureLogs(t);
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await assert.rejects(refresh(u, d, { onInputsLoaded: crashAfterWrite(() => addAttempt(u, d, 2, 75, { passed: false })) }), /simulated crash/);
  const valid = validPart(await recordOf(u, d));
  assert.equal((await refresh(u, d)).state, 'needs-investigation');
  const rec = await recordOf(u, d);
  assert.deepEqual(validPart(rec), valid);
  assert.equal(rec.integrity.status, 'needs-investigation');
});

test('C4/16. a failed write leaves the record unchanged; deleted or stale records are rebuilt', async (t) => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 80);
  await refresh(u, d);
  const before = await recordOf(u, d);
  await addAttempt(u, d, 2, 90);
  const original = Score.updateOne.bind(Score);
  let thrown = false;
  t.mock.method(Score, 'updateOne', (...args) => {
    if (!thrown) {
      thrown = true;
      return Promise.reject(new Error('write failed'));
    }
    return original(...args);
  });
  await assert.rejects(refresh(u, d), /write failed/);
  assert.deepEqual(await recordOf(u, d), before);
  assert.equal((await refresh(u, d)).state, 'updated');
  assert.equal((await recordOf(u, d)).scoreE4, 477778);
  t.mock.restoreAll();

  await Score.deleteOne({ user: u, domain: d.domain._id }); // lost record -> rebuilt from attempts
  assert.equal((await refresh(u, d)).state, 'created');
  assert.equal((await recordOf(u, d)).scoreE4, 477778);
});

// ================= constraints and scale =================
test('17. unique candidate-domain constraint', async () => {
  const d = await makeDomain();
  const u = oid();
  await Score.create({ user: u, domain: d.domain._id });
  await assert.rejects(Score.create({ user: u, domain: d.domain._id }), (err) => err.code === 11000);
  await assert.rejects(Score.create({ user: oid(), domain: d.domain._id, qualifies: true }), /score/); // model rule: qualifying needs a score
});

test('18. large history: correct best per level, questions never loaded, small record', async () => {
  const d = await makeDomain();
  const u = oid();
  const questions = Array.from({ length: 50 }, (_, i) => ({ questionId: oid(), questionText: `question ${i} `.repeat(20), options: ['a', 'b', 'c', 'd'], correctOptionIndex: 0 }));
  const docs = [];
  for (let i = 0; i < 3000; i++) {
    const level = (i % 3) + 1;
    const pct = i === 1234 ? 97 : i % 50 === 0 ? 70 + (i % 20) : 40 + (i % 29);
    seq += 1;
    docs.push({
      _id: oid(), user: u, domain: d.domain._id, level: d.L[level]._id, attemptNumber: seq, status: 'submitted',
      startedAt: new Date(T0), expiresAt: new Date(T0 + 1800000), submittedAt: new Date(T0 + seq), totalQuestions: 100, correctCount: pct, score: pct,
      percentage: pct, passed: pct >= 70, configSnapshot: { passPercentage: 70 }, questions: i < 300 ? questions : [], answers: [],
    });
  }
  await Attempt.collection.insertMany(docs);
  let loaded = null;
  const res = await refresh(u, d, { onInputsLoaded: ({ pass, inputs }) => { if (pass === 1) loaded = inputs; } });
  assert.equal(res.state, 'created');
  assert.equal(loaded.attempts.length, 3000);
  assert.ok(loaded.attempts.every((a) => !('questions' in a) && !('answers' in a)));
  const rec = await recordOf(u, d);
  const bestOf = (level) => Math.max(...docs.filter((x) => String(x.level) === String(d.L[level]._id) && x.passed).map((x) => x.percentage)) * 100;
  assert.deepEqual(rec.levels.map((l) => l.bestP), [bestOf(1), bestOf(2), bestOf(3)]);
  assert.equal(rec.levels[1].bestP, 9700); // attempt 1234 is on level 2
  assert.ok(JSON.stringify(rec).length < 16 * 1024);
});

// ================= batched candidate refresh =================
async function countQueries(fn) {
  let n = 0;
  mongoose.set('debug', () => { n += 1; });
  try {
    const value = await fn();
    return { n, value };
  } finally {
    mongoose.set('debug', false);
  }
}

test('B1. all domains current: exactly 4 shared queries, no writes', async () => {
  const u = oid();
  const ds = [await makeDomain(), await makeDomain(), await makeDomain()];
  for (const d of ds) await addAttempt(u, d, 1, 85);
  await refreshCandidateScores(u);
  const { n, value } = await countQueries(() => refreshCandidateScores(u));
  assert.equal(n, 4);
  assert.deepEqual(value.map((r) => r.state), ['current', 'current', 'current']);
});

test('B2. one changed domain: shared detection + a fresh per-domain loop for that domain only', async () => {
  const u = oid();
  const ds = [await makeDomain(), await makeDomain(), await makeDomain()];
  for (const d of ds) await addAttempt(u, d, 1, 85);
  await refreshCandidateScores(u);
  await addAttempt(u, ds[1], 2, 90);
  const { n, value } = await countQueries(() => refreshCandidateScores(u));
  const byDomain = Object.fromEntries(value.map((r) => [r.domainId, r.state]));
  assert.deepEqual(ds.map((d) => byDomain[String(d.domain._id)]), ['current', 'updated', 'current']);
  assert.equal(n, 4 + 4 + 1 + 4); // batch + (record+3 inputs, CAS write) + verification (record+3 inputs)
  assert.equal((await recordOf(u, ds[1])).scoreE4, 488889);
});

test('B3. a competing write between batch detection and the per-domain write is handled by CAS', async () => {
  const u = oid();
  const d = await makeDomain();
  await addAttempt(u, d, 1, 85);
  await refreshCandidateScores(u);
  await addAttempt(u, d, 2, 90);
  const bases = [];
  const [res] = await refreshCandidateScores(u, {
    onInputsLoaded: async ({ pass, base }) => {
      bases.push(base.revision);
      if (pass === 1) await refreshDomainScore(u, d.domain._id); // competitor writes revision 2 first
    },
  });
  assert.equal(res.state, 'current'); // our CAS on revision 1 failed; the re-read found the competitor's result current
  assert.deepEqual(bases, [1, 2]);
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.scoreE4, rec.revision], [488889, 2]);
});

test('B4. domains come from attempts and existing records; a candidate with nothing gets an empty list', async () => {
  const u = oid();
  const d1 = await makeDomain();
  const d2 = await makeDomain();
  await addAttempt(u, d1, 1, 85);
  await addAttempt(u, d2, 1, 85);
  await refreshCandidateScores(u);
  await Attempt.collection.deleteMany({ user: u, domain: d2.domain._id }); // test-only: record remains, attempts gone
  const res = await refreshCandidateScores(u);
  const r2 = res.find((r) => r.domainId === String(d2.domain._id));
  assert.equal(r2.state, 'updated');
  const rec = await recordOf(u, d2);
  assert.deepEqual([rec.status, rec.scoreE4, rec.qualifies], ['no-cleared-run', null, false]);
  assert.deepEqual(await refreshCandidateScores(oid()), []);
});

// ================= pure helpers and guards =================
test('helpers: toScoreFields, changeReason, isRecordUsable; guards', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  const inactive = computeDomainScore({ ...(await loadDomainInputs(u, [d.domain._id])).get(String(d.domain._id)), domain: { _id: d.domain._id, isActive: false } });
  assert.equal(inactive.scoreE4, 0); // Stage 8A's internal value ...
  assert.equal(toScoreFields(inactive).scoreE4, null); // ... is never persisted as a score

  const r = { rankingVersion: 1, catalogHash: 'a'.repeat(64) };
  assert.equal(changeReason(null, r), 'initial');
  assert.equal(changeReason({ validComputedAt: null }, r), 'initial');
  assert.equal(changeReason({ integrity: { status: 'needs-investigation' } }, r), 'integrity-resolved');
  assert.equal(changeReason({ validComputedAt: new Date(), rankingVersion: 0, catalogHash: r.catalogHash }, r), 'version-changed');
  assert.equal(changeReason({ validComputedAt: new Date(), rankingVersion: 1, catalogHash: 'b'.repeat(64) }, r), 'catalog-changed');
  assert.equal(changeReason({ validComputedAt: new Date(), rankingVersion: 1, catalogHash: r.catalogHash }, r, 'attempt-passed'), 'attempt-passed');

  const ok = { validComputedAt: new Date(), rankingVersion: 1, catalogHash: r.catalogHash, integrity: { status: 'ok' } };
  assert.equal(isRecordUsable(ok, r.catalogHash), true);
  assert.equal(isRecordUsable(null, r.catalogHash), false);
  assert.equal(isRecordUsable({ ...ok, validComputedAt: null }, r.catalogHash), false);
  assert.equal(isRecordUsable({ ...ok, integrity: { status: 'needs-investigation' } }, r.catalogHash), false);
  assert.equal(isRecordUsable({ ...ok, rankingVersion: 2 }, r.catalogHash), false);
  assert.equal(isRecordUsable(ok, 'c'.repeat(64)), false);

  await assert.rejects(refreshDomainScore('nope', d.domain._id), /Invalid user id/);
  await assert.rejects(refreshDomainScore(u, 'nope'), /Invalid domain id/);
  await assert.rejects(refreshDomainScore(u, d.domain._id, { reason: 'whatever' }), /Unknown refresh reason/);
});

test('config overrides (and the test hook) are refused outside test mode; production uses the frozen config', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  const v2 = { ...rankingConfig, rankingVersion: 2 };
  const previous = process.env.NODE_ENV;
  try {
    for (const env of ['production', 'development', undefined]) {
      if (env === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = env;
      await assert.rejects(refreshDomainScore(u, d.domain._id, { config: v2 }), /config is a test-only option/, String(env));
      await assert.rejects(refreshCandidateScores(u, { config: v2 }), /config is a test-only option/, String(env));
      await assert.rejects(refreshDomainScore(u, d.domain._id, { onInputsLoaded: () => {} }), /test-only/, String(env));
      assert.equal(await recordOf(u, d), null); // refused before anything was read or written
    }
    process.env.NODE_ENV = 'production';
    assert.equal((await refreshDomainScore(u, d.domain._id)).state, 'created'); // normal production call
    const rec = await recordOf(u, d);
    assert.deepEqual([rec.rankingVersion, rec.scoreE4], [rankingConfig.rankingVersion, 188889]); // 2·8500·100/9 = 188888.9 -> 188889
    assert.equal(isRecordUsable(rec, rec.catalogHash), true);
  } finally {
    process.env.NODE_ENV = previous;
  }
  assert.ok(Object.isFrozen(rankingConfig));
});
