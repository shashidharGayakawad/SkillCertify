const svc = require('../services/progress.service');
const asyncHandler = require('../utils/asyncHandler');
const { assertAllowedQuery } = require('../utils/catalogValidators');

// The candidate is always req.user.id (from the session). Query strings such as ?userId= are rejected outright.
exports.overview = asyncHandler(async (req, res) => {
  assertAllowedQuery(req.query, []);
  res.json({ success: true, data: { progress: await svc.getProgressOverview(req.user.id) } });
});

exports.domain = asyncHandler(async (req, res) => {
  assertAllowedQuery(req.query, []);
  res.json({ success: true, data: { progress: await svc.getDomainProgress(req.user.id, req.params.domainId) } });
});
