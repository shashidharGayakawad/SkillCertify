const AppError = require('./AppError');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isString = (v) => typeof v === 'string'; // also blocks NoSQL operator objects

function validateRegister(body = {}) {
  const errors = [];
  const name = isString(body.name) ? body.name.trim() : '';
  const email = isString(body.email) ? body.email.trim().toLowerCase() : '';
  const password = isString(body.password) ? body.password : '';

  if (name.length < 2 || name.length > 80) errors.push('Name must be 2-80 characters');
  if (!EMAIL_RE.test(email) || email.length > 254) errors.push('A valid email is required');
  if (password.length < 8 || password.length > 72) errors.push('Password must be 8-72 characters');
  else if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) errors.push('Password must contain a letter and a number');

  if (errors.length) throw new AppError(errors.join('; '), 400);
  return { name, email, password };
}

function validateLogin(body = {}) {
  if (!isString(body.email) || !isString(body.password) || !body.email.trim() || !body.password) {
    throw new AppError('Email and password are required', 400);
  }
  return { email: body.email.trim().toLowerCase(), password: body.password };
}

module.exports = { validateRegister, validateLogin };
