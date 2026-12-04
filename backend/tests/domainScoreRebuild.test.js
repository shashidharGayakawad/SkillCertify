process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

// Stage 8C: rebuild / recovery of domain scores (service + command-line script) and the passing_attempts_by_domain index.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFile } = require('node:child_process');
const mongoose = require('mongoose');
const Domain = require('../src/models/Domain');
const Level = require('../src/models/Level');
const Attempt = require('../src/models/AssessmentAttempt');
const Score = require('../src/models/CandidateDomainScore');
const domainScores = require('../src/services/domainScore.service');
const { rebuildDomainScores, parseArgs, discoveryPipeline } = require('../src/services/domainScoreRebuild.service');

// ---------------- fixtures (raw inserts: simulate attempts finalized without a refresh, or corrupted data) ----------------
const oid = () => new mongoose.Types.ObjectId();
let seq = 0;

async function makeDomain(levels = [1, 2, 3]) {
  const domain = await Domain.create({ name: `Rebuild Domain ${++seq}` });
  const L = {};
  for (const n of levels) L[n] = await Level.create({ domain: domain._id, levelNumber: n, name: `R${n}` });
  return { domain, L };
}

async function addAttempt(user, d, levelNumber, pct, opts = {}) {
  seq += 1;
  const passMark = opts.passMark ?? 70;
  const doc = {
    _id: oid(), user, domain: d.domain._id, level: d.L[levelNumber]._id, attemptNumber: seq, status: opts.status ?? 'submitted',
    startedAt: new Date(Date.UTC(2026, 0, 1) + seq * 1000 - 500), expiresAt: new Date(Date.UTC(2026, 0, 1) + seq * 1000 + 1800000),
    submittedAt: new Date(Date.UTC(2026, 0, 1) + seq * 1000), totalQuestions: 100, correctCount: pct, score: pct, percentage: pct,
    passed: opts.passed ?? pct >= passMark, configSnapshot: { passPercentage: passMark, questionCount: 100, durationMinutes: 30, negativeMarking: false, randomizeQuestions: true, randomizeOptions: true },
    questions: [], answers: [],
  };
  await Attempt.collection.insertOne(doc);
  return doc;
}

const recordOf = (user, d) => Score.findOne({ user, domain: d.domain._id }).lean();
const allRecords = () => Score.find().sort({ user: 1, domain: 1 }).lean();
const quiet = (t) => t.mock.method(console, 'error', () => {}); // integrity logs are expected in some tests

// Counts write operations on any collection while fn runs.
async function countWrites(fn) {
  const WRITES = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'bulkWrite'];
  let writes = 0;
  mongoose.set('debug', (collection, method) => {
    if (WRITES.includes(method)) writes += 1;
  });
  try {
    await fn();
    return { writes };
  } finally {
    mongoose.set('debug', false);
  }
}

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([Domain.init(), Level.init(), Attempt.init(), Score.init()]);
});

beforeEach(async () => {
  await Attempt.collection.deleteMany({});
  await Score.collection.deleteMany({});
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

// ================= full mode =================
test('17/19. full rebuild creates records for candidates with attempts but no score record (missed refreshes)', async () => {
  const d = await makeDomain();
  const users = [oid(), oid(), oid()];
  for (const u of users) await addAttempt(u, d, 1, 85);
  await addAttempt(users[0], d, 2, 90);
  const s = await rebuildDomainScores({});
  assert.deepEqual([s.mode, s.pairs, s.created, s.failed, s.exitCode], ['full', 3, 3, 0, 0]);
  assert.equal((await recordOf(users[0], d)).scoreE4, 488889);
  assert.equal((await recordOf(users[1], d)).scoreE4, 188889);
  assert.equal((await recordOf(users[0], d)).lastChange.reason, 'initial');
});

test('13/19. a repeated rebuild is idempotent: all current, no writes, no duplicates', async () => {
  const d = await makeDomain();
  for (const u of [oid(), oid()]) await addAttempt(u, d, 1, 85);
  await rebuildDomainScores({});
  const before = await allRecords();
  let summary;
  const { writes } = await countWrites(async () => {
    summary = await rebuildDomainScores({});
  });
  assert.deepEqual([summary.pairs, summary.current, summary.created, summary.updated, writes], [2, 2, 0, 0, 0]);
  assert.deepEqual(await allRecords(), before);
});

test('12. failed-only integrity corruption is found by the full rebuild (integrity-only record, exit code 2)', async (t) => {
  quiet(t);
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 80, { passed: false }); // 80 ≥ 70 stored as failed
  await addAttempt(oid(), d, 1, 40); // ordinary failed-only candidate: nothing to store
  const s = await rebuildDomainScores({});
  assert.deepEqual([s.pairs, s.needsInvestigation, s.notApplicable, s.exitCode], [2, 1, 1, 2]);
  assert.deepEqual(s.integrity, [{ userId: String(u), domainId: String(d.domain._id), codes: ['PASS_FLAG_MISMATCH'] }]);
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.integrity.status, rec.scoreE4, rec.validComputedAt], ['needs-investigation', null, null]);
  assert.equal(await Score.countDocuments(), 1);
});

