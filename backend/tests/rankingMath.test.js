// Stage 8A: pure domain-score mathematics (no database). Worked examples E1-E11 are from Specification v3.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rankingConfig } = require('../src/config/ranking');
const { evaluateProgression } = require('../src/services/progression');
const {
  activeLevelPositions,
  denominatorFor,
  percentageToP,
  roundHalfUp,
  selectBestPassingAttempt,
  validateDomainInputs,
  catalogHash,
  inputFingerprint,
  computeDomainScore,
  INTEGRITY,
} = require('../src/services/rankingMath');

// ---------------- helpers ----------------
const DOMAIN = 'D1';
const dom = (isActive = true) => ({ _id: DOMAIN, isActive });
const lv = (n, isActive = true) => ({ _id: `L${n}`, levelNumber: n, isActive, domain: DOMAIN });
let seq = 0;
const T0 = Date.UTC(2026, 0, 1);

// A finalized attempt whose stored fields are mutually consistent (as the real scoring service writes them).
function att(levelNumber, pct, opts = {}) {
  seq += 1;
  const passMark = opts.passMark ?? 70;
  const [correctCount, totalQuestions] = opts.counts ?? (Number.isInteger(pct) ? [pct, 100] : [Math.round(pct * 100), 10000]);
  return {
    _id: opts.id ?? `a${String(seq).padStart(6, '0')}`,
    domain: DOMAIN,
    level: opts.level ?? `L${levelNumber}`,
    status: opts.status ?? 'submitted',
    passed: opts.passed ?? pct >= passMark,
    percentage: pct,
    correctCount,
    totalQuestions,
    submittedAt: opts.submittedAt ?? new Date(T0 + seq * 1000),
    configSnapshot: { passPercentage: passMark },
    attemptNumber: opts.attemptNumber ?? 1,
  };
}
const score = (levels, attempts, domain = dom(), extra = {}) => computeDomainScore({ domainId: DOMAIN, domain, levels, attempts, ...extra });
const L123 = () => [lv(1), lv(2), lv(3)];
const codes = (r) => r.integrity.issues.map((i) => i.code);

// Deterministic pseudo-random numbers for property tests (no Math.random: failures must be reproducible).
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const randInt = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const randPct = (r, lo = 70, hi = 100) => randInt(r, lo * 100, hi * 100) / 100; // two decimals

// ================= configuration =================
test('config: frozen, version 1, scale 10000, weightX2 = position + 1', () => {
  assert.ok(Object.isFrozen(rankingConfig));
  assert.deepEqual([rankingConfig.rankingVersion, rankingConfig.scoreScale, rankingConfig.maxComputeRetries], [1, 10000, 5]);
  assert.deepEqual([1, 2, 3, 4].map(rankingConfig.weightX2), [2, 3, 4, 5]); // w = 1, 1.5, 2, 2.5
  assert.throws(() => { 'use strict'; rankingConfig.rankingVersion = 2; }, TypeError);
});

// ================= 1. positions and weights =================
test('positions: active levels by levelNumber; weights by position, never by raw levelNumber', () => {
  const p = activeLevelPositions([lv(4), lv(1), lv(2, false), lv(7)]);
  assert.deepEqual(p, [
    { levelId: 'L1', levelNumber: 1, position: 1, weightX2: 2 },
    { levelId: 'L4', levelNumber: 4, position: 2, weightX2: 3 },
    { levelId: 'L7', levelNumber: 7, position: 3, weightX2: 4 },
  ]);
  assert.deepEqual(activeLevelPositions([lv(1, false)]), []);
  for (let k = 0; k <= 50; k++) {
    const sum = Array.from({ length: k }, (_, i) => rankingConfig.weightX2(i + 1)).reduce((a, b) => a + b, 0);
    assert.equal(denominatorFor(k), sum, `k=${k}`); // Den = k(k+3)/2 = Σ (r+1)
  }
});

// ================= 2. percentage conversion =================
test('percentageToP: exact hundredths for valid percentages', () => {
  const cases = [[0, 0], [100, 10000], [85, 8500], [66.67, 6667], [33.33, 3333], [0.01, 1], [99.99, 9999], [70.1, 7010], [57.14, 5714]];
  for (const [pct, p] of cases) assert.equal(percentageToP(pct), p, String(pct));
});

