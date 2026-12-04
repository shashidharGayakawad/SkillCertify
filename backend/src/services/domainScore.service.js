// Phase 8B — persistence and computation of candidate domain scores (Specification v3).
// The mathematics live in rankingMath.js (Stage 8A) and are reused unchanged; this file only loads inputs,
// decides whether anything changed, and writes results safely.
//
// Write safety (no transactions on standalone MongoDB):
//  - Every pass reads the stored record (and its `revision`) BEFORE reading the inputs.
//  - Every write is ONE atomic statement conditioned on that revision (compare-and-set) and increments it.
//    A write can therefore only succeed if nobody wrote since this computation read the record, which implies its
//    inputs are at least as new as those behind every earlier successful write: results only move forward, on any
//    number of app instances, without relying on clocks.
//  - After a successful write the loop runs again as a verification pass; if inputs changed meanwhile it rewrites.
//  - A record is always a complete, self-consistent result (possibly lagging the live data), never a partial one.
const mongoose = require('mongoose');
const CandidateDomainScore = require('../models/CandidateDomainScore');
const AssessmentAttempt = require('../models/AssessmentAttempt');
const Domain = require('../models/Domain');
const Level = require('../models/Level');
const AppError = require('../utils/AppError');
const { rankingConfig } = require('../config/ranking');
const { computeDomainScore } = require('./rankingMath');

const { INTEGRITY_ISSUE_LIMIT } = CandidateDomainScore;
const FINALIZED = ['submitted', 'expired'];
const CALLER_REASONS = ['attempt-passed', 'recovery', 'rebuild'];

// Strict projection: everything computeDomainScore needs (including integrity checks), never questions or answers.
const ATTEMPT_FIELDS = '_id domain level status passed percentage correctCount totalQuestions submittedAt configSnapshot.passPercentage attemptNumber';
const LEVEL_FIELDS = 'domain levelNumber isActive';

const HEX24 = /^[0-9a-fA-F]{24}$/;
function toObjectId(value, label) {
  const s = value === null || value === undefined ? '' : String(value);
  if (!HEX24.test(s)) throw new AppError(`Invalid ${label}`, 400);
  return new mongoose.Types.ObjectId(s);
}
const isHexId = (v) => v !== null && v !== undefined && HEX24.test(String(v));

// ---------------- loading ----------------
// Attempts are loaded LEAN so missing fields stay missing (hydrated documents would fill schema defaults such as
// percentage 0 / passed false and hide MISSING_FIELD problems). Levels and domains are loaded HYDRATED so a missing
// isActive gets its schema default, exactly as the progression engine sees it.

const plainLevel = (l) => ({ _id: l._id, levelNumber: l.levelNumber, isActive: l.isActive, domain: l.domain });

// Levels referenced by PASSING attempts but not part of their domain's level list (tells LEVEL_MISSING apart from
// LEVEL_DOMAIN_MISMATCH). Normally empty, so the extra query is normally skipped.
async function loadReferencedLevels(attempts, knownLevelIds) {
  const unknown = [...new Set(attempts.filter((a) => a.passed === true && isHexId(a.level) && !knownLevelIds.has(String(a.level))).map((a) => String(a.level)))];
  if (!unknown.length) return [];
  return (await Level.find({ _id: { $in: unknown } }).select(LEVEL_FIELDS)).map(plainLevel);
}

