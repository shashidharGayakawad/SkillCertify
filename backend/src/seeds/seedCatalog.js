const Domain = require('../models/Domain');
const Level = require('../models/Level');
const Question = require('../models/Question');
const slugify = require('../utils/slugify');
const catalog = require('./catalogData');

// Idempotent and non-destructive: only $setOnInsert upserts, matched on natural keys.
// Existing records (even if an admin edited them) are never modified, and nothing is deleted.
async function seedCatalog(data = catalog) {
  const stats = { domainsCreated: 0, levelsCreated: 0, questionsCreated: 0 };

  for (const d of data) {
    const slug = slugify(d.name);
    const res = await Domain.updateOne(
      { slug },
      { $setOnInsert: { slug, name: d.name, description: d.description, isActive: true } },
      { upsert: true }
    );
    stats.domainsCreated += res.upsertedCount;
    const domain = await Domain.findOne({ slug });

    for (const l of d.levels) {
      const lres = await Level.updateOne(
        { domain: domain._id, levelNumber: l.levelNumber },
        { $setOnInsert: { domain: domain._id, levelNumber: l.levelNumber, name: l.name, description: l.description, isActive: true } },
        { upsert: true }
      );
      stats.levelsCreated += lres.upsertedCount;
      const level = await Level.findOne({ domain: domain._id, levelNumber: l.levelNumber });

      for (const qd of l.questions) {
        const doc = { ...qd, domain: domain._id, level: level._id };
        // Run the model's validation (option rules, answer range, domain/level consistency) before writing.
        await new Question(doc).validate();
        const qres = await Question.updateOne(
          { level: level._id, questionText: qd.questionText },
          { $setOnInsert: { ...doc, isActive: true, source: 'manual' } },
          { upsert: true }
        );
        stats.questionsCreated += qres.upsertedCount;
      }
    }
  }
  return stats;
}

module.exports = seedCatalog;
