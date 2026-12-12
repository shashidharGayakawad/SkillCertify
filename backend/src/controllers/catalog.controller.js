const svc = require('../services/catalog.service');
const bank = require('../services/questionBank.service');
const asyncHandler = require('../utils/asyncHandler');

const created = (key, fn) => asyncHandler(async (req, res) => res.status(201).json({ success: true, data: { [key]: await fn(req) } }));
const ok = (key, fn) => asyncHandler(async (req, res) => res.json({ success: true, data: { [key]: await fn(req) } }));

exports.createDomain = created('domain', (req) => svc.createDomain(req.body));
exports.listDomains = ok('domains', () => svc.listDomains());
exports.createLevel = created('level', (req) => svc.createLevel(req.params.domainId, req.body));
exports.listLevels = ok('levels', (req) => svc.listLevels(req.params.domainId));
exports.createQuestion = created('question', (req) => svc.createQuestion(req.params.levelId, req.body));
exports.listQuestions = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await svc.listQuestions(req.query) });
});

// ---- Phase 9: question bank administration (admin-only; mounted under /api/admin) ----
exports.updateQuestion = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await bank.updateQuestion(req.params.questionId, req.body) });
});
exports.bulkCreateQuestions = asyncHandler(async (req, res) => {
  const result = await bank.bulkCreateQuestions(req.params.levelId, req.body);
  res.status(!result.dryRun && result.inserted.length ? 201 : 200).json({ success: true, data: result });
});
exports.levelReadiness = ok('readiness', (req) => bank.levelReadiness(req.params.levelId));
exports.readinessOverview = ok('readiness', () => bank.readinessOverview());
