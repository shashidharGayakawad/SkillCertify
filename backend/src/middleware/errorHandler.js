const AppError = require('../utils/AppError');
const env = require('../config/env');

function notFound(req, res, next) {
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404));
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  let status = err.statusCode || 500;
  let message = err.message;

  if (err.name === 'ValidationError') status = 400;
  if (err.name === 'CastError') { status = 400; message = `Invalid ${err.path}`; }
  if (err.code === 11000) { status = 409; message = 'Duplicate value'; }
  if (err.type === 'entity.parse.failed') { status = 400; message = 'Invalid JSON body'; }

  if (status >= 500) console.error(err);
  if (status >= 500 && env.nodeEnv === 'production') message = 'Internal server error';

  res.status(status).json({
    success: false,
    message,
    ...(err.isOperational && err.data !== undefined && status < 500 && { data: err.data }), // only explicit AppError details
    ...(env.nodeEnv !== 'production' && status >= 500 && { stack: err.stack }),
  });
}

module.exports = { notFound, errorHandler };
