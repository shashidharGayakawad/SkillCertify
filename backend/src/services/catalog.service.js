const Domain = require('../models/Domain');
const Level = require('../models/Level');
const Question = require('../models/Question');
const AppError = require('../utils/AppError');
const v = require('../utils/catalogValidators');

const domainDto = (d) => ({ id: d._id, name: d.name, slug: d.slug, description: d.description, isActive: d.isActive, createdAt: d.createdAt });
const levelDto = (l) => ({ id: l._id, domain: l.domain, levelNumber: l.levelNumber, name: l.name, description: l.description, isActive: l.isActive, createdAt: l.createdAt });
// Admin-only view: includes the answer key. Never reuse for candidate endpoints.
const adminQuestionDto = (q) => ({
  id: q._id,
  domain: q.domain,
  level: q.level,
  questionText: q.questionText,
  options: q.options,
  correctAnswer: q.correctAnswer,
  explanation: q.explanation,
  difficulty: q.difficulty,
  source: q.source,
  isActive: q.isActive,
  contentLockedAt: q.contentLockedAt ?? null, // set once an assessment reserved it: content can no longer change
  createdAt: q.createdAt,
});

const duplicate = (message) => (err) => {
  throw err.code === 11000 ? new AppError(message, 409) : err;
};

async function createDomain(body) {
  const domain = await Domain.create(v.validateDomain(body)).catch(duplicate('A domain with this name already exists'));
  return domainDto(domain);
}

async function listDomains() {
  return (await Domain.find().sort({ name: 1 })).map(domainDto);
}

async function requireDomain(domainId) {
  v.assertObjectId(domainId, 'domain id');
  const domain = await Domain.findById(domainId);
  if (!domain) throw new AppError('Domain not found', 404);
  return domain;
}

async function createLevel(domainId, body) {
  await requireDomain(domainId);
  const data = v.validateLevel(body);
  const level = await Level.create({ ...data, domain: domainId }).catch(duplicate('This domain already has a level with that number'));
  return levelDto(level);
}

async function listLevels(domainId) {
  await requireDomain(domainId);
  return (await Level.find({ domain: domainId }).sort({ levelNumber: 1 })).map(levelDto);
}

async function createQuestion(levelId, body) {
  v.assertObjectId(levelId, 'level id');
  const level = await Level.findById(levelId);
  if (!level) throw new AppError('Level not found', 404);
  const data = v.validateQuestion(body);
  // domain comes from the level, never from the client, so they can't disagree.
  const q = await Question.create({ ...data, level: level._id, domain: level.domain }).catch(
    duplicate('This level already has a question with the same text')
  );
  return adminQuestionDto(q);
}

async function listQuestions(query) {
  const { page, limit } = v.parsePagination(query);
  const filter = {};
  if (query.domainId !== undefined) filter.domain = v.assertObjectId(query.domainId, 'domainId');
  if (query.levelId !== undefined) filter.level = v.assertObjectId(query.levelId, 'levelId');
  if (query.difficulty !== undefined) {
    if (!Question.DIFFICULTIES.includes(query.difficulty)) throw new AppError('Invalid difficulty', 400);
    filter.difficulty = query.difficulty;
  }
  if (query.isActive !== undefined) {
    if (!['true', 'false'].includes(query.isActive)) throw new AppError('isActive must be true or false', 400);
    filter.isActive = query.isActive === 'true';
  }
  const [items, total] = await Promise.all([
    Question.find(filter).select('+correctAnswer +explanation').sort({ createdAt: 1, _id: 1 }).skip((page - 1) * limit).limit(limit),
    Question.countDocuments(filter),
  ]);
  return { items: items.map(adminQuestionDto), page, limit, total, totalPages: Math.ceil(total / limit) };
}

module.exports = { createDomain, listDomains, createLevel, listLevels, createQuestion, listQuestions, adminQuestionDto };
