const router = require('express').Router();
const ctrl = require('../controllers/progress.controller');
const { authenticate, authorize } = require('../middleware/auth');

router.use(authenticate, authorize('candidate'));

router.get('/', ctrl.overview);
router.get('/:domainId', ctrl.domain);

module.exports = router;
