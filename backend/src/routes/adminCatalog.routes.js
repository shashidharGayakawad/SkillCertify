const router = require('express').Router();
const ctrl = require('../controllers/catalog.controller');

// Mounted under /api/admin (already authenticated + admin-only). Candidate-facing catalog APIs will live elsewhere.
router.route('/domains').post(ctrl.createDomain).get(ctrl.listDomains);
router.route('/domains/:domainId/levels').post(ctrl.createLevel).get(ctrl.listLevels);
router.post('/levels/:levelId/questions', ctrl.createQuestion);
router.get('/questions', ctrl.listQuestions);

module.exports = router;