test('percentageToP: invalid values throw (never clamped)', () => {
  for (const bad of [-0.01, 100.01, 150, -1, NaN, Infinity, -Infinity, 66.666, 0.001, '85', null, undefined, {}, []]) {
    assert.throws(() => percentageToP(bad), RangeError, String(bad));
  }
});

// ================= 3. half-up rounding =================
test('roundHalfUp: rounding and exact .5 ties round up', () => {
  const cases = [[0, 7, 0], [7, 7, 1], [1, 4, 0], [3, 4, 1], [3, 2, 2], [5, 2, 3], [1, 2, 1], [2, 4, 1], [4400000, 9, 488889], [7400000, 14, 528571]];
  for (const [n, d, want] of cases) assert.equal(roundHalfUp(n, d), want, `${n}/${d}`);
});

test('roundHalfUp: validates inputs', () => {
  for (const [n, d] of [[1.5, 2], [-1, 2], [1, 0], [1, -2], [1, 1.5], ['3', 2], [NaN, 1], [1, NaN], [2 ** 53, 1], [1, 2 ** 53]]) {
    assert.throws(() => roundHalfUp(n, d), RangeError, `${n}/${d}`);
  }
});

test('roundHalfUp: exact across the whole safe-integer range (independent BigInt check)', () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal(roundHalfUp(max, 1), max);
  assert.equal(roundHalfUp(max, 2), 2 ** 52); // (2^53 − 1)/2 = 2^52 − 0.5 → rounds up
  const r = rng(7);
  for (let i = 0; i < 500; i++) {
    const n = i < 50 ? max - i : Math.floor(r() * max);
    const d = 1 + Math.floor(r() * (i % 2 ? 1e6 : max - 1));
    const N = BigInt(n);
    const D = BigInt(d);
    const want = Number(N / D + (2n * (N % D) >= D ? 1n : 0n)); // quotient + half-up remainder test
    assert.equal(roundHalfUp(n, d), want, `${n}/${d}`);
  }
});

// ================= 4-7. best passing attempt =================
test('best attempt: highest percentage wins; failed and in-progress ignored', () => {
  const a72 = att(1, 72);
  const a60 = att(1, 60);
  const a88 = att(1, 88);
  const running = { ...att(1, 0), status: 'in-progress', passed: false };
  assert.equal(selectBestPassingAttempt([a72, a60, a88, running]), a88);
  assert.equal(selectBestPassingAttempt([a60, running]), null);
  assert.equal(selectBestPassingAttempt([]), null);
  const failedHigh = att(1, 99, { passed: false }); // a stored failure is never treated as a pass
  assert.equal(selectBestPassingAttempt([a72, failedHigh]), a72);
});

test('best attempt: tie -> earliest submittedAt, then smallest _id; input order irrelevant', () => {
  const late = att(1, 90, { submittedAt: new Date(T0 + 5000), id: 'a01' });
  const early = att(1, 90, { submittedAt: new Date(T0 + 1000), id: 'a99' });
  assert.equal(selectBestPassingAttempt([late, early]), early);
  assert.equal(selectBestPassingAttempt([early, late]), early);

  const x = att(1, 90, { submittedAt: new Date(T0), id: '65f000000000000000000002' });
  const y = att(1, 90, { submittedAt: new Date(T0), id: '65f000000000000000000001' });
  assert.equal(selectBestPassingAttempt([x, y]), y);
  assert.equal(selectBestPassingAttempt([y, x]), y);
});

test('best attempt: expired passing attempts count; historical pass flags are trusted', () => {
  const expired = att(1, 80, { status: 'expired' });
  assert.equal(selectBestPassingAttempt([expired]), expired);
  const oldMark = att(1, 65, { passMark: 60 }); // passed under an older, lower pass mark
  assert.equal(selectBestPassingAttempt([oldMark]), oldMark);
});

