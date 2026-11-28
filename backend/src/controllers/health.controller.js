const healthService = require('../services/health.service');

exports.check = (req, res) => {
  const data = healthService.getHealth();
  res.status(data.database === 'connected' ? 200 : 503).json({ success: true, data });
};
