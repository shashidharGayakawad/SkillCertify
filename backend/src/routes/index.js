const router = require('express').Router();

router.use('/health', require('./health.routes'));
router.use('/auth', require('./auth.routes'));
router.use('/admin', require('./admin.routes'));
router.use('/profile', require('./profile.routes'));
router.use('/domains', require('./publicCatalog.routes'));
router.use('/candidate/domains', require('./enrollment.routes'));
router.use('/assessments', require('./assessment.routes'));
router.use('/progress', require('./progress.routes'));
router.use('/certificates', require('./certificate.routes'));
router.use('/rankings', require('./rankings.routes'));

module.exports = router;
