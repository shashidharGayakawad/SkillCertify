// Phase 8A — pure domain-score mathematics (Specification v3). No database access, no logging, no I/O.
// Stage 8B loads the data, calls computeDomainScore and persists the result.
//
//   D_d = Σ(w_r × S_r) / Σ(w_r)     r = position among ACTIVE levels sorted by levelNumber, w_r = 1 + 0.5(r − 1)
//   numerator:   only the consecutive cleared prefix 1..H (H from the shared strict progression rule)
//   denominator: every active level
// Integer implementation (exact, no floating-point drift):
//   wX2 = r + 1;  P = round(S × 100);  Num = Σ_{r≤H} wX2·P;  Den = k(k+3)/2;  D_E4 = roundHalfUp(100·Num, Den)
const crypto = require('node:crypto');
const { rankingConfig } = require('../config/ranking');
const { evaluateProgression } = require('./progression');
const { roundPercentage } = require('./scoring.service');

const FINALIZED = Object.freeze(['submitted', 'expired']);
const KNOWN_STATUSES = Object.freeze(['in-progress', ...FINALIZED]);

const SCORE_STATUS = Object.freeze({
  QUALIFIED: 'qualified',
  NO_CLEARED_RUN: 'no-cleared-run',
  DOMAIN_INACTIVE: 'domain-inactive',
  NO_ACTIVE_LEVELS: 'no-active-levels',
});

const INTEGRITY = Object.freeze({
  INVALID_PERCENTAGE: 'INVALID_PERCENTAGE',
  PERCENTAGE_MISMATCH: 'PERCENTAGE_MISMATCH',
  MISSING_FIELD: 'MISSING_FIELD',
  PASS_FLAG_MISMATCH: 'PASS_FLAG_MISMATCH',
  PASSED_NOT_FINALIZED: 'PASSED_NOT_FINALIZED',
  LEVEL_MISSING: 'LEVEL_MISSING',
  LEVEL_DOMAIN_MISMATCH: 'LEVEL_DOMAIN_MISMATCH',
  ATTEMPT_DOMAIN_MISMATCH: 'ATTEMPT_DOMAIN_MISMATCH',
  DOMAIN_MISSING: 'DOMAIN_MISSING',
});

const idOf = (v) => (v === null || v === undefined ? null : String(v));
const byLevelNumberThenId = (a, b) => a.levelNumber - b.levelNumber || (String(a._id) < String(b._id) ? -1 : String(a._id) > String(b._id) ? 1 : 0);
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

// ---------------- A. positions and weights ----------------

// Active levels sorted by levelNumber, numbered 1..k. Weights come from the POSITION, never the raw levelNumber
// (levels 1 and 4 with 2 and 3 absent are positions 1 and 2).
function activeLevelPositions(allLevels, config = rankingConfig) {
  return allLevels
    .filter((l) => l.isActive === true)
    .sort(byLevelNumberThenId)
    .map((l, i) => ({ levelId: String(l._id), levelNumber: l.levelNumber, position: i + 1, weightX2: config.weightX2(i + 1) }));
}

// Σ_{r=1..k} (r + 1) = k(k + 3) / 2
const denominatorFor = (k) => (k * (k + 3)) / 2;

// ---------------- B. percentage conversion ----------------

// Exact percentage with at most two decimals (as stored by scoring) -> integer hundredths 0..10000.
// Invalid input throws; nothing is clamped or silently rounded away.
function isValidPercentage(score) {
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) return false;
  const scaled = score * 100;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6; // tolerates binary representation (66.67 * 100), not a 3rd decimal
}

function percentageToP(score) {
  if (!isValidPercentage(score)) throw new RangeError(`Invalid percentage: ${String(score)} (expected 0-100 with at most two decimals)`);
  return Math.round(score * 100);
}

// ---------------- C. half-up integer rounding ----------------

// floor((2n + d) / (2d)) for integers n ≥ 0, d > 0, computed with BigInt so it is exact for every safe integer input.
function roundHalfUp(n, d) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`roundHalfUp: numerator must be a non-negative safe integer (got ${String(n)})`);
  if (!Number.isSafeInteger(d) || d <= 0) throw new RangeError(`roundHalfUp: denominator must be a positive safe integer (got ${String(d)})`);
  const N = BigInt(n);
  const D = BigInt(d);
  return Number((2n * N + D) / (2n * D)); // BigInt division truncates; operands are non-negative, so this is floor
}

