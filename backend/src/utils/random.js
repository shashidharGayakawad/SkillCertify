const { randomInt } = require('node:crypto');

// Unbiased Fisher-Yates shuffle using a cryptographically secure RNG. Returns a new array.
function shuffle(items) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

module.exports = { shuffle };