// ================= 8. worked examples E1-E11 =================
test('E1: L1=85, L2=90 (3 active levels) -> 48.8889', () => {
  const r = score(L123(), [att(1, 85), att(2, 90)]);
  assert.deepEqual([r.weightedNumerator, r.weightedDenominator, r.scoreE4, r.score], [44000, 9, 488889, 48.8889]);
  assert.deepEqual([r.qualifies, r.status, r.highestConsecutiveClearedLevelNumber, r.highestPassedLevelNumber], [true, 'qualified', 2, 2]);
  assert.deepEqual(r.nextLevel, { levelNumber: 3, levelId: 'L3', status: 'available' });
  assert.equal(r.highestClearedP, 9000);
});

test('E2: E1 + L3=75 -> 82.2222', () => {
  const r = score(L123(), [att(1, 85), att(2, 90), att(3, 75)]);
  assert.deepEqual([r.weightedNumerator, r.scoreE4, r.score, r.trackComplete], [74000, 822222, 82.2222, true]);
});

test('E3: active 1 and 4, level 2 inactive, 3 missing; L1=80, historical L4=90 -> 32.0000', () => {
  const r = score([lv(1), lv(2, false), lv(4)], [att(1, 80), att(4, 90)]);
  assert.deepEqual([r.weightedNumerator, r.weightedDenominator, r.scoreE4, r.score], [16000, 5, 320000, 32]);
  assert.deepEqual([r.highestConsecutiveClearedLevelNumber, r.highestPassedLevelNumber], [1, 4]);
  const l4 = r.levels.find((l) => l.levelNumber === 4);
  assert.deepEqual([l4.position, l4.weightX2, l4.passed, l4.countsTowardScore, l4.bestP], [2, 3, true, false, 9000]); // position 2, not 4
  assert.deepEqual(l4.blockedBy, { levelNumber: 2, reason: 'unavailable' });
  assert.deepEqual(r.nextLevel, { levelNumber: 2, levelId: null, status: 'unavailable' });
});

test('E4: L1=90 and L3=95 passed, L2 never passed -> 20.0000; L3 ignored', () => {
  const r = score(L123(), [att(1, 90), att(3, 95)]);
  assert.deepEqual([r.weightedNumerator, r.scoreE4, r.score, r.highestPassedLevelNumber], [18000, 200000, 20, 3]);
  assert.deepEqual(r.levels.find((l) => l.levelNumber === 3).blockedBy, { levelNumber: 2, reason: 'not-cleared' });
});

test('E5: E2, then an active L4 is added -> 52.8571', () => {
  const r = score([...L123(), lv(4)], [att(1, 85), att(2, 90), att(3, 75)]);
  assert.deepEqual([r.weightedNumerator, r.weightedDenominator, r.scoreE4, r.score], [74000, 14, 528571, 52.8571]);
});

test('E6: E1, then L2 deactivated -> 34.0000', () => {
  const r = score([lv(1), lv(2, false), lv(3)], [att(1, 85), att(2, 90)]);
  assert.deepEqual([r.weightedNumerator, r.weightedDenominator, r.scoreE4, r.score], [17000, 5, 340000, 34]);
  assert.deepEqual([r.highestConsecutiveClearedLevelNumber, r.highestPassedLevelNumber], [1, 2]);
});

test('E7: E2, then L2 deactivated -> 34.0000 (L3 no longer counts)', () => {
  const r = score([lv(1), lv(2, false), lv(3)], [att(1, 85), att(2, 90), att(3, 75)]);
  assert.deepEqual([r.weightedNumerator, r.scoreE4, r.score, r.highestPassedLevelNumber], [17000, 340000, 34, 3]);
  assert.equal(r.levels.find((l) => l.levelNumber === 3).countsTowardScore, false);
});

test('E8: domain has only levels 2 and 3 -> level 1 coming-soon, does not qualify', () => {
  const r = score([lv(2), lv(3)], [att(2, 90), att(3, 90)]);
  assert.deepEqual([r.qualifies, r.status, r.scoreE4, r.score], [false, 'no-cleared-run', 0, null]);
  assert.deepEqual(r.nextLevel, { levelNumber: 1, levelId: null, status: 'coming-soon' });
  assert.deepEqual([r.highestConsecutiveClearedLevelNumber, r.highestPassedLevelNumber, r.weightedNumerator], [0, 3, 0]);
});

