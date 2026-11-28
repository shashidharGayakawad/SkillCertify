const svc = require('../services/enrollment.service');
const asyncHandler = require('../utils/asyncHandler');

// req.user.id is from the verified session; the client can never supply a user id.
exports.enroll = asyncHandler(async (req, res) => {
  const { created, enrollment } = await svc.enroll(req.user.id, req.body);
  res.status(created ? 201 : 200).json({ success: true, data: { enrollment, alreadyEnrolled: !created } });
});

exports.list = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { enrollments: await svc.listEnrollments(req.user.id) } });
});

exports.remove = asyncHandler(async (req, res) => {
  await svc.unenroll(req.user.id, req.params.domainId);
  res.json({ success: true, message: 'Enrollment removed' });
});
