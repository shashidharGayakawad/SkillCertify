const User = require('../models/User');
const AppError = require('../utils/AppError');
const asyncHandler = require('../utils/asyncHandler');
const env = require('../config/env');
const { verifyToken } = require('../utils/token');

const authenticate = asyncHandler(async (req, res, next) => {
  let token = req.cookies?.[env.cookieName];
  const header = req.headers.authorization;
  if (!token && header?.startsWith('Bearer ')) token = header.slice(7); // handy for Postman

  if (!token) throw new AppError('Authentication required', 401);

  let payload;
  try {
    payload = verifyToken(token);
  } catch {
    throw new AppError('Invalid or expired session', 401);
  }

  const user = await User.findById(payload.sub);
  if (!user) throw new AppError('Invalid or expired session', 401);

  req.user = user.toSafeObject(); // never includes the password hash
  next();
});

// Usage: router.get('/x', authenticate, authorize('admin'), handler)
const authorize = (...roles) => (req, res, next) => {
  if (!req.user) return next(new AppError('Authentication required', 401));
  if (!roles.includes(req.user.role)) return next(new AppError('You do not have permission to perform this action', 403));
  next();
};

module.exports = { authenticate, authorize };