test('E9: L1 attempts 72 pass, 60 fail, 88 pass -> P = 8800 (19.5556)', () => {
  const r = score(L123(), [att(1, 72), att(1, 60), att(1, 88)]);
  assert.equal(r.levels[0].bestP, 8800);
  assert.deepEqual([r.weightedNumerator, r.scoreE4, r.score], [17600, 195556, 19.5556]);
});

test('E10: historical pass marks: 65% passed at mark 60 counts; 68% failed at mark 70 stays failed', () => {
  const r = score(L123(), [att(1, 65, { passMark: 60 }), att(2, 68, { passMark: 70 })]);
  assert.equal(r.ok, true);
  assert.deepEqual([r.levels[0].bestP, r.highestConsecutiveClearedLevelNumber], [6500, 1]);
  assert.deepEqual([r.weightedNumerator, r.scoreE4, r.score], [13000, 144444, 14.4444]);
});

test('E11: L1=80, L2 missing, L3 active -> 32.0000; L2 introduced -> 17.7778; L2=90 passed -> 47.7778', () => {
  const a1 = att(1, 80);
  let r = score([lv(1), lv(3)], [a1]);
  assert.deepEqual([r.scoreE4, r.score, r.weightedDenominator], [320000, 32, 5]);
  assert.deepEqual(r.nextLevel, { levelNumber: 2, levelId: null, status: 'coming-soon' });
  r = score(L123(), [a1]);
  assert.deepEqual([r.scoreE4, r.score, r.weightedDenominator], [177778, 17.7778, 9]);
  r = score(L123(), [a1, att(2, 90)]);
  assert.deepEqual([r.weightedNumerator, r.scoreE4, r.score], [43000, 477778, 47.7778]);
});

// ================= 9-12. qualification edge cases =================
test('zero active levels: no division, does not qualify', () => {
  for (const levels of [[], [lv(1, false), lv(2, false)]]) {
    const r = score(levels, levels.length ? [att(1, 90)] : []);
    assert.deepEqual([r.ok, r.qualifies, r.status, r.scoreE4, r.score, r.weightedDenominator, r.activeLevelCount], [true, false, 'no-active-levels', 0, null, 0, 0]);
  }
});

test('inactive domain does not qualify (score null), but the breakdown is still computed', () => {
  const r = score(L123(), [att(1, 85), att(2, 90)], dom(false));
  assert.deepEqual([r.qualifies, r.status, r.scoreE4, r.score], [false, 'domain-inactive', 0, null]);
  assert.equal(r.weightedNumerator, 44000);
  assert.equal(r.catalogSnapshot.domainActive, false);
});

test('missing first level, missing or inactive prerequisites, historical passes above a break', () => {
  assert.equal(score([lv(2), lv(3)], [att(2, 100)]).status, 'no-cleared-run'); // level 1 missing
  assert.equal(score([lv(1, false), lv(2)], [att(1, 100), att(2, 100)]).status, 'no-cleared-run'); // level 1 inactive
  const r = score([lv(1), lv(3), lv(4)], [att(1, 80), att(3, 100), att(4, 100)]); // level 2 missing
  assert.deepEqual([r.highestConsecutiveClearedLevelNumber, r.highestPassedLevelNumber, r.weightedNumerator], [1, 4, 16000]);
  assert.deepEqual(r.levels.filter((l) => l.countsTowardScore).map((l) => l.levelNumber), [1]);
  assert.ok(r.levels.filter((l) => l.levelNumber > 1).every((l) => l.passed && l.blockedBy.reason === 'coming-soon'));
});

