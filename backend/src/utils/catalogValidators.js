const AppError = require('./AppError');
const { DIFFICULTIES, OPTION_COUNT } = require('../models/Question');

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
const isObjectId = (v) => typeof v === 'string' && OBJECT_ID_RE.test(v);

function assertObjectId(value, label) {
  if (!isObjectId(value)) throw new AppError(`Invalid ${label}`, 400);
  return value;
}

// Shared checks: body must be an object with only whitelisted keys.
function start(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('Request body must be a JSON object', 400);
  const errors = [];
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length) errors.push(`Unexpected field(s): ${unknown.join(', ')}`);
  return errors;
}

const finish = (errors, data) => {
  if (errors.length) throw new AppError(errors.join('; '), 400);
  return data;
};

function text(body, field, { min = 0, max, required = false }, errors, out) {
  const v = body[field];
  if (v === undefined) {
    if (required) errors.push(`${field} is required`);
    return;
  }
  if (typeof v !== 'string') return errors.push(`${field} must be a string`);
  const t = v.trim();
  if (t.length < min || t.length > max) return errors.push(`${field} must be ${min}-${max} characters`);
  out[field] = t;
}

function bool(body, field, errors, out) {
  if (body[field] === undefined) return;
  if (typeof body[field] !== 'boolean') return errors.push(`${field} must be a boolean`);
  out[field] = body[field];
}

function validateDomain(body) {
  const errors = start(body, ['name', 'description', 'isActive']);
  const out = {};
  text(body, 'name', { min: 2, max: 60, required: true }, errors, out);
  text(body, 'description', { max: 500 }, errors, out);
  bool(body, 'isActive', errors, out);
  return finish(errors, out);
}

function validateLevel(body) {
  const errors = start(body, ['levelNumber', 'name', 'description', 'isActive']);
  const out = {};
  const n = body.levelNumber;
  if (!Number.isInteger(n) || n < 1 || n > 50) errors.push('levelNumber must be an integer between 1 and 50');
  else out.levelNumber = n;
  text(body, 'name', { min: 2, max: 80, required: true }, errors, out);
  text(body, 'description', { max: 500 }, errors, out);
  bool(body, 'isActive', errors, out);
  return finish(errors, out);
}

// Question field checks shared by create, update and bulk import (same rules, same messages).
const QUESTION_FIELDS = ['questionText', 'options', 'correctAnswer', 'explanation', 'difficulty', 'isActive'];

function checkOptions(opts, errors, out) {
  if (!Array.isArray(opts) || opts.length !== OPTION_COUNT) errors.push(`options must be an array of exactly ${OPTION_COUNT} strings`);
  else if (!opts.every((o) => typeof o === 'string' && o.trim().length >= 1 && o.trim().length <= 300)) {
    errors.push('each option must be a string of 1-300 characters');
  } else if (new Set(opts.map((o) => o.trim().toLowerCase())).size !== opts.length) errors.push('options must be unique');
  else out.options = opts.map((o) => o.trim());
}

function checkCorrectAnswer(c, errors, out) {
  if (!Number.isInteger(c) || c < 0 || c >= OPTION_COUNT) errors.push(`correctAnswer must be an option index from 0 to ${OPTION_COUNT - 1}`);
  else out.correctAnswer = c;
}

function checkDifficulty(d, errors, out) {
  if (!DIFFICULTIES.includes(d)) errors.push(`difficulty must be one of: ${DIFFICULTIES.join(', ')}`);
  else out.difficulty = d;
}

// domain is NOT accepted from clients: it is derived from the level in the URL.
function validateQuestion(body) {
  const errors = start(body, QUESTION_FIELDS);
  const out = {};
  text(body, 'questionText', { min: 5, max: 1000, required: true }, errors, out);
  text(body, 'explanation', { max: 1000 }, errors, out);
  bool(body, 'isActive', errors, out);
  checkOptions(body.options, errors, out);
  checkCorrectAnswer(body.correctAnswer, errors, out);
  if (body.difficulty !== undefined) checkDifficulty(body.difficulty, errors, out);
  return finish(errors, out);
}

// Partial update (Phase 9). domain/level can never change (move = retire + create). Changing options requires the
// correctAnswer too, because the old index may no longer point at the right option.
function validateQuestionUpdate(body) {
  const errors = start(body, QUESTION_FIELDS);
  const out = {};
  if (!Object.keys(body).length) errors.push('Provide at least one field to update');
  text(body, 'questionText', { min: 5, max: 1000 }, errors, out);
  text(body, 'explanation', { max: 1000 }, errors, out);
  bool(body, 'isActive', errors, out);
  if (body.options !== undefined) checkOptions(body.options, errors, out);
  if (body.correctAnswer !== undefined) checkCorrectAnswer(body.correctAnswer, errors, out);
  if (body.difficulty !== undefined) checkDifficulty(body.difficulty, errors, out);
  if (body.options !== undefined && body.correctAnswer === undefined) errors.push('correctAnswer is required when options change');
  return finish(errors, out);
}

// Bulk import envelope (Phase 9): { questions: [1..200 items], dryRun? }. Items are validated one by one later.
const BULK_MAX = 200;
function validateBulkBody(body) {
  const errors = start(body, ['questions', 'dryRun']);
  if (!Array.isArray(body.questions) || body.questions.length < 1 || body.questions.length > BULK_MAX) {
    errors.push(`questions must be an array of 1-${BULK_MAX} items`);
  }
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') errors.push('dryRun must be a boolean');
  finish(errors, null);
  return { questions: body.questions, dryRun: body.dryRun === true };
}

// Pagination for list endpoints: ?page=1&limit=20 (limit max 100).
function parsePagination(query, { defaultLimit = 20, maxLimit = 100 } = {}) {
  const page = query.page === undefined ? 1 : Number(query.page);
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit);
  if (!Number.isInteger(page) || page < 1) throw new AppError('page must be a positive integer', 400);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) throw new AppError(`limit must be an integer between 1 and ${maxLimit}`, 400);
  return { page, limit };
}

// Reject query parameters we don't support (e.g. ?userId=...) so nobody believes they can select another user's data.
function assertAllowedQuery(query, allowed) {
  const unknown = Object.keys(query || {}).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new AppError(`Unexpected query parameter(s): ${unknown.join(', ')}`, 400);
}

module.exports = {
  assertObjectId, validateDomain, validateLevel, validateQuestion, validateQuestionUpdate, validateBulkBody, parsePagination, assertAllowedQuery, BULK_MAX,
};
