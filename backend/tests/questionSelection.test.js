// Stage 8H: pure question-selection rules (no database).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assessmentConfig } = require('../src/config/assessment');
const { quotasFor, bankRequirements, isBankReady, pickQuestions, DIFFICULTIES } = require('../src/services/questionSelection');

const MIX = { easy: 0.3, medium: 0.5, hard: 0.2 };
let n = 0;
const bank = (easy, medium, hard) => [
  ...Array.from({ length: easy }, () => ({ _id: `q${++n}`, difficulty: 'easy' })),
  ...Array.from({ length: medium }, () => ({ _id: `q${++n}`, difficulty: 'medium' })),
  ...Array.from({ length: hard }, () => ({ _id: `q${++n}`, difficulty: 'hard' })),
];
const countBy = (qs) => Object.fromEntries(DIFFICULTIES.map((d) => [d, qs.filter((q) => q.difficulty === d).length]));
const cfg = (over = {}) => ({ ...assessmentConfig, ...over });

test('quotas: largest remainder, exact sums, deterministic ties', () => {
  assert.deepEqual(quotasFor(20, MIX), { easy: 6, medium: 10, hard: 4 });
  assert.deepEqual(quotasFor(60, MIX), { easy: 18, medium: 30, hard: 12 });
  assert.deepEqual(quotasFor(100, MIX), { easy: 30, medium: 50, hard: 20 });
  assert.deepEqual(quotasFor(4, MIX), { easy: 1, medium: 2, hard: 1 }); // 1.2 / 2.0 / 0.8
  assert.deepEqual(quotasFor(7, MIX), { easy: 2, medium: 4, hard: 1 }); // 2.1 / 3.5 / 1.4
  assert.deepEqual(quotasFor(0, MIX), { easy: 0, medium: 0, hard: 0 });
  for (let c = 0; c <= 200; c++) {
    const q = quotasFor(c, MIX);
    assert.equal(q.easy + q.medium + q.hard, c, `count ${c}`);
  }
  for (const bad of [-1, 1.5, NaN]) assert.throws(() => quotasFor(bad, MIX), RangeError);
  assert.throws(() => quotasFor(10, { easy: 0, medium: 0, hard: 0 }), RangeError);
});

test('bank requirements: production 60 total with 18/30/12, never below the per-attempt quota', () => {
  assert.deepEqual(bankRequirements(assessmentConfig), { total: 60, byDifficulty: { easy: 18, medium: 30, hard: 12 } });
  assert.deepEqual(bankRequirements(cfg({ questionCount: 4, minBankSize: 0 })), { total: 4, byDifficulty: { easy: 1, medium: 2, hard: 1 } });
  assert.deepEqual(bankRequirements(cfg({ difficultyMix: null, minBankSize: 0, questionCount: 4 })), { total: 4, byDifficulty: null });
});

test('readiness: strict per difficulty, no backfilling', () => {
  assert.equal(isBankReady(bank(18, 30, 12), assessmentConfig), true);
  assert.equal(isBankReady(bank(30, 50, 20), assessmentConfig), true);
  assert.equal(isBankReady(bank(18, 30, 11), assessmentConfig), false); // 59 in total
  assert.equal(isBankReady(bank(17, 31, 12), assessmentConfig), false); // 60, but easy short: medium cannot fill in
  assert.equal(isBankReady(bank(0, 60, 0), assessmentConfig), false);
  assert.equal(isBankReady(bank(3, 0, 0), assessmentConfig), false); // the seed banks: 3 questions per level
  assert.equal(isBankReady(bank(0, 4, 0), cfg({ difficultyMix: null, minBankSize: 0, questionCount: 4 })), true);
  assert.equal(isBankReady([{ _id: 'x' }, { _id: 'y' }], cfg({ difficultyMix: null, minBankSize: 0, questionCount: 2 })), true); // missing difficulty = medium
});

test('stratified pick: exact per-difficulty counts, no duplicates', () => {
  const pool = bank(30, 50, 20);
  for (let i = 0; i < 50; i++) {
    const chosen = pickQuestions(pool, assessmentConfig);
    assert.equal(chosen.length, 20);
    assert.deepEqual(countBy(chosen), { easy: 6, medium: 10, hard: 4 });
    assert.equal(new Set(chosen.map((q) => q._id)).size, 20);
  }
  assert.throws(() => pickQuestions(bank(5, 30, 12), assessmentConfig), RangeError);
});

test('unseen first; once exhausted, least-recently-seen first', () => {
  const pool = bank(18, 30, 12);
  const lastSeen = new Map();
  const rounds = [];
  for (let r = 0; r < 3; r++) {
    const chosen = pickQuestions(pool, assessmentConfig, lastSeen);
    for (const q of chosen) assert.ok(!lastSeen.has(q._id), 'a seen question was chosen while unseen ones remained');
    for (const q of chosen) lastSeen.set(q._id, 1000 * (r + 1));
    rounds.push(new Set(chosen.map((q) => q._id)));
  }
  assert.equal(lastSeen.size, 60); // three disjoint attempts cover the whole bank
  const fourth = pickQuestions(pool, assessmentConfig, lastSeen);
  assert.deepEqual(new Set(fourth.map((q) => q._id)), rounds[0]); // the least recently seen set comes back first
});

test('unseen first also without stratification; deterministic order when randomizeQuestions is false', () => {
  const pool = bank(0, 10, 0);
  const seen = new Map(pool.slice(0, 6).map((q) => [q._id, 1]));
  const chosen = pickQuestions(pool, cfg({ difficultyMix: null, minBankSize: 0, questionCount: 4 }), seen);
  assert.ok(chosen.every((q) => !seen.has(q._id)));
  const fixed = cfg({ difficultyMix: null, minBankSize: 0, questionCount: 4, randomizeQuestions: false });
  assert.deepEqual(pickQuestions(pool, fixed).map((q) => q._id), pool.slice(0, 4).map((q) => q._id));
});

test('distribution: every question of a stratum is picked with similar frequency', () => {
  const pool = bank(30, 50, 20);
  const counts = new Map(pool.map((q) => [q._id, 0]));
  const RUNS = 1000;
  for (let i = 0; i < RUNS; i++) for (const q of pickQuestions(pool, assessmentConfig)) counts.set(q._id, counts.get(q._id) + 1);
  for (const [d, size, quota] of [['easy', 30, 6], ['medium', 50, 10], ['hard', 20, 4]]) {
    const expected = (RUNS * quota) / size; // 200 for every stratum
    for (const q of pool.filter((x) => x.difficulty === d)) {
      const c = counts.get(q._id);
      assert.ok(c > expected * 0.7 && c < expected * 1.3, `${d} ${q._id}: ${c} vs ~${expected}`);
    }
  }
});
