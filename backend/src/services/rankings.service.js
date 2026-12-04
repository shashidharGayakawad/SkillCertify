// Stage 8D — read-only candidate ranking APIs (own domain scores + public methodology).
// No scoring happens here: every number comes from domainScore.service (8B/8C), which reuses the frozen 8A maths.
// Reads first refresh the candidate's own scores (healing missing/stale records); if a refresh fails, the stored
// result is still returned and marked honestly instead of failing the request.
//
// Stable values (also published by the methodology endpoint):
//   status      qualified | no-cleared-run | domain-inactive | no-active-levels | not-started | pending
//   scoreState  current (verified against live data in this request) | under-review (integrity problem; last valid
//               numbers shown) | stale (refresh failed or was contended; stored numbers may be outdated)
const Domain = require('../models/Domain');
const Level = require('../models/Level');
const Enrollment = require('../models/CandidateDomainEnrollment');
const CandidateDomainScore = require('../models/CandidateDomainScore');
const domainScores = require('./domainScore.service'); // through the module object (mockable in tests)
const { computeDomainScore } = require('./rankingMath');
const { rankingConfig } = require('../config/ranking');
const AppError = require('../utils/AppError');
const { assertObjectId } = require('../utils/catalogValidators');

const STATUSES = ['qualified', 'no-cleared-run', 'domain-inactive', 'no-active-levels', 'not-started', 'pending'];
const SCORE_STATES = ['current', 'under-review', 'stale'];
const REFRESHED = ['current', 'created', 'updated'];
const NOT_FOUND = 'Domain score not found';

const logReadFailure = (userId, domainId, err) =>
  console.error(JSON.stringify({ event: 'domain-score-read-refresh-failed', userId: String(userId), domainId: domainId ? String(domainId) : null, error: `${err.name}: ${err.message}` }));

// ---------------- outcome -> view ----------------
// A "view" is { src, status, scoreState }: src holds record-shaped fields (a stored record, or toScoreFields(8A
// result) for scores that are computed but not stored), or null when there is nothing valid to show.

const isFlagged = (record) => record?.integrity?.status === 'needs-investigation';
const hasValid = (record) => Boolean(record?.validComputedAt);
// An 8A result for a candidate with no passing attempt: 'no-cleared-run' is shown as 'not-started'.
const notStartedStatus = (status) => (status === 'no-cleared-run' ? 'not-started' : status);

function viewOf(state, record, result) {
  if (REFRESHED.includes(state) && hasValid(record)) return { src: record, status: record.status, scoreState: 'current' };
  if (state === 'not-applicable') {
    const src = domainScores.toScoreFields(result);
    return { src, status: notStartedStatus(src.status), scoreState: 'current' };
  }
  // needs-investigation, contended or a failed refresh: only the stored record can be shown, never labelled current.
  const scoreState = state === 'needs-investigation' || isFlagged(record) ? 'under-review' : 'stale';
  return hasValid(record) ? { src: record, status: record.status, scoreState } : { src: null, status: 'pending', scoreState };
}

// ---------------- response mappers (explicit whitelists) ----------------

const scoreOf = (src) => (src && src.qualifies && Number.isInteger(src.scoreE4) ? src.scoreE4 / rankingConfig.scoreScale : null);
const isoOrNull = (d) => (d ? new Date(d).toISOString() : null);

function toSummary(domainId, domain, enrolled, view) {
  const s = view.src;
  return {
    domainId: String(domainId),
    domainName: domain?.name ?? null,
    domainSlug: domain?.slug ?? null,
    domainActive: domain?.isActive === true,
    enrolled,
    status: view.status,
    scoreState: view.scoreState,
    qualifies: Boolean(s?.qualifies),
    score: scoreOf(s),
    highestConsecutiveClearedLevelNumber: s?.highestConsecutiveClearedLevelNumber ?? null,
    highestPassedLevelNumber: s?.highestPassedLevelNumber ?? null,
    activeLevelCount: s?.activeLevelCount ?? null,
    nextLevel: s?.nextLevel ? { levelNumber: s.nextLevel.levelNumber, status: s.nextLevel.status } : null,
    trackComplete: Boolean(s?.trackComplete),
    calculatedAt: isoOrNull(s?.validComputedAt),
  };
}

