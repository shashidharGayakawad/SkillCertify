const svc = require('../services/rankings.service');
const asyncHandler = require('../utils/asyncHandler');
const { assertAllowedQuery } = require('../utils/catalogValidators');

// The candidate is always req.user.id (from the session). Query strings such as ?userId= are rejected outright.
exports.me = asyncHandler(async (req, res) => {
  assertAllowedQuery(req.query, []);
  res.json({ success: true, data: await svc.getMyScores(req.user.id) });
});

exports.myDomain = asyncHandler(async (req, res) => {
  assertAllowedQuery(req.query, []);
  res.json({ success: true, data: { domainScore: await svc.getMyDomainScore(req.user.id, req.params.domainId) } });
});

// Public: describes the scoring method only; contains no candidate data.
exports.methodology = asyncHandler(async (req, res) => {
  assertAllowedQuery(req.query, []);
  res.json({ success: true, data: { methodology: svc.getMethodology() } });
});
