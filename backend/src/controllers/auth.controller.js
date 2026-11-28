const authService = require('../services/auth.service');
const asyncHandler = require('../utils/asyncHandler');
const env = require('../config/env');
const { cookieOptions } = require('../utils/token');

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const setSession = (res, token) => res.cookie(env.cookieName, token, { ...cookieOptions(), maxAge: WEEK_MS });

exports.register = asyncHandler(async (req, res) => {
  const { user, token } = await authService.register(req.body);
  setSession(res, token);
  res.status(201).json({ success: true, data: { user } });
});

exports.login = asyncHandler(async (req, res) => {
  const { user, token } = await authService.login(req.body);
  setSession(res, token);
  res.json({ success: true, data: { user } });
});

exports.logout = (req, res) => {
  res.clearCookie(env.cookieName, cookieOptions());
  res.json({ success: true, message: 'Logged out' });
};

exports.me = (req, res) => res.json({ success: true, data: { user: req.user } });