// ---------------- D. best passing attempt ----------------

const timeOf = (v) => (v instanceof Date ? v.getTime() : new Date(v).getTime());

// Best of the FINALIZED attempts with passed === true: highest percentage, then earliest submittedAt, then smallest _id.
// Failed and in-progress attempts are ignored. Stored pass/fail flags are trusted as-is (never re-evaluated against the
// current pass mark). Assumes the attempts passed integrity validation. Returns the attempt or null.
function selectBestPassingAttempt(attempts) {
  let best = null;
  for (const a of attempts) {
    if (a.passed !== true || !FINALIZED.includes(a.status)) continue;
    if (!best) {
      best = a;
      continue;
    }
    const dp = percentageToP(a.percentage) - percentageToP(best.percentage);
    const dt = timeOf(a.submittedAt) - timeOf(best.submittedAt);
    if (dp > 0 || (dp === 0 && dt < 0) || (dp === 0 && dt === 0 && String(a._id) < String(best._id))) best = a;
  }
  return best;
}

// ---------------- F. integrity validation ----------------

const issue = (code, attempt, detail, levelId) => ({
  code,
  attemptId: attempt ? idOf(attempt._id) : null,
  levelId: idOf(levelId !== undefined ? levelId : attempt?.level),
  detail,
});
const compareIssues = (a, b) =>
  a.code.localeCompare(b.code) || String(a.attemptId).localeCompare(String(b.attemptId)) || a.detail.localeCompare(b.detail);
const isValidDate = (v) => (v instanceof Date || typeof v === 'string' || typeof v === 'number') && Number.isFinite(timeOf(v));
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;

// Checks one candidate's source data for ONE domain. Returns every problem found (sorted, deterministic); an empty
// array means the data may be scored. Nothing is skipped or repaired: an invalid record is reported, never dropped.
//   domainId        the domain being scored
//   domain          the Domain record ({ _id, isActive }) or null if it no longer exists
//   levels          every level of the domain (inactive included)
//   referencedLevels levels loaded by the ids the attempts reference (to tell "missing" from "wrong domain")
//   attempts        the candidate's attempts in this domain (any status)
function validateDomainInputs({ domainId, domain, levels = [], referencedLevels = [], attempts = [] }) {
  const issues = [];
  const wantDomain = idOf(domainId);
  if (!domain) issues.push(issue(INTEGRITY.DOMAIN_MISSING, null, 'domain record not found', null));

  const domainLevelIds = new Set(levels.map((l) => String(l._id)));
  const referenced = new Map(referencedLevels.map((l) => [String(l._id), l]));

  for (const a of attempts) {
    if (!KNOWN_STATUSES.includes(a.status)) {
      issues.push(issue(INTEGRITY.MISSING_FIELD, a, 'status'));
      continue;
    }
    if (a.status === 'in-progress') {
      // Not scored yet (percentage/passed are defaults until finalization) - only a pass flag is impossible here.
      if (a.passed === true) issues.push(issue(INTEGRITY.PASSED_NOT_FINALIZED, a, 'passed=true while in-progress'));
      continue;
    }

    // Finalized attempt: every field the score or its consistency depends on must be present and well-formed.
    const missing = [];
    if (a._id === undefined || a._id === null) missing.push('_id');
    if (a.level === undefined || a.level === null) missing.push('level');
    if (a.domain === undefined || a.domain === null) missing.push('domain');
    if (typeof a.passed !== 'boolean') missing.push('passed');
    if (!isValidDate(a.submittedAt)) missing.push('submittedAt');
    if (!Number.isInteger(a.totalQuestions) || a.totalQuestions < 1) missing.push('totalQuestions');
    if (!isNonNegInt(a.correctCount)) missing.push('correctCount');
    const passMark = a.configSnapshot?.passPercentage;
    if (typeof passMark !== 'number' || !Number.isFinite(passMark) || passMark < 0 || passMark > 100) missing.push('configSnapshot.passPercentage');
    if (a.percentage === undefined || a.percentage === null) missing.push('percentage');
    for (const field of missing) issues.push(issue(INTEGRITY.MISSING_FIELD, a, field));

    const percentageOk = a.percentage !== undefined && a.percentage !== null && isValidPercentage(a.percentage);
    if (!percentageOk && !missing.includes('percentage')) issues.push(issue(INTEGRITY.INVALID_PERCENTAGE, a, `percentage=${String(a.percentage)}`));

    const countsOk = !missing.includes('totalQuestions') && !missing.includes('correctCount') && a.correctCount <= a.totalQuestions;
    if (!missing.includes('totalQuestions') && !missing.includes('correctCount') && a.correctCount > a.totalQuestions) {
      issues.push(issue(INTEGRITY.PERCENTAGE_MISMATCH, a, 'correctCount exceeds totalQuestions'));
    }
    if (percentageOk && countsOk && percentageToP(a.percentage) !== percentageToP(roundPercentage(a.correctCount, a.totalQuestions))) {
      issues.push(issue(INTEGRITY.PERCENTAGE_MISMATCH, a, `percentage=${a.percentage} counts=${a.correctCount}/${a.totalQuestions}`));
    }
    // The attempt's OWN snapshotted pass mark decides (never the current config).
    if (percentageOk && !missing.includes('passed') && !missing.includes('configSnapshot.passPercentage') && a.passed !== (a.percentage >= passMark)) {
      issues.push(issue(INTEGRITY.PASS_FLAG_MISMATCH, a, `passed=${a.passed} percentage=${a.percentage} passMark=${passMark}`));
    }
    if (!missing.includes('domain') && wantDomain !== null && idOf(a.domain) !== wantDomain) {
      issues.push(issue(INTEGRITY.ATTEMPT_DOMAIN_MISMATCH, a, 'attempt domain differs from the scored domain'));
    }

    // Level references matter for passing attempts (they are what contributes to a score).
    if (a.passed === true && !missing.includes('level') && !domainLevelIds.has(String(a.level))) {
      const other = referenced.get(String(a.level));
      if (other && idOf(other.domain) !== wantDomain) issues.push(issue(INTEGRITY.LEVEL_DOMAIN_MISMATCH, a, 'level belongs to another domain'));
      else issues.push(issue(INTEGRITY.LEVEL_MISSING, a, 'level record not found'));
    }
  }
  return issues.sort(compareIssues);
}

