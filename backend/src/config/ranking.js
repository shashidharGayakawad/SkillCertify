// Domain-scoring configuration (Phase 8, Specification v3). Change values here only; scoring code reads them from here.
// rankingVersion identifies the METHODOLOGY: bump it only when the formula or its rules change. It is stored in every
// derived score record so stale records can be detected and recomputed. Catalog changes do NOT bump it (see catalogHash).
const rankingConfig = Object.freeze({
  rankingVersion: 1,
  scoreScale: 10000, // scores are stored as integers D_E4 = D × 10000 (four decimal places, exact comparisons)
  maxComputeRetries: 5, // verify-loop limit for persisting a score (used from Stage 8B)
  // Level weight by POSITION among the domain's active levels (1, 2, 3, ...), never by raw levelNumber.
  // w_r = 1 + 0.5(r − 1)  ⇒  2·w_r = r + 1, kept as an integer so all arithmetic stays exact.
  weightX2: (position) => position + 1,
});

module.exports = { rankingConfig };
