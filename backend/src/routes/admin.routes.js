const router = require('express').Router();
const { authenticate, authorize } = require('../middleware/auth');

// All /api/admin/* routes require an authenticated admin.
router.use(authenticate, authorize('admin'));

router.use(require('./adminCatalog.routes'));

// Minimal check that RBAC works; real admin modules will be added here later.
router.get('/ping', (req, res) => res.json({ success: true, data: { message: 'admin access ok' } }));

module.exports = router;