test('integrity during rebuild preserves the previous valid score', async (t) => {
  quiet(t);
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await rebuildDomainScores({});
  const before = await recordOf(u, d);
  await addAttempt(u, d, 2, 75, { passed: false });
  const s = await rebuildDomainScores({});
  assert.equal(s.exitCode, 2);
  const rec = await recordOf(u, d);
  assert.equal(rec.integrity.status, 'needs-investigation');
  for (const k of ['scoreE4', 'fingerprint', 'catalogHash', 'validComputedAt', 'levels', 'lastChange']) assert.deepEqual(rec[k], before[k], k);
});

test('14. one failing pair does not stop the rebuild (recorded, exit code 1)', async (t) => {
  const d = await makeDomain();
  const users = [oid(), oid(), oid()];
  for (const u of users) await addAttempt(u, d, 1, 85);
  const original = domainScores.refreshDomainScore;
  t.mock.method(domainScores, 'refreshDomainScore', (userId, domainId, options) =>
    String(userId) === String(users[1]) ? Promise.reject(new Error('boom')) : original(userId, domainId, options));
  const s = await rebuildDomainScores({});
  assert.deepEqual([s.pairs, s.created, s.failed, s.exitCode], [3, 2, 1, 1]);
  assert.deepEqual(s.failures, [{ userId: String(users[1]), domainId: String(d.domain._id), error: 'Error: boom' }]);
  assert.equal(await recordOf(users[1], d), null);
  assert.ok(await recordOf(users[2], d)); // processed after the failure
});

test('15. dry run reports what would change and writes nothing', async (t) => {
  quiet(t);
  const a = await makeDomain();
  const b = await makeDomain();
  const missing = oid();
  const stale = oid();
  const corrupt = oid();
  const current = oid();
  await addAttempt(stale, b, 1, 85);
  await addAttempt(current, a, 1, 85);
  await rebuildDomainScores({});
  await addAttempt(missing, a, 1, 90); // would-create
  await Level.create({ domain: b.domain._id, levelNumber: 4, name: 'R4' }); // stale's record becomes stale: would-update
  await addAttempt(corrupt, a, 1, 80, { passed: false }); // would-flag
  const before = await allRecords();
  let s;
  const { writes } = await countWrites(async () => {
    s = await rebuildDomainScores({ dryRun: true });
  });
  assert.deepEqual([s.dryRun, s.pairs, s.wouldCreate, s.wouldUpdate, s.wouldFlag, s.current, s.created, s.updated], [true, 4, 1, 1, 1, 1, 0, 0]);
  assert.equal(s.exitCode, 2);
  assert.equal(writes, 0);
  assert.deepEqual(await allRecords(), before);
});

test('16. existing records whose attempts are gone are still included', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);
  await rebuildDomainScores({});
  await Attempt.collection.deleteMany({ user: u }); // test-only: the record outlives its attempts
  const s = await rebuildDomainScores({});
  assert.deepEqual([s.pairs, s.updated], [1, 1]);
  const rec = await recordOf(u, d);
  assert.deepEqual([rec.status, rec.qualifies, rec.scoreE4], ['no-cleared-run', false, null]);
});

// ================= stale-only and domain modes =================
test('stale-only: refreshes only out-of-date or flagged records and cannot discover missing ones', async (t) => {
  quiet(t);
  const a = await makeDomain();
  const b = await makeDomain();
  const ua = oid();
  const ub = oid();
  const uv = oid();
  await addAttempt(ua, a, 1, 85);
  await addAttempt(ub, b, 1, 85);
  await addAttempt(uv, a, 1, 90);
  await rebuildDomainScores({});
  const missed = oid();
  await addAttempt(missed, a, 1, 95); // no record: only full mode would find it
  await Level.create({ domain: b.domain._id, levelNumber: 4, name: 'R4' }); // ub's record: catalog changed
  await Score.updateOne({ user: uv, domain: a.domain._id }, { rankingVersion: 0 }); // uv's record: old version

  const s = await rebuildDomainScores({ staleOnly: true });
  assert.deepEqual([s.mode, s.pairs, s.updated, s.created], ['stale-only', 2, 2, 0]);
  assert.equal((await recordOf(ub, b)).lastChange.reason, 'catalog-changed');
  assert.equal((await recordOf(uv, a)).lastChange.reason, 'version-changed');
  assert.equal(await recordOf(missed, a), null);
  assert.equal((await rebuildDomainScores({ staleOnly: true })).pairs, 0); // nothing stale any more

  await Attempt.collection.updateOne({ user: ua }, { $set: { passed: false } }); // corrupt ua (85 stored as failed)
  await rebuildDomainScores({}); // full: flags it
  const again = await rebuildDomainScores({ staleOnly: true }); // flagged records are re-checked
  assert.deepEqual([again.pairs, again.needsInvestigation], [1, 1]);
});