test('result carries what Stage 8B persists', () => {
  const r = score(L123(), [att(1, 85, { attemptNumber: 3 }), att(2, 90)]);
  for (const key of ['rankingVersion', 'catalogHash', 'fingerprint', 'integrity', 'qualifies', 'status', 'scoreE4', 'score', 'weightedNumerator',
    'weightedDenominator', 'activeLevelCount', 'highestConsecutiveClearedLevelNumber', 'highestPassedLevelNumber', 'highestClearedP',
    'nextLevel', 'trackComplete', 'catalogSnapshot', 'levels']) assert.ok(key in r, key);
  assert.deepEqual(r.levels[0], {
    levelId: 'L1', levelNumber: 1, position: 1, weightX2: 2, passed: true, countsTowardScore: true, blockedBy: null,
    bestP: 8500, bestAttemptId: r.levels[0].bestAttemptId, attemptNumber: 3, achievedAt: r.levels[0].achievedAt,
  });
  assert.ok(r.levels[0].achievedAt instanceof Date);
  assert.deepEqual(r.levels[2], {
    levelId: 'L3', levelNumber: 3, position: 3, weightX2: 4, passed: false, countsTowardScore: false, blockedBy: null,
    bestP: null, bestAttemptId: null, attemptNumber: null, achievedAt: null,
  });
  assert.deepEqual(r.catalogSnapshot.levels.map((l) => [l.levelNumber, l.position, l.weightX2]), [[1, 1, 2], [2, 2, 3], [3, 3, 4]]);
});

// ================= 13. strict progression integration =================
test('progression: H, highest passed and next level always equal evaluateProgression (random catalogs)', () => {
  const r = rng(42);
  for (let i = 0; i < 400; i++) {
    const levels = [];
    for (let n = 1; n <= 7; n++) if (r() < 0.8) levels.push(lv(n, r() < 0.8));
    const attempts = levels.filter(() => r() < 0.7).map((l) => att(l.levelNumber, randPct(r)));
    const res = score(levels, attempts);
    const prog = evaluateProgression(levels, new Set(attempts.map((a) => a.level)));
    assert.equal(res.highestConsecutiveClearedLevelNumber, prog.highestConsecutiveClearedLevelNumber);
    assert.equal(res.highestPassedLevelNumber, prog.highestPassedLevelNumber);
    assert.deepEqual(res.nextLevel, prog.nextLevel);
    assert.equal(res.trackComplete, prog.trackComplete);
    // numerator = exactly the levels 1..H, with position = levelNumber inside the run
    const run = res.levels.filter((l) => l.countsTowardScore);
    assert.deepEqual(run.map((l) => l.levelNumber), Array.from({ length: prog.highestConsecutiveClearedLevelNumber }, (_, j) => j + 1));
    assert.ok(run.every((l) => l.position === l.levelNumber));
    assert.equal(res.weightedNumerator, run.reduce((s, l) => s + l.weightX2 * l.bestP, 0));
  }
});

// ================= 14. monotonicity =================
test('monotonic: clearing the next level never lowers the score (unchanged catalog)', () => {
  const r = rng(1);
  for (let i = 0; i < 300; i++) {
    const k = randInt(r, 1, 8);
    const levels = Array.from({ length: k }, (_, j) => lv(j + 1));
    const attempts = [];
    let prev = score(levels, attempts).scoreE4;
    for (let n = 1; n <= k; n++) {
      attempts.push(att(n, randPct(r)));
      const next = score(levels, attempts).scoreE4;
      assert.ok(next >= prev, `k=${k} n=${n}: ${prev} -> ${next}`);
      prev = next;
    }
  }
});

test('monotonic: a better best score never lowers the score; a worse retake changes nothing', () => {
  const r = rng(2);
  for (let i = 0; i < 300; i++) {
    const k = randInt(r, 1, 6);
    const levels = Array.from({ length: k }, (_, j) => lv(j + 1));
    const attempts = Array.from({ length: k }, (_, j) => att(j + 1, randPct(r, 70, 95)));
    const before = score(levels, attempts);
    const n = randInt(r, 1, k);
    const current = attempts[n - 1].percentage;
    const better = score(levels, [...attempts, att(n, randPct(r, current, 100))]);
    assert.ok(better.scoreE4 >= before.scoreE4);
    const worse = score(levels, [...attempts, att(n, randPct(r, 70, current))]);
    assert.equal(worse.scoreE4, before.scoreE4);
    assert.equal(worse.levels[n - 1].bestP, Math.round(current * 100)); // best stays the earlier, higher (or equal, earlier) pass
  }
});