function groupBy(list, keyOf) {
  const map = new Map();
  for (const item of list) {
    const key = keyOf(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

// Builds computeDomainScore input for every requested domain from already-loaded collections.
function assembleInputs(domainIds, domains, levels, attempts, referencedLevels) {
  const domainById = new Map(domains.map((d) => [String(d._id), { _id: d._id, isActive: d.isActive }]));
  const levelsByDomain = groupBy(levels.map(plainLevel), (l) => String(l.domain));
  const attemptsByDomain = groupBy(attempts, (a) => String(a.domain));
  const out = new Map();
  for (const id of domainIds) {
    const key = String(id);
    out.set(key, {
      domainId: key,
      domain: domainById.get(key) || null,
      levels: levelsByDomain.get(key) || [],
      referencedLevels,
      attempts: attemptsByDomain.get(key) || [],
    });
  }
  return out;
}

async function loadCollections(userId, domainIds, preloadedAttempts) {
  const [domains, levels, attempts] = await Promise.all([
    Domain.find({ _id: { $in: domainIds } }).select('isActive'),
    Level.find({ domain: { $in: domainIds } }).select(LEVEL_FIELDS),
    preloadedAttempts || AssessmentAttempt.find({ user: userId, domain: { $in: domainIds } }).select(ATTEMPT_FIELDS).lean(),
  ]);
  const referencedLevels = await loadReferencedLevels(attempts, new Set(levels.map((l) => String(l._id))));
  return assembleInputs(domainIds, domains, levels, attempts, referencedLevels);
}

// Inputs for one candidate and the given domains (3 queries for any number of domains, +1 in the rare case above).
async function loadDomainInputs(userId, domainIds) {
  const user = toObjectId(userId, 'user id');
  const ids = domainIds.map((d) => toObjectId(d, 'domain id'));
  return loadCollections(user, ids);
}

// ---------------- pure helpers ----------------

const hasFinalizedPass = (attempts) => attempts.some((a) => a.passed === true && FINALIZED.includes(a.status));

// Maps a successful Stage 8A result to the stored "last valid result" fields. Non-qualifying -> scoreE4 null.
function toScoreFields(result) {
  return {
    rankingVersion: result.rankingVersion,
    catalogHash: result.catalogHash,
    fingerprint: result.fingerprint,
    status: result.status,
    qualifies: result.qualifies,
    scoreE4: result.qualifies ? result.scoreE4 : null,
    weightedNumerator: result.weightedNumerator,
    weightedDenominator: result.weightedDenominator,
    activeLevelCount: result.activeLevelCount,
    highestConsecutiveClearedLevelNumber: result.highestConsecutiveClearedLevelNumber,
    highestPassedLevelNumber: result.highestPassedLevelNumber,
    highestClearedP: result.highestClearedP,
    nextLevel: result.nextLevel ? { levelNumber: result.nextLevel.levelNumber, status: result.nextLevel.status } : null,
    trackComplete: result.trackComplete,
    catalogSnapshot: {
      domainActive: result.catalogSnapshot.domainActive,
      levels: result.catalogSnapshot.levels.map((l) => ({ level: l.levelId, levelNumber: l.levelNumber, isActive: l.isActive })),
    },
    levels: result.levels.map((l) => ({
      level: l.levelId,
      levelNumber: l.levelNumber,
      position: l.position,
      weightX2: l.weightX2,
      passed: l.passed,
      countsTowardScore: l.countsTowardScore,
      blockedBy: l.blockedBy,
      bestP: l.bestP,
      bestAttempt: l.bestAttemptId,
      attemptNumber: l.attemptNumber,
      achievedAt: l.achievedAt,
    })),
  };
}

const isFlagged = (record) => record?.integrity?.status === 'needs-investigation';

// Why a valid result is being written, judged against the previous record.
function changeReason(base, result, callerReason = 'recovery') {
  if (isFlagged(base)) return 'integrity-resolved';
  if (!base || !base.validComputedAt) return 'initial';
  if (base.rankingVersion !== result.rankingVersion) return 'version-changed';
  if (base.catalogHash !== result.catalogHash) return 'catalog-changed';
  return callerReason;
}

// The stored valid result still matches these inputs and nothing is under review: nothing to write.
const isUnchanged = (base, result) =>
  Boolean(base) && Boolean(base.validComputedAt) && !isFlagged(base) &&
  base.rankingVersion === result.rankingVersion && base.catalogHash === result.catalogHash && base.fingerprint === result.fingerprint;

// The record already describes exactly this integrity problem: nothing to write or log.
const isSameProblem = (base, result) => isFlagged(base) && base.integrity.inputFingerprint === result.fingerprint;

// May a stored score be used as a current, trustworthy value? (For later stages: APIs and recruitment.)
// Always judged against the frozen production ranking configuration.
function isRecordUsable(record, liveCatalogHash) {
  return Boolean(record) && !isFlagged(record) && Boolean(record.validComputedAt) &&
    record.rankingVersion === rankingConfig.rankingVersion && record.catalogHash === liveCatalogHash;
}

// ---------------- writes (each a single atomic statement) ----------------

// Insert when there is no record yet (the unique index settles races), otherwise compare-and-set on revision.
// Returns true if this write took effect.
async function casWrite(userId, domainId, base, fields) {
  if (!base) {
    try {
      await CandidateDomainScore.create({ user: userId, domain: domainId, ...fields, revision: 1 });
      return true;
    } catch (err) {
      if (err.code === 11000) return false; // another computation created it first
      throw err;
    }
  }
  const res = await CandidateDomainScore.updateOne({ _id: base._id, revision: base.revision }, { $set: fields, $inc: { revision: 1 } }, { runValidators: true });
  return res.matchedCount === 1;
}

function validFields(base, result, reason, now) {
  return {
    ...toScoreFields(result),
    validComputedAt: now,
    lastChange: {
      reason: changeReason(base, result, reason),
      previousScoreE4: base?.scoreE4 ?? null,
      previousStatus: base?.status ?? null,
      previousCatalogHash: base?.catalogHash ?? null,
      previousRankingVersion: base?.rankingVersion ?? null,
      at: now,
    },
    integrity: {
      status: 'ok',
      issues: [],
      issueCount: 0,
      inputFingerprint: null,
      since: null,
      detectedAt: null,
      resolvedAt: isFlagged(base) ? now : base?.integrity?.resolvedAt ?? null,
    },
  };
}

// Integrity writes touch ONLY the integrity sub-document: the last valid score is preserved byte for byte.
function integrityFields(base, result, now) {
  const { issues } = result.integrity;
  return {
    integrity: {
      status: 'needs-investigation',
      issues: issues.slice(0, INTEGRITY_ISSUE_LIMIT).map((i) => ({ code: i.code, attemptId: i.attemptId, levelId: i.levelId, detail: i.detail })),
      issueCount: issues.length,
      inputFingerprint: result.fingerprint,
      since: isFlagged(base) ? base.integrity.since : now,
      detectedAt: now,
      resolvedAt: base?.integrity?.resolvedAt ?? null,
    },
  };
}

// Logs IDs and issue codes only (no names, emails, answers or scores).
function logIntegrity(userId, domainId, result) {
  const codes = [...new Set(result.integrity.issues.map((i) => i.code))].sort();
  console.error(JSON.stringify({ event: 'domain-score-integrity', userId: String(userId), domainId: String(domainId), codes, issueCount: result.integrity.issues.length }));
}

// ---------------- refresh ----------------

function testHookOf(options) {
  if (!options.onInputsLoaded) return null;
  if (process.env.NODE_ENV !== 'test') throw new Error('onInputsLoaded is a test-only option');
  return options.onInputsLoaded;
}

// The frozen ranking configuration, always, outside tests. Tests may pass options.config (e.g. a different
// rankingVersion); anywhere else that option is refused instead of silently changing how scores are computed.
function configOf(options) {
  if (options.config === undefined) return rankingConfig;
  if (process.env.NODE_ENV !== 'test') throw new Error('config is a test-only option');
  return options.config;
}

// Recompute and (if needed) store one candidate's score for one domain. Idempotent.
// Returns { state, result, record }:
//   current             stored valid result already matches the inputs (no write)
//   created / updated   a valid result was written and verified
//   needs-investigation invalid source data; last valid score preserved (record holds the issues)
//   not-applicable      no record and no finalized passing attempt (nothing to store)
//   contended           could not write a verified result within maxComputeRetries (logged; next refresh heals)
// Throws only on unexpected errors (e.g. database unavailable); later stages wrap it best-effort.
async function refreshDomainScore(userId, domainId, options = {}) {
  const user = toObjectId(userId, 'user id');
  const domain = toObjectId(domainId, 'domain id');
  const reason = options.reason ?? 'recovery';
  if (!CALLER_REASONS.includes(reason)) throw new Error(`Unknown refresh reason: ${reason}`);
  const hook = testHookOf(options);
  const config = configOf(options);
  const maxWrites = config.maxComputeRetries;

  let writes = 0;
  let wroteState = null;
  let result = null;
  // Up to maxWrites write attempts; one extra pass so the last successful write is still verified.
  for (let pass = 1; pass <= maxWrites + 1; pass++) {
    const base = await CandidateDomainScore.findOne({ user, domain }).lean(); // record FIRST ...
    const inputs = (await loadCollections(user, [domain])).get(String(domain)); // ... then inputs
    if (hook) await hook({ pass, base, inputs, userId: user, domainId: domain });
    result = computeDomainScore(inputs, config);

    if (result.ok) {
      if (!base && !hasFinalizedPass(inputs.attempts)) return { state: 'not-applicable', result, record: null };
      if (isUnchanged(base, result)) return { state: wroteState ?? 'current', result, record: base };
    } else if (isSameProblem(base, result)) {
      return { state: 'needs-investigation', result, record: base };
    }

    if (writes >= maxWrites) break; // out of write attempts and the stored record is not verified-current
    writes += 1;
    const now = new Date();
    const fields = result.ok ? validFields(base, result, reason, now) : integrityFields(base, result, now);
    if (await casWrite(user, domain, base, fields)) {
      wroteState = result.ok ? (base ? 'updated' : 'created') : 'needs-investigation';
      if (!result.ok) logIntegrity(user, domain, result);
    }
    // Next pass: verification after a successful write, or a fresh retry after losing a race.
  }
  console.error(JSON.stringify({ event: 'domain-score-contended', userId: String(user), domainId: String(domain), writeAttempts: writes }));
  return { state: 'contended', result, record: null };
}

// Refresh every domain of a candidate. Detection is batched (4 queries in total, +1 rare); any domain that needs a
// write is handed to refreshDomainScore, which re-reads its own record and inputs, so batch data is never written.
async function refreshCandidateScores(userId, options = {}) {
  const user = toObjectId(userId, 'user id');
  const config = configOf(options);
  const records = await CandidateDomainScore.find({ user }).lean(); // Q1: records first
  const attempts = await AssessmentAttempt.find({ user }).select(ATTEMPT_FIELDS).lean(); // Q2
  const domainIds = [...new Set([...attempts.map((a) => a.domain), ...records.map((r) => r.domain)].filter(isHexId).map(String))]
    .sort()
    .map((id) => new mongoose.Types.ObjectId(id));
  if (!domainIds.length) return [];

  const inputsByDomain = await loadCollections(user, domainIds, attempts); // Q3 + Q4 (+ rare Q5)
  const recordByDomain = new Map(records.map((r) => [String(r.domain), r]));
  const out = [];
  for (const domainId of domainIds) {
    const key = String(domainId);
    const inputs = inputsByDomain.get(key);
    const base = recordByDomain.get(key) || null;
    const result = computeDomainScore(inputs, config);
    if (result.ok && !base && !hasFinalizedPass(inputs.attempts)) out.push({ domainId: key, state: 'not-applicable', result, record: null });
    else if (result.ok && isUnchanged(base, result)) out.push({ domainId: key, state: 'current', result, record: base });
    else if (!result.ok && isSameProblem(base, result)) out.push({ domainId: key, state: 'needs-investigation', result, record: base });
    else out.push({ domainId: key, ...(await refreshDomainScore(user, domainId, options)) });
  }
  return out;
}

// ---------------- Stage 8C: assessment lifecycle hook and dry-run preview ----------------

// Best-effort refresh after a passing assessment is finalized (called from onPassed). Ranking is derived data: this
// never throws, so it can never fail or roll back a finalized assessment, its progress or its certificate. Failures
// are logged with enough context to investigate; full rebuilds and the candidate's own reads recover them later.
async function updateDomainScoreSafely(userId, domainId, context = {}) {
  try {
    return await refreshDomainScore(userId, domainId, { reason: 'attempt-passed' });
  } catch (err) {
    console.error(JSON.stringify({
      event: 'domain-score-refresh-failed',
      userId: String(userId),
      domainId: String(domainId),
      attemptId: context.attemptId ? String(context.attemptId) : null,
      error: `${err.name}: ${err.message}`,
    }));
    return { state: 'failed', result: null, record: null };
  }
}

// Read-only: what refreshDomainScore would do now, using the same decision rules. Never writes (used by dry runs).
// States: current | not-applicable | needs-investigation (same problem already recorded) | would-create |
// would-update | would-flag (an integrity write would happen).
async function previewDomainScore(userId, domainId) {
  const user = toObjectId(userId, 'user id');
  const domain = toObjectId(domainId, 'domain id');
  const base = await CandidateDomainScore.findOne({ user, domain }).lean();
  const inputs = (await loadCollections(user, [domain])).get(String(domain));
  const result = computeDomainScore(inputs, rankingConfig);
  let state;
  if (result.ok) {
    if (!base && !hasFinalizedPass(inputs.attempts)) state = 'not-applicable';
    else if (isUnchanged(base, result)) state = 'current';
    else state = base ? 'would-update' : 'would-create';
  } else {
    state = isSameProblem(base, result) ? 'needs-investigation' : 'would-flag';
  }
  return { state, result, record: base };
}

module.exports = {
  refreshDomainScore,
  refreshCandidateScores,
  updateDomainScoreSafely,
  previewDomainScore,
  loadDomainInputs,
  toScoreFields,
  changeReason,
  isRecordUsable,
  ATTEMPT_FIELDS,
};