// ---------------- G. canonical strings and hashes ----------------

// Catalog identity of a domain: its id, active state and ALL its levels (id, levelNumber, isActive), sorted by
// levelNumber then id. Any level creation/deletion/(de)activation/renumbering or domain (de)activation changes it.
function canonicalCatalog(domainId, domain, levels) {
  const domainState = !domain ? 'x' : domain.isActive === true ? '1' : '0';
  const parts = [...levels].sort(byLevelNumberThenId).map((l) => `${String(l._id)}:${l.levelNumber}:${l.isActive === true ? 1 : 0}`);
  return `cat1|${idOf(domainId) ?? '-'}|${domainState}|${parts.join(',')}`;
}
const catalogHash = (domainId, domain, levels) => sha256(canonicalCatalog(domainId, domain, levels));

// Everything a score depends on. bestAttempts: [{ levelId, bestP, bestAttemptId }] (order irrelevant);
// issues: integrity issues (order irrelevant). Missing optional values are written as '-'.
function canonicalFingerprint({ rankingVersion, catalogHash: hash, bestAttempts = [], issues = [] }) {
  const bests = bestAttempts
    .map((b) => `${idOf(b.levelId) ?? '-'}:${Number.isInteger(b.bestP) ? b.bestP : '-'}:${idOf(b.bestAttemptId) ?? '-'}`)
    .sort();
  const problems = issues.map((i) => `${i.code}:${i.attemptId ?? '-'}:${i.levelId ?? '-'}:${i.detail ?? '-'}`).sort();
  return `fp1|v${rankingVersion}|${hash ?? '-'}|${bests.join(',')}|${problems.join(',')}`;
}
const inputFingerprint = (input) => sha256(canonicalFingerprint(input));

// ---------------- E. domain score ----------------

