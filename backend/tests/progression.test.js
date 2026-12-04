process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

// Stage 8P: strict sequential progression. Unit tests for the shared pure rule, then the assessment-start and
// progress APIs that must apply exactly the same rule.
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
const { evaluateProgression, startBlocker } = require('../src/services/progression');
const { recordPassedLevels } = require('../src/services/progress.service');
const { setConfigOverrideForTests } = require('../src/services/assessment.service');

// ================= pure rule =================
const lv = (n, isActive = true) => ({ _id: `L${n}`, levelNumber: n, isActive });
const evalP = (levels, cleared) => evaluateProgression(levels, new Set(cleared));
const statuses = (p) => Object.fromEntries(p.levels.map((l) => [l.levelNumber, l.status]));
const canStart = (p, level) => startBlocker(p, level) === null;

test('rule: consecutive cleared levels; next active level is available', () => {
  const p = evalP([lv(3), lv(1), lv(2)], ['L1', 'L2']); // input order does not matter
  assert.equal(p.highestConsecutiveClearedLevelNumber, 2);
  assert.equal(p.highestPassedLevelNumber, 2);
  assert.deepEqual(p.nextLevel, { levelNumber: 3, levelId: 'L3', status: 'available' });
  assert.equal(p.trackComplete, false);
  assert.deepEqual(statuses(p), { 1: 'completed', 2: 'completed', 3: 'available' });
});

test('rule: active but uncleared level 2 is the next level; level 3 locked', () => {
  const p = evalP([lv(1), lv(2), lv(3)], ['L1']);
  assert.deepEqual(p.nextLevel, { levelNumber: 2, levelId: 'L2', status: 'available' });
  assert.deepEqual(statuses(p), { 1: 'completed', 2: 'available', 3: 'locked' });
  assert.equal(startBlocker(p, lv(3)).status, 'available');
  assert.equal(startBlocker(p, lv(3)).levelNumber, 2);
});

test('rule: missing level 2 with active level 3 -> coming-soon; level 3 locked', () => {
  const p = evalP([lv(1), lv(3)], ['L1']);
  assert.equal(p.highestConsecutiveClearedLevelNumber, 1);
  assert.deepEqual(p.nextLevel, { levelNumber: 2, levelId: null, status: 'coming-soon' });
  assert.deepEqual(statuses(p), { 1: 'completed', 3: 'locked' });
  assert.deepEqual(startBlocker(p, lv(3)), { levelNumber: 2, status: 'coming-soon' });
  assert.ok(canStart(p, lv(1))); // retake inside the chain
});

test('rule: inactive level 2 with active level 3 -> unavailable; level 3 locked', () => {
  const p = evalP([lv(1), lv(2, false), lv(3)], ['L1']);
  assert.deepEqual(p.nextLevel, { levelNumber: 2, levelId: null, status: 'unavailable' });
  assert.deepEqual(statuses(p), { 1: 'completed', 2: 'unavailable', 3: 'locked' });
  assert.deepEqual(startBlocker(p, lv(3)), { levelNumber: 2, status: 'unavailable' });
  assert.deepEqual(startBlocker(p, lv(2, false)), { levelNumber: 2, status: 'unavailable' });
});

test('rule: historical passes above a break are reported but never grant access', () => {
  const p = evalP([lv(1), lv(2, false), lv(3), lv(4)], ['L1', 'L2', 'L3']);
  assert.equal(p.highestConsecutiveClearedLevelNumber, 1); // inactive level 2 stops the chain even though it was passed
  assert.equal(p.highestPassedLevelNumber, 3);
  assert.deepEqual(p.levels.find((l) => l.levelNumber === 3), { levelId: 'L3', levelNumber: 3, isActive: true, passed: true, status: 'locked' });
  assert.ok(!canStart(p, lv(3)));
  assert.ok(!canStart(p, lv(4)));

  const onlyHigh = evalP([lv(1), lv(2), lv(3)], ['L3']); // level 3 passed without 1 and 2
  assert.equal(onlyHigh.highestConsecutiveClearedLevelNumber, 0);
  assert.equal(onlyHigh.highestPassedLevelNumber, 3);
  assert.deepEqual(startBlocker(onlyHigh, lv(3)), { levelNumber: 1, status: 'available' });
});