test('monotonic: failed attempts change neither the score nor the fingerprint', () => {
  const r = rng(3);
  for (let i = 0; i < 200; i++) {
    const k = randInt(r, 1, 6);
    const levels = Array.from({ length: k }, (_, j) => lv(j + 1));
    const attempts = Array.from({ length: randInt(r, 0, k) }, (_, j) => att(j + 1, randPct(r)));
    const before = score(levels, attempts);
    const failures = Array.from({ length: randInt(r, 1, 5) }, () => att(randInt(r, 1, k), randPct(r, 0, 69.99)));
    const after = score(levels, [...attempts, ...failures]);
    assert.deepEqual([after.scoreE4, after.fingerprint, after.highestConsecutiveClearedLevelNumber], [before.scoreE4, before.fingerprint, before.highestConsecutiveClearedLevelNumber]);
  }
});

test('an equal-score later retake keeps the earliest attempt (fingerprint unchanged)', () => {
  const first = att(1, 90);
  const before = score(L123(), [first]);
  const after = score(L123(), [first, att(1, 90)]);
  assert.equal(after.levels[0].bestAttemptId, String(first._id));
  assert.equal(after.fingerprint, before.fingerprint);
});

// ================= 15-20. integrity =================
const assertNoScore = (r) => {
  assert.equal(r.ok, false);
  assert.equal(r.integrity.status, 'needs-investigation');
  for (const key of ['scoreE4', 'score', 'qualifies', 'weightedNumerator', 'levels']) assert.ok(!(key in r), `${key} must not be present`);
};

test('integrity: invalid percentages (NaN, out of range, three decimals) -> no score at all', () => {
  for (const bad of [NaN, 150, -1, 66.666, Infinity, '85']) {
    const broken = { ...att(2, 90), percentage: bad };
    const r = score(L123(), [att(1, 85), broken]);
    assertNoScore(r);
    assert.ok(codes(r).includes(INTEGRITY.INVALID_PERCENTAGE), String(bad));
    assert.equal(r.integrity.issues.find((i) => i.code === INTEGRITY.INVALID_PERCENTAGE).attemptId, broken._id); // reported, not dropped
  }
});

test('integrity: percentage that does not match the counts', () => {
  let r = score(L123(), [att(1, 85, { counts: [80, 100] })]);
  assertNoScore(r);
  assert.deepEqual(codes(r), [INTEGRITY.PERCENTAGE_MISMATCH]);
  r = score(L123(), [att(1, 85, { counts: [101, 100] })]);
  assert.ok(codes(r).includes(INTEGRITY.PERCENTAGE_MISMATCH));
  assert.equal(score(L123(), [att(1, 66.67, { counts: [2, 3], passMark: 60 })]).ok, true); // rounded values match
});

test('integrity: missing required fields', () => {
  const fields = { submittedAt: undefined, totalQuestions: undefined, correctCount: null, percentage: undefined, level: null, domain: undefined, passed: undefined, configSnapshot: undefined };
  for (const [field, value] of Object.entries(fields)) {
    const r = score(L123(), [{ ...att(1, 85), [field]: value }]);
    assertNoScore(r);
    assert.ok(r.integrity.issues.some((i) => i.code === INTEGRITY.MISSING_FIELD && i.detail.startsWith(field)), field);
  }
  const invalidDate = score(L123(), [{ ...att(1, 85), submittedAt: new Date('nope') }]);
  assert.deepEqual(invalidDate.integrity.issues.map((i) => [i.code, i.detail]), [[INTEGRITY.MISSING_FIELD, 'submittedAt']]);
  const badStatus = score(L123(), [{ ...att(1, 85), status: 'archived' }]);
  assert.deepEqual(badStatus.integrity.issues.map((i) => [i.code, i.detail]), [[INTEGRITY.MISSING_FIELD, 'status']]);
});

test('integrity: pass flag must agree with the attempt\'s own snapshotted pass mark', () => {
  assert.deepEqual(codes(score(L123(), [att(1, 65, { passed: true })])), [INTEGRITY.PASS_FLAG_MISMATCH]); // 65 < 70 but passed
  assert.deepEqual(codes(score(L123(), [att(1, 75, { passed: false })])), [INTEGRITY.PASS_FLAG_MISMATCH]); // 75 ≥ 70 but failed
  assert.equal(score(L123(), [att(1, 70)]).ok, true); // exactly the pass mark passes
});

