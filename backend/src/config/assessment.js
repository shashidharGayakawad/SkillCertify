// Central assessment settings. Change values here only; assessment code must read them from here.
// Each attempt stores a snapshot (see snapshotOf) so later changes never affect attempts already started.
const assessmentConfig = Object.freeze({
  passPercentage: 70,
  questionCount: 20,
  durationMinutes: 30,
  maxAttempts: null, // null = unlimited
  cooldownMinutes: 0,
  negativeMarking: false,
  randomizeQuestions: true,
  randomizeOptions: true,
});

// The subset of settings that governs a single attempt and must be frozen into it.
const SNAPSHOT_KEYS = ['passPercentage', 'questionCount', 'durationMinutes', 'negativeMarking', 'randomizeQuestions', 'randomizeOptions'];

const snapshotOf = (config = assessmentConfig) => Object.fromEntries(SNAPSHOT_KEYS.map((k) => [k, config[k]]));

module.exports = { assessmentConfig, snapshotOf, SNAPSHOT_KEYS };
