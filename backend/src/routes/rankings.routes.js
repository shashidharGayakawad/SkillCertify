const router = require('express').Router();
const ctrl = require('../controllers/rankings.controller');
const { authenticate, authorize } = require('../middleware/auth');

// PUBLIC: registered before the authentication middleware below so it never requires a login.
router.get('/methodology', ctrl.methodology);

// Candidate-only from here on: a candidate sees only their own domain scores. No leaderboards, no other candidates.
router.use(authenticate, authorize('candidate'));

router.get('/me', ctrl.me);
router.get('/me/domains/:domainId', ctrl.myDomain);

module.exports = router;
