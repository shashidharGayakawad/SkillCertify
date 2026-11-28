const router = require('express').Router();
const ctrl = require('../controllers/assessment.controller');
const { authenticate, authorize } = require('../middleware/auth');

router.use(authenticate, authorize('candidate'));

router.post('/start', ctrl.start);

// ORDER MATTERS: literal "history" routes must be registered before the "/:attemptId" pattern,
// otherwise "history" would be parsed as an attempt id.
router.get('/history', ctrl.history);
router.get('/history/:attemptId', ctrl.historyDetail);

router.get('/:attemptId', ctrl.get);
router.put('/:attemptId/answers', ctrl.saveAnswers);
router.post('/:attemptId/submit', ctrl.submit);

module.exports = router;
