const router = require('express').Router();
const ctrl = require('../controllers/enrollment.controller');
const { authenticate, authorize } = require('../middleware/auth');

router.use(authenticate, authorize('candidate'));

router.route('/').post(ctrl.enroll).get(ctrl.list);
router.delete('/:domainId', ctrl.remove);

module.exports = router;
