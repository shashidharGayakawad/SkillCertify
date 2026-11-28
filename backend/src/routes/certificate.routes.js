const router = require('express').Router();
const ctrl = require('../controllers/certificate.controller');
const { authenticate, authorize } = require('../middleware/auth');

// PUBLIC: registered before the authentication middleware below so it never requires a login.
router.get('/verify/:verificationToken', ctrl.verify);

// Candidate-only from here on. Certificates are immutable: there are intentionally no PUT/PATCH/DELETE routes.
router.use(authenticate, authorize('candidate'));

router.get('/', ctrl.list);
router.get('/:certificateId', ctrl.get);

module.exports = router;