function toDetail(domainId, domain, enrolled, view, levelNames) {
  const s = view.src;
  const lastChange = s?.lastChange
    ? {
      reason: s.lastChange.reason,
      previousScore: Number.isInteger(s.lastChange.previousScoreE4) ? s.lastChange.previousScoreE4 / rankingConfig.scoreScale : null,
      at: isoOrNull(s.lastChange.at),
    }
    : null;
  return {
    ...toSummary(domainId, domain, enrolled, view),
    rankingVersion: s?.rankingVersion ?? null,
    calculation: s
      ? {
        numerator: s.weightedNumerator,
        denominator: s.weightedDenominator,
        activeLevelCount: s.activeLevelCount,
        formula: 'Σ(w·S) over the consecutive cleared levels ÷ Σ(w) over all active levels',
      }
      : null,
    levels: (s?.levels || []).map((l) => ({
      levelId: String(l.level),
      levelNumber: l.levelNumber,
      levelName: levelNames.get(String(l.level)) ?? null,
      position: l.position,
      weight: l.weightX2 / 2,
      passed: l.passed,
      countsTowardScore: l.countsTowardScore,
      blockedBy: l.blockedBy ? { levelNumber: l.blockedBy.levelNumber, reason: l.blockedBy.reason } : null,
      bestPercentage: Number.isInteger(l.bestP) ? l.bestP / 100 : null,
      attemptNumber: l.attemptNumber ?? null,
      achievedAt: isoOrNull(l.achievedAt),
    })),
    lastChange,
  };
}

// Deterministic: by domain name (missing names last), then id.
const byName = (a, b) =>
  (a.domainName === null) - (b.domainName === null) || String(a.domainName).localeCompare(String(b.domainName)) || a.domainId.localeCompare(b.domainId);

// ---------------- GET /api/rankings/me ----------------
// Domains: enrolled + discovered from attempts + existing score records. refreshCandidateScores refreshes the
// latter two (batched; writes only what changed); enrolled-only domains are computed read-only (nothing to store).
async function getMyScores(userId) {
  const enrollments = await Enrollment.find({ user: userId }).select('domain').lean();
  const enrolled = new Set(enrollments.map((e) => String(e.domain)));
  const outcomes = new Map(); // domainId -> { state, result, record }

  let refreshFailed = false;
  try {
    for (const o of await domainScores.refreshCandidateScores(userId)) outcomes.set(o.domainId, o);
  } catch (err) {
    refreshFailed = true;
    logReadFailure(userId, null, err);
    for (const r of await CandidateDomainScore.find({ user: userId }).lean()) outcomes.set(String(r.domain), { domainId: String(r.domain), state: 'failed', result: null, record: r });
  }
  // contended: nothing new was stored; show what is stored (one query for all of them).
  const contended = [...outcomes.values()].filter((o) => o.state === 'contended').map((o) => o.domainId);
  if (contended.length) {
    for (const r of await CandidateDomainScore.find({ user: userId, domain: { $in: contended } }).lean()) outcomes.get(String(r.domain)).record = r;
  }

  const listedIds = [...new Set([...enrolled, ...[...outcomes.values()].filter((o) => o.state !== 'not-applicable' || enrolled.has(o.domainId)).map((o) => o.domainId)])];
  const domains = new Map((await Domain.find({ _id: { $in: listedIds } }).select('name slug isActive').lean()).map((d) => [String(d._id), d]));

  // Enrolled domains with no attempts and no record: computed read-only so the item still shows levels/next step.
  const enrolledOnly = [...enrolled].filter((id) => !outcomes.has(id) && domains.has(id)); // enrollments to deleted domains are skipped
  if (enrolledOnly.length) {
    if (refreshFailed) {
      for (const id of enrolledOnly) outcomes.set(id, { domainId: id, state: 'failed', result: null, record: null });
    } else {
      try {
        const inputs = await domainScores.loadDomainInputs(userId, enrolledOnly);
        for (const id of enrolledOnly) {
          const result = computeDomainScore(inputs.get(id));
          outcomes.set(id, result.ok ? { domainId: id, state: 'not-applicable', result, record: null } : { domainId: id, state: 'failed', result: null, record: null });
        }
      } catch (err) {
        logReadFailure(userId, null, err);
        for (const id of enrolledOnly) outcomes.set(id, { domainId: id, state: 'failed', result: null, record: null });
      }
    }
  }

  const items = [];
  for (const id of listedIds) {
    const o = outcomes.get(id);
    if (!o) continue; // enrollment whose domain no longer exists
    items.push(toSummary(id, domains.get(id), enrolled.has(id), viewOf(o.state, o.record, o.result)));
  }
  return { rankingVersion: rankingConfig.rankingVersion, domains: items.sort(byName) };
}

