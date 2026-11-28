const svc = require('../services/publicCatalog.service');
const asyncHandler = require('../utils/asyncHandler');

exports.listDomains = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { domains: await svc.listDomains() } });
});

exports.getDomain = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { domain: await svc.getDomain(req.params.domainId) } });
});

exports.listLevels = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { levels: await svc.listLevels(req.params.domainId) } });
});
