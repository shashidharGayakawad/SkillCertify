const svc = require('../services/assessment.service');
const historySvc = require('../services/assessmentHistory.service');
const asyncHandler = require('../utils/asyncHandler');

// req.user.id comes from the verified session; the client never supplies a user id.
exports.start = asyncHandler(async (req, res) => {
  const { attempt, resumed } = await svc.startAssessment(req.user.id, req.body);
  res.status(resumed ? 200 : 201).json({ success: true, data: { assessment: svc.toSafeAssessment(attempt), resumed } });
});

// Active attempt -> safe questions; finished attempt -> result (never questions or answer keys).
exports.get = asyncHandler(async (req, res) => {
  const attempt = await svc.getAssessment(req.user.id, req.params.attemptId);
  const data = attempt.status === 'in-progress' ? { assessment: svc.toSafeAssessment(attempt) } : { result: svc.toResult(attempt) };
  res.json({ success: true, data });
});

exports.history = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await historySvc.listHistory(req.user.id, req.query) });
});

exports.historyDetail = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { result: await historySvc.getHistoryDetail(req.user.id, req.params.attemptId) } });
});

exports.saveAnswers =asyncHandler(async (req, res) => {
  res.json({ success: true, data: await svc.saveAnswers(req.user.id, req.params.attemptId, req.body) });
});

exports.submit = asyncHandler(async (req, res) => {
  const attempt = await svc.submitAssessment(req.user.id, req.params.attemptId, req.body);
  res.json({ success: true, data: { result: svc.toResult(attempt) } });
});