test('integrity: passing attempt still in progress', () => {
  const r = score(L123(), [{ ...att(1, 90), status: 'in-progress' }]);
  assertNoScore(r);
  assert.deepEqual(codes(r), [INTEGRITY.PASSED_NOT_FINALIZED]);
  const normal = score(L123(), [{ ...att(1, 0), status: 'in-progress', passed: false, submittedAt: undefined }]);
  assert.equal(normal.ok, true); // ordinary unfinished attempt: not scored, not an error
});

test('integrity: missing or mismatched level/domain references', () => {
  assert.deepEqual(codes(score(L123(), [att(9, 90)])), [INTEGRITY.LEVEL_MISSING]);
  const foreign = { _id: 'X1', levelNumber: 1, isActive: true, domain: 'D2' };
  assert.deepEqual(codes(score(L123(), [att(1, 90, { level: 'X1' })], dom(), { referencedLevels: [foreign] })), [INTEGRITY.LEVEL_DOMAIN_MISMATCH]);
  assert.deepEqual(codes(score(L123(), [{ ...att(1, 90), domain: 'D2' }])), [INTEGRITY.ATTEMPT_DOMAIN_MISMATCH]);
  const gone = score(L123(), [att(1, 90)], null);
  assertNoScore(gone);
  assert.deepEqual(codes(gone), [INTEGRITY.DOMAIN_MISSING]);
  assert.equal(score(L123(), [att(9, 40)]).ok, true); // a FAILED attempt on an unknown level contributes nothing: not flagged
});

test('integrity: issues are complete, sorted and order-independent; fingerprint tracks them', () => {
  const a = { ...att(1, 85), percentage: 150 };
  const b = att(2, 65, { passed: true });
  const c = att(9, 90);
  const r1 = score(L123(), [a, b, c]);
  const r2 = score(L123(), [c, b, a]);
  assert.deepEqual(r1.integrity.issues, r2.integrity.issues);
  assert.equal(r1.fingerprint, r2.fingerprint);
  assert.deepEqual(codes(r1), [INTEGRITY.INVALID_PERCENTAGE, INTEGRITY.LEVEL_MISSING, INTEGRITY.PASS_FLAG_MISMATCH]);
  assert.notEqual(score(L123(), [a, b]).fingerprint, r1.fingerprint);
  assert.deepEqual(validateDomainInputs({ domainId: DOMAIN, domain: dom(), levels: L123(), attempts: [att(1, 85), att(2, 90)] }), []);
});

// ================= 21. catalog hash =================
test('catalogHash: deterministic and independent of level/property order', () => {
  const levels = [lv(1), lv(2, false), lv(4)];
  const h = catalogHash(DOMAIN, dom(), levels);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(catalogHash(DOMAIN, dom(), [...levels].reverse()), h);
  const reordered = levels.map((l) => ({ isActive: l.isActive, levelNumber: l.levelNumber, domain: l.domain, _id: l._id }));
  assert.equal(catalogHash(DOMAIN, { isActive: true, _id: DOMAIN }, reordered), h);
  assert.equal(catalogHash(DOMAIN, dom(), levels.map((l) => ({ ...l, name: 'renamed' }))), h); // names don't affect scores
});

test('catalogHash: every score-relevant catalog change changes it', () => {
  const base = [lv(1), lv(2), lv(3)];
  const h = catalogHash(DOMAIN, dom(), base);
  const variants = {
    'level deactivated': [lv(1), lv(2, false), lv(3)],
    'level added': [...base, lv(4)],
    'inactive level added': [...base, lv(4, false)],
    'level removed': [lv(1), lv(3)],
    renumbered: [lv(1), lv(2), { ...lv(3), levelNumber: 5 }],
    'level id changed': [lv(1), lv(2), { ...lv(3), _id: 'L3b' }],
  };
  for (const [name, levels] of Object.entries(variants)) assert.notEqual(catalogHash(DOMAIN, dom(), levels), h, name);
  assert.notEqual(catalogHash(DOMAIN, dom(false), base), h, 'domain deactivated');
  assert.notEqual(catalogHash(DOMAIN, null, base), h, 'domain missing');
  assert.notEqual(catalogHash('D2', dom(), base), h, 'other domain');
});

