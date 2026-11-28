const Domain = require('../models/Domain');
const Level = require('../models/Level');
const AppError = require('../utils/AppError');
const { assertObjectId } = require('../utils/catalogValidators');

// Candidate-safe shapes: no isActive, no timestamps, nothing about questions.
const domainView = (d) => ({ id: d._id, name: d.name, slug: d.slug, description: d.description });
const levelView = (l) => ({ id: l._id, levelNumber: l.levelNumber, name: l.name, description: l.description });

// Invalid, unknown and inactive domains all look the same to candidates.
async function findActiveDomain(domainId) {
  assertObjectId(domainId, 'domain id');
  const domain = await Domain.findOne({ _id: domainId, isActive: true });
  if (!domain) throw new AppError('Domain not found', 404);
  return domain;
}

const listDomains = async () => (await Domain.find({ isActive: true }).sort({ name: 1 })).map(domainView);

const getDomain = async (domainId) => domainView(await findActiveDomain(domainId));

async function listLevels(domainId) {
  const domain = await findActiveDomain(domainId);
  return (await Level.find({ domain: domain._id, isActive: true }).sort({ levelNumber: 1 })).map(levelView);
}

module.exports = { listDomains, getDomain, listLevels, findActiveDomain, domainView, levelView };
