const profileService = require('../services/profile.service');
const asyncHandler = require('../utils/asyncHandler');

// req.user.id comes from the verified session, never from the request body or URL.
exports.get = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { profile: await profileService.getProfile(req.user.id) } });
});

exports.update = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { profile: await profileService.updateProfile(req.user.id, req.body) } });
});