// ================= 22. fingerprint =================
test('fingerprint: deterministic, order-independent, missing values handled', () => {
  const input = {
    rankingVersion: 1,
    catalogHash: 'abc',
    bestAttempts: [{ levelId: 'L1', bestP: 8500, bestAttemptId: 'a1' }, { levelId: 'L2', bestP: 9000, bestAttemptId: 'a2' }],
    issues: [],
  };
  const f = inputFingerprint(input);
  assert.match(f, /^[0-9a-f]{64}$/);
  assert.equal(inputFingerprint({ ...input, bestAttempts: [...input.bestAttempts].reverse() }), f);
  assert.equal(inputFingerprint({ issues: [], bestAttempts: input.bestAttempts, catalogHash: 'abc', rankingVersion: 1 }), f);
  assert.equal(inputFingerprint({ rankingVersion: 1 }), inputFingerprint({ rankingVersion: 1, catalogHash: undefined, bestAttempts: [], issues: [] }));
});

test('fingerprint: changes with every score-relevant input', () => {
  const input = { rankingVersion: 1, catalogHash: 'abc', bestAttempts: [{ levelId: 'L1', bestP: 8500, bestAttemptId: 'a1' }], issues: [] };
  const f = inputFingerprint(input);
  const variants = [
    { ...input, rankingVersion: 2 },
    { ...input, catalogHash: 'abd' },
    { ...input, bestAttempts: [{ levelId: 'L1', bestP: 8501, bestAttemptId: 'a1' }] },
    { ...input, bestAttempts: [{ levelId: 'L1', bestP: 8500, bestAttemptId: 'a2' }] },
    { ...input, bestAttempts: [{ levelId: 'L2', bestP: 8500, bestAttemptId: 'a1' }] },
    { ...input, bestAttempts: [...input.bestAttempts, { levelId: 'L2', bestP: 9000, bestAttemptId: 'a2' }] },
    { ...input, issues: [{ code: 'LEVEL_MISSING', attemptId: 'a1', levelId: 'L9', detail: 'x' }] },
  ];
  for (const v of variants) assert.notEqual(inputFingerprint(v), f, JSON.stringify(v));

  // Through computeDomainScore: version, catalog and best-score changes all move it.
  const levels = L123();
  const attempts = [att(1, 85), att(2, 90)];
  const fp = score(levels, attempts).fingerprint;
  assert.notEqual(computeDomainScore({ domainId: DOMAIN, domain: dom(), levels, attempts }, { ...rankingConfig, rankingVersion: 2 }).fingerprint, fp);
  assert.notEqual(score([...levels, lv(4)], attempts).fingerprint, fp);
  assert.notEqual(score(levels, [...attempts, att(2, 95)]).fingerprint, fp);
  assert.equal(score(levels, [...attempts]).fingerprint, fp);
});

// ================= 23. integer precision =================
test('precision: exact results for long tracks and uniform scores', () => {
  const k = 1000;
  const levels = Array.from({ length: k }, (_, i) => lv(i + 1));
  const perfect = score(levels, levels.map((l) => att(l.levelNumber, 100)));
  assert.deepEqual([perfect.scoreE4, perfect.score, perfect.weightedDenominator], [1000000, 100, denominatorFor(k)]);
  const uniform = score(levels, levels.map((l) => att(l.levelNumber, 85.55)));
  assert.equal(uniform.scoreE4, 855500); // every level 85.55 -> exactly 85.5500
  const half = score(levels.slice(0, 4), [att(1, 100), att(2, 100)]); // Den 14, Num 50000 -> 357142.857 -> 357143
  assert.deepEqual([half.weightedNumerator, half.scoreE4], [50000, 357143]);
  assert.equal(score(L123(), [att(1, 70)]).scoreE4, roundHalfUp(100 * 2 * 7000, 9)); // 155555.6 -> 155556
});
