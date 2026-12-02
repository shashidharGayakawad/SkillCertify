// THE strict sequential-progression rule. Pure (no database access), shared by assessment start, the progress APIs
// and (later) domain scoring, so every part of the system agrees on what a candidate has cleared and may attempt.
//
// Walks level numbers 1, 2, 3, ... A level continues the chain only if it EXISTS, is ACTIVE and is CLEARED.
// The first number that breaks the chain decides what comes next:
//   - exists, active, not cleared          -> nextLevel 'available' (the one level that may be attempted next)
//   - missing, with a higher active level  -> nextLevel 'coming-soon' (higher levels stay locked)
//   - inactive, with a higher active level -> nextLevel 'unavailable' (higher levels stay locked)
//   - no active level above the break      -> nextLevel null, trackComplete true
// Historical passes above the break are still reported (highestPassedLevelNumber, passed: true) but never grant access.

const STATUS = Object.freeze({
  COMPLETED: 'completed', // inside the consecutive cleared chain (retakes allowed)
  AVAILABLE: 'available', // the next level; may be attempted
  LOCKED: 'locked', // active, beyond the next level
  UNAVAILABLE: 'unavailable', // exists but inactive
  COMING_SOON: 'coming-soon', // level number not introduced yet
});

const byLevelNumber = (a, b) => a.levelNumber - b.levelNumber;

// allLevels: every level of ONE domain, inactive ones included: [{ _id, levelNumber, isActive }].
// clearedLevelIds: ids (Set or array, any id type) of levels with a passing result.
function evaluateProgression(allLevels, clearedLevelIds) {
  for (const l of allLevels) {
    // Guard against callers that forgot to load isActive: silently treating a level as active would allow skipping.
    if (typeof l.isActive !== 'boolean') throw new Error('evaluateProgression: every level needs a boolean isActive');
  }
  const cleared = new Set([...(clearedLevelIds || [])].map(String));
  const levels = [...allLevels].sort(byLevelNumber);
  const byNumber = new Map(levels.map((l) => [l.levelNumber, l]));
  const isCleared = (l) => cleared.has(String(l._id));

  let highest = 0;
  for (;;) {
    const level = byNumber.get(highest + 1);
    if (!level || !level.isActive || !isCleared(level)) break;
    highest += 1;
  }

  const breakNumber = highest + 1;
  const breakLevel = byNumber.get(breakNumber);
  let nextLevel = null;
  if (breakLevel && breakLevel.isActive) {
    nextLevel = { levelNumber: breakNumber, levelId: String(breakLevel._id), status: STATUS.AVAILABLE };
  } else if (levels.some((l) => l.isActive && l.levelNumber > breakNumber)) {
    nextLevel = { levelNumber: breakNumber, levelId: null, status: breakLevel ? STATUS.UNAVAILABLE : STATUS.COMING_SOON };
  }

  const statusOf = (l) => {
    if (!l.isActive) return STATUS.UNAVAILABLE;
    if (l.levelNumber <= highest) return STATUS.COMPLETED;
    if (l.levelNumber === breakNumber) return STATUS.AVAILABLE;
    return STATUS.LOCKED;
  };

  return {
    highestConsecutiveClearedLevelNumber: highest, // controls progression (and, later, scoring)
    highestPassedLevelNumber: levels.filter(isCleared).reduce((max, l) => Math.max(max, l.levelNumber), 0), // informational only
    nextLevel,
    trackComplete: nextLevel === null,
    levels: levels.map((l) => ({ levelId: String(l._id), levelNumber: l.levelNumber, isActive: l.isActive, passed: isCleared(l), status: statusOf(l) })),
  };
}

// Why a level may not be started, or null if it may. Allowed: an active level inside the cleared chain (retake)
// or exactly the next level. Returns { levelNumber, status } naming the level that blocks it.
function startBlocker(progression, level) {
  if (!level.isActive) return { levelNumber: level.levelNumber, status: STATUS.UNAVAILABLE };
  if (level.levelNumber <= progression.highestConsecutiveClearedLevelNumber + 1) return null;
  const { nextLevel } = progression; // never null here: the target itself is an active level above the break
  return { levelNumber: nextLevel.levelNumber, status: nextLevel.status };
}

module.exports = { evaluateProgression, startBlocker, PROGRESSION_STATUS: STATUS };