test('rule: level 1 missing -> coming-soon; everything locked', () => {
  const p = evalP([lv(2), lv(3)], ['L2']);
  assert.equal(p.highestConsecutiveClearedLevelNumber, 0);
  assert.deepEqual(p.nextLevel, { levelNumber: 1, levelId: null, status: 'coming-soon' });
  assert.deepEqual(statuses(p), { 2: 'locked', 3: 'locked' });
  assert.deepEqual(startBlocker(p, lv(2)), { levelNumber: 1, status: 'coming-soon' });
});

test('rule: track complete when no active level exists above the break', () => {
  const all = evalP([lv(1), lv(2)], ['L1', 'L2']);
  assert.deepEqual([all.nextLevel, all.trackComplete, all.highestConsecutiveClearedLevelNumber], [null, true, 2]);

  const inactiveTail = evalP([lv(1), lv(2, false)], ['L1']); // break at inactive 2, nothing active above it
  assert.deepEqual([inactiveTail.nextLevel, inactiveTail.trackComplete], [null, true]);

  const gapTail = evalP([lv(1), lv(3, false)], ['L1']); // missing 2, only an inactive level above
  assert.deepEqual([gapTail.nextLevel, gapTail.trackComplete], [null, true]);
});

test('rule: retakes allowed for every level in the chain and the next level only', () => {
  const p = evalP([lv(1), lv(2), lv(3), lv(4)], ['L1', 'L2']);
  assert.deepEqual([1, 2, 3, 4].map((n) => canStart(p, lv(n))), [true, true, true, false]);
});

test('rule: levels without a boolean isActive are rejected (prevents accidental skipping)', () => {
  assert.throws(() => evaluateProgression([{ _id: 'L1', levelNumber: 1 }], new Set()), /isActive/);
});

// ================= API =================
const QCOUNT = 4;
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
const start = (c, domain, level) => send('POST', '/api/assessments/start', { domainId: String(domain._id), levelId: String(level._id) }, c.cookie);
const progressOf = async (c, domain) => (await (await send('GET', `/api/progress/${domain._id}`, undefined, c.cookie)).json()).data.progress;
const levelsOf = (p) => Object.fromEntries(p.levels.map((l) => [l.levelNumber, l.status]));

async function candidate(...domains) {
  const email = `p${++seq}@example.com`;
  const cookie = cookieOf(await send('POST', '/api/auth/register', { name: 'Cand', email, password: 'Password123' }));
  const u = await User.findOne({ email });
  for (const d of domains) await Enrollment.create({ user: u._id, domain: d._id });
  return { cookie, id: u._id };
}

// Creates a domain with the given levels ({ n, active }), each with enough questions to start.
async function domainWith(name, specs) {
  const domain = await Domain.create({ name });
  const levels = {};
  for (const { n, active = true } of specs) {
    levels[n] = await Level.create({ domain: domain._id, levelNumber: n, name: `${name} L${n}`, isActive: active });
    for (let i = 0; i < 6; i++) {
      await Question.create({
        domain: domain._id, level: levels[n]._id, questionText: `${name} L${n} question ${i}`,
        options: [`${i}a`, `${i}b`, `${i}c`, `${i}d`], correctAnswer: i % 4,
      });
    }
  }
  return { domain, levels };
}

const expectBlocked = async (c, domain, level, message) => {
  const res = await start(c, domain, level);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).message, message);
};

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.init(), Domain.init(), Level.init(), Question.init(), Enrollment.init(), Progress.init(), Attempt.init(), Certificate.init()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
});

beforeEach(() => setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT }));

