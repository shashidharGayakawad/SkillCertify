const bcrypt = require('bcryptjs');
const User = require('../models/User');
const AppError = require('../utils/AppError');
const { signToken } = require('../utils/token');
const { validateRegister, validateLogin } = require('../utils/validators');

// Hash of a throwaway password, so login does the same bcrypt work whether or not the email exists.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

async function register(body) {
  const { name, email, password } = validateRegister(body); // any "role" in body is ignored
  if (await User.exists({ email })) throw new AppError('Email is already registered', 409);
  try {
    const user = await User.create({ name, email, password, role: 'candidate' });
    return { user: user.toSafeObject(), token: signToken(user._id) };
  } catch (err) {
    if (err.code === 11000) throw new AppError('Email is already registered', 409);
    throw err;
  }
}

async function login(body) {
  const { email, password } = validateLogin(body);
  const user = await User.findOne({ email }).select('+password');
  const ok = user ? await user.comparePassword(password) : (await bcrypt.compare(password, DUMMY_HASH), false);
  if (!ok) throw new AppError('Invalid email or password', 401);
  return { user: user.toSafeObject(), token: signToken(user._id) };
}

module.exports = { register, login };
