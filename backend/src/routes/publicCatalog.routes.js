const router = require('express').Router();
const ctrl = require('../controllers/publicCatalog.controller');
const { authenticate } = require('../middleware/auth');

// Read-only browsing for any logged-in user. Admin management lives under /api/admin.
router.use(authenticate);

router.get('/', ctrl.listDomains);
router.get('/:domainId', ctrl.getDomain);
router.get('/:domainId/levels', ctrl.listLevels);

module.exports = router;
