const AppError = require('./AppError');

// Whitelist: only these fields can ever be written through the profile API.
const TEXT_LIMITS = { college: 120, degree: 80, branch: 80, bio: 500 };
const ALLOWED = [...Object.keys(TEXT_LIMITS), 'graduationYear', 'skills'];
const MAX_SKILLS = 30;
const MAX_SKILL_LENGTH = 40;

function validateProfileUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('Request body must be a JSON object', 400);

  const errors = [];
  const unknown = Object.keys(body).filter((k) => !ALLOWED.includes(k));
  if (unknown.length) errors.push(`Unexpected field(s): ${unknown.join(', ')}`);
  if (Object.keys(body).length === 0) errors.push('No fields provided');

  const update = {};

  for (const [field, max] of Object.entries(TEXT_LIMITS)) {
    if (!(field in body)) continue;
    const v = body[field];
    if (typeof v !== 'string') errors.push(`${field} must be a string`);
    else if (v.trim().length > max) errors.push(`${field} must be at most ${max} characters`);
    else update[field] = v.trim();
  }

  if ('graduationYear' in body) {
    const y = body.graduationYear;
    const maxYear = new Date().getFullYear() + 8;
    if (y === null) update.graduationYear = null;
    else if (!Number.isInteger(y) || y < 1980 || y > maxYear) errors.push(`graduationYear must be an integer between 1980 and ${maxYear}`);
    else update.graduationYear = y;
  }

  if ('skills' in body) {
    const s = body.skills;
    if (!Array.isArray(s) || s.length > MAX_SKILLS) errors.push(`skills must be an array of at most ${MAX_SKILLS} items`);
    else if (!s.every((x) => typeof x === 'string' && x.trim().length >= 1 && x.trim().length <= MAX_SKILL_LENGTH)) {
      errors.push(`each skill must be a string of 1-${MAX_SKILL_LENGTH} characters`);
    } else {
      // De-duplicate case-insensitively, keeping first spelling.
      const seen = new Set();
      update.skills = s.map((x) => x.trim()).filter((x) => !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
    }
  }

  if (errors.length) throw new AppError(errors.join('; '), 400);
  return update;
}

module.exports = { validateProfileUpdate };
