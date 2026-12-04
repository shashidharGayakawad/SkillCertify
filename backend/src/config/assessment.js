// Central assessment settings. Change values here only; assessment code must read them from here.
// Each attempt stores a snapshot (see snapshotOf) so later changes never affect attempts already started.
const assessmentConfig = Object.freeze({
  passPercentage: 70,
  questionCount: 20,
  durationMinutes: 30,
  maxAttempts: null, // null = unlimited
  // Stage 8H (answer-integrity protection):
  cooldownMinutes: 60, // per candidate and level, after ANY finalized attempt (passed or failed, submitted or expired)
  minBankSize: 60, // active questions a level needs before it can be assessed (aim for 100+)
  // Share of each attempt per difficulty; also the share of minBankSize each difficulty must hold (60 -> 18/30/12).
  // null = no stratification (uniform selection; used by tests and older behaviour).
  difficultyMix: Object.freeze({ easy: 0.3, medium: 0.5, hard: 0.2 }),
  negativeMarking: false,
  randomizeQuestions: true,
  randomizeOptions: true,
});

// The subset of settings that governs a single attempt and must be frozen into it.
const SNAPSHOT_KEYS = ['passPercentage', 'questionCount', 'durationMinutes', 'negativeMarking', 'randomizeQuestions', 'randomizeOptions'];

const snapshotOf = (config = assessmentConfig) => Object.fromEntries(SNAPSHOT_KEYS.map((k) => [k, config[k]]));

module.exports = { assessmentConfig, snapshotOf, SNAPSHOT_KEYS };