after(async () => {
  setConfigOverrideForTests(null);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

test('api: missing level 2 with active level 3 -> coming-soon, level 3 cannot be started', async () => {
  const { domain, levels } = await domainWith('Gap Domain', [{ n: 1 }, { n: 3 }]);
  const c = await candidate(domain);
  await Progress.create({ user: c.id, domain: domain._id, completedLevels: [levels[1]._id] });

  await expectBlocked(c, domain, levels[3], 'Level 2 is coming soon. Higher levels unlock after you pass it.');
  const p = await progressOf(c, domain);
  assert.deepEqual(levelsOf(p), { 1: 'completed', 3: 'locked' });
  assert.deepEqual(p.nextLevel, { levelNumber: 2, status: 'coming-soon', levelId: null, levelName: null });
  assert.deepEqual([p.highestClearedLevel, p.highestConsecutiveClearedLevelNumber, p.trackComplete], [1, 1, false]);
  assert.equal((await start(c, domain, levels[1])).status, 201); // retake of level 1 still allowed

  // Once level 2 is introduced it becomes the next level; level 3 still waits for it.
  const l2 = await Level.create({ domain: domain._id, levelNumber: 2, name: 'Gap Domain L2' });
  await Question.insertMany([0, 1, 2, 3].map((i) => ({ domain: domain._id, level: l2._id, questionText: `Gap L2 q${i}`, options: ['w', 'x', 'y', 'z'], correctAnswer: 0 })));
  const after2 = await progressOf(c, domain);
  assert.deepEqual(levelsOf(after2), { 1: 'completed', 2: 'available', 3: 'locked' });
  assert.equal((await start(c, domain, l2)).status, 201);
  await expectBlocked(c, domain, levels[3], 'You must pass Level 2 before starting this level.');
});

test('api: inactive level 2 with active level 3 -> unavailable; inactive level itself is not found', async () => {
  const { domain, levels } = await domainWith('Inactive Domain', [{ n: 1 }, { n: 2, active: false }, { n: 3 }]);
  const c = await candidate(domain);
  await Progress.create({ user: c.id, domain: domain._id, completedLevels: [levels[1]._id] });

  await expectBlocked(c, domain, levels[3], 'Level 2 is currently unavailable. Higher levels unlock after it returns and you pass it.');
  assert.equal((await start(c, domain, levels[2])).status, 404); // existing behaviour for inactive targets
  const p = await progressOf(c, domain);
  assert.deepEqual(p.nextLevel, { levelNumber: 2, status: 'unavailable', levelId: null, levelName: null });
  assert.deepEqual(levelsOf(p), { 1: 'completed', 3: 'locked' });

  await Level.updateOne({ _id: levels[2]._id }, { isActive: true }); // reactivated: level 2 becomes the next level
  assert.equal((await start(c, domain, levels[2])).status, 201);
  await expectBlocked(c, domain, levels[3], 'You must pass Level 2 before starting this level.');
});

test('api: active uncleared level 2 blocks level 3; consecutive clears unlock in order', async () => {
  const { domain, levels } = await domainWith('Linear Domain', [{ n: 1 }, { n: 2 }, { n: 3 }]);
  const c = await candidate(domain);
  await expectBlocked(c, domain, levels[2], 'You must pass Level 1 before starting this level.');
  await recordPassedLevels(c.id, domain._id, [levels[1]._id]);
  await expectBlocked(c, domain, levels[3], 'You must pass Level 2 before starting this level.');
  await recordPassedLevels(c.id, domain._id, [levels[2]._id]);

  const p = await progressOf(c, domain);
  assert.deepEqual(levelsOf(p), { 1: 'completed', 2: 'completed', 3: 'available' });
  assert.equal(p.highestConsecutiveClearedLevelNumber, 2);
  for (const n of [1, 2, 3]) assert.equal((await start(c, domain, levels[n])).status, 201, `level ${n}`); // retakes + next
  assert.equal((await Progress.findOne({ user: c.id, domain: domain._id })).highestClearedLevel, 2);
});

test('api: historical pass above a break stays visible as completed but is locked', async () => {
  const { domain, levels } = await domainWith('History Domain', [{ n: 1 }, { n: 3 }, { n: 4 }]);
  const c = await candidate(domain);
  await recordPassedLevels(c.id, domain._id, [levels[1]._id, levels[3]._id]);

  const p = await progressOf(c, domain);
  const l3 = p.levels.find((l) => l.levelNumber === 3);
  assert.deepEqual([l3.completed, l3.available, l3.status], [true, false, 'locked']);
  assert.ok(p.completedLevels.includes(String(levels[3]._id)));
  assert.deepEqual([p.highestConsecutiveClearedLevelNumber, p.highestPassedLevelNumber], [1, 3]);
  await expectBlocked(c, domain, levels[3], 'Level 2 is coming soon. Higher levels unlock after you pass it.'); // no retake either
  await expectBlocked(c, domain, levels[4], 'Level 2 is coming soon. Higher levels unlock after you pass it.');
  assert.equal((await Progress.findOne({ user: c.id, domain: domain._id })).highestClearedLevel, 1); // stored value is strict too
});

test('api: highestPassedLevelNumber never grants access', async () => {
  const { domain, levels } = await domainWith('Passed Domain', [{ n: 1 }, { n: 2 }, { n: 3 }]);
  const c = await candidate(domain);
  await Progress.create({ user: c.id, domain: domain._id, highestClearedLevel: 3, completedLevels: [levels[3]._id] });
  const p = await progressOf(c, domain);
  assert.deepEqual([p.highestPassedLevelNumber, p.highestConsecutiveClearedLevelNumber, p.highestClearedLevel], [3, 0, 0]);
  await expectBlocked(c, domain, levels[3], 'You must pass Level 1 before starting this level.');
  await expectBlocked(c, domain, levels[2], 'You must pass Level 1 before starting this level.');
});

test('api: level 1 missing -> everything locked, level 1 coming-soon', async () => {
  const { domain, levels } = await domainWith('No One Domain', [{ n: 2 }, { n: 3 }]);
  const c = await candidate(domain);
  await expectBlocked(c, domain, levels[2], 'Level 1 is coming soon. Higher levels unlock after you pass it.');
  const p = await progressOf(c, domain);
  assert.deepEqual(levelsOf(p), { 2: 'locked', 3: 'locked' });
  assert.deepEqual(p.nextLevel, { levelNumber: 1, status: 'coming-soon', levelId: null, levelName: null });
});

test('api: track complete when nothing active remains above the break; inactive domain has no next step', async () => {
  const { domain, levels } = await domainWith('Done Domain', [{ n: 1 }, { n: 2 }, { n: 3, active: false }]);
  const c = await candidate(domain);
  await recordPassedLevels(c.id, domain._id, [levels[1]._id, levels[2]._id]);
  let p = await progressOf(c, domain);
  assert.deepEqual([p.nextLevel, p.trackComplete, p.highestConsecutiveClearedLevelNumber], [null, true, 2]);
  assert.deepEqual(levelsOf(p), { 1: 'completed', 2: 'completed' });

  await Domain.updateOne({ _id: domain._id }, { isActive: false });
  p = await progressOf(c, domain);
  assert.deepEqual([p.active, p.levels, p.nextLevel, p.trackComplete, p.highestClearedLevel], [false, [], null, false, 0]);
  assert.equal(p.highestPassedLevelNumber, 2); // history still reported
});

test('api: attempt in progress above a newly introduced break can be submitted but does not count', async () => {
  const { domain, levels } = await domainWith('Break Domain', [{ n: 1 }, { n: 2 }, { n: 3 }]);
  const c = await candidate(domain);
  await recordPassedLevels(c.id, domain._id, [levels[1]._id, levels[2]._id]);
  const started = await start(c, domain, levels[3]);
  assert.equal(started.status, 201);
  const attemptId = (await started.json()).data.assessment.attemptId;

  await Level.updateOne({ _id: levels[2]._id }, { isActive: false }); // break introduced while the attempt runs

  const key = await Attempt.findById(attemptId).select('+questions.correctOptionIndex');
  const answers = key.questions.map((q) => ({ questionId: String(q.questionId), selectedOptionIndex: q.correctOptionIndex }));
  assert.equal((await send('PUT', `/api/assessments/${attemptId}/answers`, { answers }, c.cookie)).status, 200);
  const submitted = await send('POST', `/api/assessments/${attemptId}/submit`, undefined, c.cookie);
  assert.equal(submitted.status, 200);
  assert.equal((await submitted.json()).data.result.passed, true); // existing finalization rules unchanged

  const p = await progressOf(c, domain);
  assert.deepEqual([p.highestConsecutiveClearedLevelNumber, p.highestPassedLevelNumber], [1, 3]);
  assert.deepEqual(levelsOf(p), { 1: 'completed', 3: 'locked' });
  assert.equal(await Attempt.countDocuments({ user: c.id }), 1); // attempt preserved
  await expectBlocked(c, domain, levels[3], 'Level 2 is currently unavailable. Higher levels unlock after it returns and you pass it.');
});
