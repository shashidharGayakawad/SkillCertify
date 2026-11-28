const svc = require('../services/certificate.service');
const asyncHandler = require('../utils/asyncHandler');

// req.user.id comes from the verified session; ownership is never taken from the client.
exports.list = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await svc.listCertificates(req.user.id, req.query) });
});

exports.get = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { certificate: await svc.getCertificate(req.user.id, req.params.certificateId) } });
});

// Public. Unknown and malformed tokens get the same answer, revealing nothing about other certificates.
exports.verify = asyncHandler(async (req, res) => {
  const certificate = await svc.verifyCertificate(req.params.verificationToken);
  if (!certificate) return res.status(404).json({ success: false, message: 'Invalid certificate', data: { status: 'invalid' } });
  res.json({ success: true, data: { certificate } });
});
