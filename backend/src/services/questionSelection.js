// Stage 8H — pure question-selection rules (no database). Used by assessment start.
//  - Difficulty-stratified attempts: each attempt holds a fixed number of easy/medium/hard questions.
//  - Bank readiness: at least minBankSize active questions, and each difficulty holds at least its share of
//    minBankSize and at least its per-attempt quota. Strict: a short difficulty is never backfilled from another.
//  - Unseen-first: questions this candidate has never been given at this level come first (randomly); only when
//    those run out are seen questions reused, least-recently-seen first (random among equal times).
const { shuffle } = require('../utils/random');

const DIFFICULTIES = Object.freeze(['easy', 'medium', 'hard']);
const DEFAULT_DIFFICULTY = 'medium'; // the Question schema default

const difficultyOf = (q) => (DIFFICULTIES.includes(q.difficulty) ? q.difficulty : DEFAULT_DIFFICULTY);

// Splits `count` by the mix with the largest-remainder method: integers, sum exactly `count`, deterministic
// (equal remainders go to the earlier difficulty in DIFFICULTIES order).
function quotasFor(count, mix) {
  if (!Number.isInteger(count) || count < 0) throw new RangeError('count must be a non-negative integer');
  const shares = DIFFICULTIES.map((d) => Number(mix?.[d] ?? 0));
  const total = shares.reduce((a, b) => a + b, 0);
  if (!(total > 0) || shares.some((s) => !(s >= 0))) throw new RangeError('difficultyMix needs non-negative shares');
  const exact = shares.map((s) => (count * s) / total);
  const quotas = exact.map((x) => Math.floor(x + 1e-9));
  let left = count - quotas.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, r: x - quotas[i] })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) quotas[order[k].i] += 1;
  return Object.fromEntries(DIFFICULTIES.map((d, i) => [d, quotas[i]]));
}

// What a level's active pool must contain. Returns { total, byDifficulty|null }.
function bankRequirements(cfg) {
  const total = Math.max(cfg.questionCount, cfg.minBankSize || 0);
  if (!cfg.difficultyMix) return { total, byDifficulty: null };
  const perAttempt = quotasFor(cfg.questionCount, cfg.difficultyMix);
  const perBank = quotasFor(cfg.minBankSize || 0, cfg.difficultyMix);
  return { total, byDifficulty: Object.fromEntries(DIFFICULTIES.map((d) => [d, Math.max(perAttempt[d], perBank[d])])) };
}

function isBankReady(pool, cfg) {
  const req = bankRequirements(cfg);
  if (pool.length < req.total) return false;
  if (!req.byDifficulty) return true;
  const counts = Object.fromEntries(DIFFICULTIES.map((d) => [d, 0]));
  for (const q of pool) counts[difficultyOf(q)] += 1;
  return DIFFICULTIES.every((d) => counts[d] >= req.byDifficulty[d]);
}

// Takes `n` questions from `group`: unseen first (random order), then least-recently-seen (random among ties).
// lastSeen: Map(questionId -> time in ms). With randomize=false the pool order is kept (deterministic).
function takeUnseenFirst(group, n, lastSeen, randomize) {
  const order = randomize ? shuffle(group) : [...group];
  const unseen = order.filter((q) => !lastSeen.has(String(q._id)));
  const seen = order.filter((q) => lastSeen.has(String(q._id))).sort((a, b) => lastSeen.get(String(a._id)) - lastSeen.get(String(b._id))); // stable
  return [...unseen, ...seen].slice(0, n);
}

// Chooses the questions of one attempt. Throws if the pool cannot satisfy the configuration (callers check
// readiness first, so this is a safety net). Returned order is shuffled when randomizing.
function pickQuestions(pool, cfg, lastSeen = new Map()) {
  const randomize = cfg.randomizeQuestions !== false;
  let chosen;
  if (!cfg.difficultyMix) {
    chosen = takeUnseenFirst(pool, cfg.questionCount, lastSeen, randomize);
  } else {
    const quotas = quotasFor(cfg.questionCount, cfg.difficultyMix);
    chosen = DIFFICULTIES.flatMap((d) => {
      const group = pool.filter((q) => difficultyOf(q) === d);
      if (group.length < quotas[d]) throw new RangeError(`Not enough ${d} questions`);
      return takeUnseenFirst(group, quotas[d], lastSeen, randomize);
    });
  }
  if (chosen.length < cfg.questionCount) throw new RangeError('Not enough questions');
  return randomize ? shuffle(chosen) : chosen;
}

module.exports = { DIFFICULTIES, quotasFor, bankRequirements, isBankReady, pickQuestions, difficultyOf };
