const router = require('express').Router();
const ctrl = require('../controllers/profile.controller');
const { authenticate, authorize } = require('../middleware/auth');

router.use(authenticate, authorize('candidate'));

router.get('/', ctrl.get);
router.put('/', ctrl.update);

module.exports = router;