// Computes one candidate's score for ONE domain. Pure. Returns either
//   { ok: true,  integrity: { status: 'ok' }, qualifies, status, scoreE4, score, ... }  or
//   { ok: false, integrity: { status: 'needs-investigation', issues } }  - no score fields at all (no partial score).
// Both carry catalogHash and fingerprint so Stage 8B can detect changes and avoid needless writes.
function computeDomainScore({ domainId, domain, levels = [], referencedLevels = [], attempts = [] }, config = rankingConfig) {
  const hash = catalogHash(domainId, domain, levels);
  const issues = validateDomainInputs({ domainId, domain, levels, referencedLevels, attempts });
  if (issues.length) {
    return {
      ok: false,
      rankingVersion: config.rankingVersion,
      catalogHash: hash,
      fingerprint: inputFingerprint({ rankingVersion: config.rankingVersion, catalogHash: hash, issues }),
      integrity: { status: 'needs-investigation', issues },
    };
  }

  // Best passing attempt per level (levels of this domain only - validation guarantees every pass references one).
  const byLevel = new Map();
  for (const a of attempts) {
    const key = String(a.level);
    if (!byLevel.has(key)) byLevel.set(key, []);
    byLevel.get(key).push(a);
  }
  const best = new Map();
  for (const [levelId, list] of byLevel) {
    const b = selectBestPassingAttempt(list);
    if (b) best.set(levelId, b);
  }

  const progression = evaluateProgression(levels, best.keys()); // THE shared strict rule (no second implementation)
  const H = progression.highestConsecutiveClearedLevelNumber;
  const active = activeLevelPositions(levels, config);
  const k = active.length;
  const den = k > 0 ? denominatorFor(k) : 0;

  // Run levels are 1..H: they all exist and are active, so their positions equal their level numbers.
  let num = 0;
  const breakReason = { available: 'not-cleared', 'coming-soon': 'coming-soon', unavailable: 'unavailable' }[progression.nextLevel?.status] ?? null;
  const breakdown = active.map((l) => {
    const b = best.get(l.levelId) || null;
    const bestP = b ? percentageToP(b.percentage) : null;
    const counts = l.levelNumber <= H;
    if (counts) num += l.weightX2 * bestP;
    return {
      levelId: l.levelId,
      levelNumber: l.levelNumber,
      position: l.position,
      weightX2: l.weightX2,
      passed: Boolean(b),
      countsTowardScore: counts,
      blockedBy: b && !counts ? { levelNumber: H + 1, reason: breakReason } : null,
      bestP,
      bestAttemptId: b ? String(b._id) : null,
      attemptNumber: b?.attemptNumber ?? null,
      achievedAt: b ? new Date(timeOf(b.submittedAt)) : null,
    };
  });
  if (!Number.isSafeInteger(100 * num)) throw new RangeError('Domain score numerator exceeds the safe integer range');

  let status = SCORE_STATUS.QUALIFIED;
  if (domain.isActive !== true) status = SCORE_STATUS.DOMAIN_INACTIVE;
  else if (k === 0) status = SCORE_STATUS.NO_ACTIVE_LEVELS;
  else if (H < 1) status = SCORE_STATUS.NO_CLEARED_RUN;
  const qualifies = status === SCORE_STATUS.QUALIFIED;
  const scoreE4 = qualifies ? roundHalfUp(100 * num, den) : 0; // never divides when k = 0 (not qualifying)

  const bestAttempts = [...best].map(([levelId, b]) => ({ levelId, bestP: percentageToP(b.percentage), bestAttemptId: b._id }));
  const runTop = breakdown.find((l) => l.levelNumber === H);
  return {
    ok: true,
    rankingVersion: config.rankingVersion,
    catalogHash: hash,
    fingerprint: inputFingerprint({ rankingVersion: config.rankingVersion, catalogHash: hash, bestAttempts }),
    integrity: { status: 'ok', issues: [] },
    qualifies,
    status,
    scoreE4,
    score: qualifies ? scoreE4 / config.scoreScale : null,
    weightedNumerator: num,
    weightedDenominator: den,
    activeLevelCount: k,
    highestConsecutiveClearedLevelNumber: H,
    highestPassedLevelNumber: progression.highestPassedLevelNumber, // informational only
    highestClearedP: runTop ? runTop.bestP : null,
    nextLevel: progression.nextLevel,
    trackComplete: progression.trackComplete,
    catalogSnapshot: {
      domainActive: domain.isActive === true,
      levels: [...levels].sort(byLevelNumberThenId).map((l) => {
        const pos = active.find((a) => a.levelId === String(l._id));
        return { levelId: String(l._id), levelNumber: l.levelNumber, isActive: l.isActive === true, position: pos ? pos.position : null, weightX2: pos ? pos.weightX2 : null };
      }),
    },
    levels: breakdown,
  };
}

module.exports = {
  activeLevelPositions,
  denominatorFor,
  isValidPercentage,
  percentageToP,
  roundHalfUp,
  selectBestPassingAttempt,
  validateDomainInputs,
  canonicalCatalog,
  catalogHash,
  canonicalFingerprint,
  inputFingerprint,
  computeDomainScore,
  SCORE_STATUS,
  INTEGRITY,
};
