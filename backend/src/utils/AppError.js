class AppError extends Error {
  // data (optional): extra, client-safe details returned as `data` with the error (e.g. { retakeAvailableAt }).
  constructor(message, statusCode = 500, data = undefined) {
    super(message);
    this.statusCode = statusCode;
    this.isOperational = true;
    if (data !== undefined) this.data = data;
  }
}

module.exports = AppError;