// ---------------- GET /api/rankings/me/domains/:domainId ----------------
// Visible if the candidate is enrolled or has a score record. Unknown and unrelated domains look the same (404).
async function getMyDomainScore(userId, domainId) {
  assertObjectId(domainId, 'domain id');
  const domain = await Domain.findById(domainId).select('name slug isActive').lean();
  if (!domain) throw new AppError(NOT_FOUND, 404);
  const enrolled = Boolean(await Enrollment.exists({ user: userId, domain: domainId }));

  let outcome;
  try {
    outcome = await domainScores.refreshDomainScore(userId, domainId);
  } catch (err) {
    logReadFailure(userId, domainId, err);
    outcome = { state: 'failed', result: null, record: null };
  }
  let { record } = outcome;
  if (outcome.state === 'failed' || outcome.state === 'contended') record = await CandidateDomainScore.findOne({ user: userId, domain: domainId }).lean();
  const visible = enrolled || Boolean(record) || REFRESHED.includes(outcome.state);
  if (!visible) throw new AppError(NOT_FOUND, 404);

  const levelNames = new Map((await Level.find({ domain: domainId }).select('name').lean()).map((l) => [String(l._id), l.name]));
  return toDetail(domainId, domain, enrolled, viewOf(outcome.state, record, outcome.result), levelNames);
}

// ---------------- GET /api/rankings/methodology (public) ----------------
// Derived from the frozen ranking configuration (weights are produced by the same weightX2 used for scoring).
function getMethodology() {
  const c = rankingConfig;
  return {
    rankingVersion: c.rankingVersion,
    scoreScale: c.scoreScale,
    decimals: Math.round(Math.log10(c.scoreScale)),
    levelOrdering: 'Active levels of a domain are sorted by level number and numbered 1, 2, 3, … by position; inactive levels are skipped.',
    levelWeight: {
      formula: 'w = 1 + 0.5 × (position − 1)',
      examples: [1, 2, 3, 4, 5].map((position) => ({ position, weight: c.weightX2(position) / 2 })),
    },
    levelScore: 'The best percentage among your finalized passing attempts at that level (ties: the earliest). Failed attempts never lower it; retakes can raise it.',
    progression: 'Only levels 1…N cleared consecutively count: a missing, inactive or uncleared level stops the run, and passes above it do not count.',
    domainScore: 'Σ(w × S) over the counted levels ÷ Σ(w) over all active levels of the domain (0–100).',
    qualification: 'The domain is active, has at least one active level, and at least one level is cleared consecutively from Level 1.',
    inactive: 'Inactive levels count in neither part of the formula; inactive domains do not qualify.',
    versioning: 'Scores are recalculated when the scoring method version or the domain’s level structure changes.',
    rounding: `Integer arithmetic, rounded half-up to ${Math.round(Math.log10(c.scoreScale))} decimal places.`,
    statuses: {
      status: STATUSES,
      scoreState: SCORE_STATES,
      nextLevelStatus: ['available', 'coming-soon', 'unavailable'],
    },
  };
}

module.exports = { getMyScores, getMyDomainScore, getMethodology, STATUSES, SCORE_STATES };
