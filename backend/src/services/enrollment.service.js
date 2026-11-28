const CandidateDomainEnrollment = require('../models/CandidateDomainEnrollment');
const Domain = require('../models/Domain');
const Level = require('../models/Level');
const AppError = require('../utils/AppError');
const { assertObjectId } = require('../utils/catalogValidators');
const { findActiveDomain, domainView, levelView } = require('./publicCatalog.service');

function validateEnrollBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('Request body must be a JSON object', 400);
  const unknown = Object.keys(body).filter((k) => k !== 'domainId');
  if (unknown.length) throw new AppError(`Unexpected field(s): ${unknown.join(', ')}`, 400);
  if (typeof body.domainId !== 'string') throw new AppError('domainId is required and must be a string', 400);
  return assertObjectId(body.domainId, 'domainId');
}

// Idempotent: first call creates (created: true), repeats return the existing enrollment.
async function enroll(userId, body) {
  const domain = await findActiveDomain(validateEnrollBody(body));
  const query = { user: userId, domain: domain._id };
  let enrollment;
  let created;
  try {
    const res = await CandidateDomainEnrollment.findOneAndUpdate(query, { $setOnInsert: { selectedAt: new Date() } }, { upsert: true, new: true, includeResultMetadata: true });
    enrollment = res.value;
    created = !res.lastErrorObject.updatedExisting;
  } catch (err) {
    if (err.code !== 11000) throw err; // lost a race with a concurrent identical request
    enrollment = await CandidateDomainEnrollment.findOne(query);
    created = false;
  }
  return { created, enrollment: { domain: domainView(domain), selectedAt: enrollment.selectedAt } };
}

async function listEnrollments(userId) {
  const enrollments = await CandidateDomainEnrollment.find({ user: userId }).sort({ selectedAt: 1 }).populate('domain');
  const domainIds = enrollments.map((e) => e.domain._id);
  const levels = await Level.find({ domain: { $in: domainIds }, isActive: true }).sort({ levelNumber: 1 });

  return enrollments.map((e) => ({
    domain: domainView(e.domain),
    selectedAt: e.selectedAt,
    available: e.domain.isActive, // false if an admin deactivated the domain after enrollment
    levels: e.domain.isActive ? levels.filter((l) => String(l.domain) === String(e.domain._id)).map(levelView) : [],
  }));
}

async function unenroll(userId, domainId) {
  assertObjectId(domainId, 'domain id');
  const deleted = await CandidateDomainEnrollment.findOneAndDelete({ user: userId, domain: domainId });
  if (!deleted) throw new AppError('You are not enrolled in this domain', 404);
}

module.exports = { enroll, listEnrollments, unenroll };
