const mongoose = require('mongoose');

const { ObjectId } = mongoose.Schema.Types;

// Phase 8B: a candidate's DERIVED score for one domain (Specification v3). Rebuildable at any time from the
// candidate's attempts plus the live catalog; never deleted. Written only by domainScore.service.js, always with a
// single atomic compare-and-set update on `revision`, so a record is never partially written.
//
// Two independent parts:
//  - "last valid result": written ONLY by a successful computation. An integrity failure never touches it.
//  - "integrity": written by computations that found invalid source data; cleared by the next successful one.
const SCORE_STATUSES = ['qualified', 'no-cleared-run', 'domain-inactive', 'no-active-levels'];
const CHANGE_REASONS = ['initial', 'attempt-passed', 'recovery', 'catalog-changed', 'version-changed', 'rebuild', 'integrity-resolved'];
const INTEGRITY_STATUSES = ['ok', 'needs-investigation'];
const INTEGRITY_ISSUE_LIMIT = 50; // stored issues are capped; integrity.issueCount keeps the full number
const HEX64 = /^[0-9a-f]{64}$/;

const isIntOrNull = (v) => v === null || v === undefined || Number.isInteger(v);
const intOrNull = (extra = {}) => ({ type: Number, default: null, validate: { validator: isIntOrNull, message: '{PATH} must be an integer' }, ...extra });
const hashOrNull = { type: String, default: null, match: [HEX64, '{PATH} must be a SHA-256 hex digest'] };

const levelBreakdownSchema = new mongoose.Schema(
  {
    level: { type: ObjectId, ref: 'Level', required: true },
    levelNumber: { type: Number, required: true, min: 1 },
    position: { type: Number, required: true, min: 1 },
    weightX2: { type: Number, required: true, min: 2 },
    passed: { type: Boolean, required: true },
    countsTowardScore: { type: Boolean, required: true },
    blockedBy: { type: new mongoose.Schema({ levelNumber: Number, reason: String }, { _id: false }), default: null },
    bestP: intOrNull({ min: 0, max: 10000 }),
    bestAttempt: { type: ObjectId, ref: 'AssessmentAttempt', default: null },
    attemptNumber: intOrNull({ min: 1 }),
    achievedAt: { type: Date, default: null },
  },
  { _id: false }
);

const catalogLevelSchema = new mongoose.Schema(
  { level: { type: ObjectId, ref: 'Level', required: true }, levelNumber: { type: Number, required: true }, isActive: { type: Boolean, required: true } },
  { _id: false }
);

// Ids are kept as strings: an issue may describe a malformed reference that is not a valid ObjectId.
const issueSchema = new mongoose.Schema(
  { code: { type: String, required: true }, attemptId: { type: String, default: null }, levelId: { type: String, default: null }, detail: { type: String, default: '' } },
  { _id: false }
);

const integritySchema = new mongoose.Schema(
  {
    status: { type: String, enum: INTEGRITY_STATUSES, default: 'ok' },
    issues: {
      type: [issueSchema],
      default: [],
      validate: { validator: (v) => v.length <= INTEGRITY_ISSUE_LIMIT, message: `At most ${INTEGRITY_ISSUE_LIMIT} issues are stored` },
    },
    issueCount: { type: Number, default: 0, min: 0 },
    inputFingerprint: hashOrNull, // identifies the current problem set; null when status is 'ok'
    since: { type: Date, default: null }, // first detection; kept while the record stays flagged
    detectedAt: { type: Date, default: null }, // most recent change of the issue list
    resolvedAt: { type: Date, default: null },
  },
  { _id: false }
);

const lastChangeSchema = new mongoose.Schema(
  {
    reason: { type: String, enum: CHANGE_REASONS, required: true },
    previousScoreE4: { type: Number, default: null },
    previousStatus: { type: String, default: null },
    previousCatalogHash: { type: String, default: null },
    previousRankingVersion: { type: Number, default: null },
    at: { type: Date, required: true },
  },
  { _id: false }
);

const candidateDomainScoreSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, immutable: true },
    domain: { type: ObjectId, ref: 'Domain', required: true, immutable: true },

    // ---- last valid result (null until the first successful computation) ----
    rankingVersion: intOrNull({ min: 0 }),
    catalogHash: hashOrNull,
    fingerprint: hashOrNull, // score fingerprint: version + catalog + best pass per level
    status: { type: String, enum: [...SCORE_STATUSES, null], default: null },
    qualifies: { type: Boolean, default: false },
    scoreE4: intOrNull({ min: 0, max: 1000000 }), // null whenever qualifies is false (never a misleading 0)
    weightedNumerator: intOrNull({ min: 0 }),
    weightedDenominator: intOrNull({ min: 0 }),
    activeLevelCount: intOrNull({ min: 0 }),
    highestConsecutiveClearedLevelNumber: intOrNull({ min: 0 }), // controls progression and score contribution
    highestPassedLevelNumber: intOrNull({ min: 0 }), // informational only
    highestClearedP: intOrNull({ min: 0, max: 10000 }),
    nextLevel: { type: new mongoose.Schema({ levelNumber: Number, status: String }, { _id: false }), default: null },
    trackComplete: { type: Boolean, default: null },
    catalogSnapshot: {
      type: new mongoose.Schema({ domainActive: { type: Boolean, required: true }, levels: { type: [catalogLevelSchema], default: [] } }, { _id: false }),
      default: null,
    },
    levels: { type: [levelBreakdownSchema], default: [] },
    validComputedAt: { type: Date, default: null },
    lastChange: { type: lastChangeSchema, default: null },

    // ---- integrity (separate from the score) ----
    integrity: { type: integritySchema, default: () => ({}) },

    // ---- concurrency: compare-and-set token, incremented by every write ----
    revision: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

candidateDomainScoreSchema.index({ user: 1, domain: 1 }, { unique: true });
candidateDomainScoreSchema.index({ domain: 1, rankingVersion: 1, catalogHash: 1 }); // stale-record lookup (rebuilds)

// Applies to create()/save(); updateOne() writes come from the service's mapper, which follows the same rule.
candidateDomainScoreSchema.pre('validate', function scoreRules() {
  if (this.qualifies && this.scoreE4 === null) this.invalidate('scoreE4', 'A qualifying record needs a score');
  if (!this.qualifies && this.scoreE4 !== null) this.invalidate('scoreE4', 'A non-qualifying record must not carry a score');
});

module.exports = mongoose.model('CandidateDomainScore', candidateDomainScoreSchema);
module.exports.SCORE_STATUSES = SCORE_STATUSES;
module.exports.CHANGE_REASONS = CHANGE_REASONS;
module.exports.INTEGRITY_ISSUE_LIMIT = INTEGRITY_ISSUE_LIMIT;