test('--domain: only that domain, passing attempts plus its records', async (t) => {
  quiet(t);
  const a = await makeDomain();
  const b = await makeDomain();
  await addAttempt(oid(), a, 1, 85);
  await addAttempt(oid(), a, 1, 90);
  await addAttempt(oid(), a, 1, 80, { passed: false }); // failed-only (corrupt): left to full mode
  await addAttempt(oid(), b, 1, 85);
  const s = await rebuildDomainScores({ domainId: String(a.domain._id) });
  assert.deepEqual([s.domainId, s.pairs, s.created], [String(a.domain._id), 2, 2]);
  assert.equal(await Score.countDocuments({ domain: b.domain._id }), 0);
});

test('6. index: the domain discovery query uses passing_attempts_by_domain (explain)', async () => {
  const d = await makeDomain();
  for (let i = 0; i < 5; i++) await addAttempt(oid(), d, 1, 85);
  const indexes = await Attempt.collection.indexes();
  const idx = indexes.find((i) => i.name === 'passing_attempts_by_domain');
  assert.deepEqual([idx.key, idx.partialFilterExpression], [{ domain: 1, user: 1 }, { passed: true }]);
  assert.ok(indexes.every((i) => i.expireAfterSeconds === undefined));

  const match = discoveryPipeline(d.domain._id)[0].$match;
  assert.equal(match.passed, true); // the predicate that makes the partial index usable
  const plans = [];
  const collect = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.winningPlan) plans.push(JSON.stringify(node.winningPlan));
    Object.values(node).forEach(collect);
  };
  collect(await Attempt.find(match).explain('queryPlanner'));
  assert.ok(plans.length && plans[0].includes('"indexName":"passing_attempts_by_domain"'), plans[0]);
  assert.ok(!plans[0].includes('COLLSCAN'));
  plans.length = 0;
  collect(await Attempt.aggregate(discoveryPipeline(d.domain._id)).explain('queryPlanner'));
  assert.ok(plans.some((p) => p.includes('"indexName":"passing_attempts_by_domain"')), 'aggregation uses the index');
});

test('batching: progress reported every batch-size pairs (and at the end)', async () => {
  const d = await makeDomain();
  for (let i = 0; i < 5; i++) await addAttempt(oid(), d, 1, 85);
  const lines = [];
  const s = await rebuildDomainScores({ batchSize: 2, log: (l) => lines.push(l) });
  assert.equal(s.pairs, 5);
  assert.deepEqual(lines, ['progress: 2 pairs processed', 'progress: 4 pairs processed', 'progress: 5 pairs processed']);
});

// ================= arguments and command line =================
test('18. argument parsing and validation', async () => {
  const id = String(oid());
  assert.deepEqual(parseArgs([]), { staleOnly: false, dryRun: false, domainId: null, batchSize: 100 });
  assert.deepEqual(parseArgs(['--stale-only', '--dry-run', '--domain', id, '--batch-size', '25']), { staleOnly: true, dryRun: true, domainId: id, batchSize: 25 });
  for (const bad of [['--domain'], ['--domain', 'nope'], ['--batch-size', '0'], ['--batch-size', 'abc'], ['--batch-size', '10001'], ['--force'], ['--dry-run', '--dry-run']]) {
    assert.throws(() => parseArgs(bad), Error, bad.join(' '));
  }
  await assert.rejects(rebuildDomainScores({ domainId: 'nope' }), /Invalid domain id/);
  await assert.rejects(rebuildDomainScores({ batchSize: 0 }), /Invalid batch size/);
});

const BACKEND = path.join(__dirname, '..');
function runCli(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['scripts/rebuildDomainScores.js', ...args], {
      cwd: BACKEND,
      timeout: 60000, // a process that never disconnects would hang here and fail the test
      env: { ...process.env, NODE_ENV: 'test', MONGO_URI: process.env.MONGO_URI, JWT_SECRET: process.env.JWT_SECRET },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, killed: Boolean(err?.killed), stdout, stderr }));
  });
}
const summaryOf = (stdout) => JSON.parse(stdout.trim().split('\n').pop());

test('18/20. command line: dry run and normal run, exit codes, connection closed', async () => {
  const d = await makeDomain();
  const u = oid();
  await addAttempt(u, d, 1, 85);

  let run = await runCli(['--dry-run']);
  assert.deepEqual([run.code, run.killed], [0, false]); // exited on its own: connection was closed
  assert.deepEqual([summaryOf(run.stdout).dryRun, summaryOf(run.stdout).wouldCreate], [true, 1]);
  assert.equal(await Score.countDocuments(), 0);

  run = await runCli([]);
  assert.equal(run.code, 0);
  assert.equal(summaryOf(run.stdout).created, 1);
  assert.equal((await recordOf(u, d)).scoreE4, 188889);

  run = await runCli(['--domain', String(d.domain._id), '--stale-only']);
  assert.deepEqual([run.code, summaryOf(run.stdout).pairs], [0, 0]);

  run = await runCli(['--batch-size', 'x']);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Invalid arguments: --batch-size/);

  await addAttempt(oid(), d, 1, 80, { passed: false }); // integrity problem
  run = await runCli([]);
  assert.equal(run.code, 2);
  assert.equal(summaryOf(run.stdout).needsInvestigation, 1);
});
