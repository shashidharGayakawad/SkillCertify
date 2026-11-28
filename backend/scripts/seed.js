// Usage: npm run seed   (safe to run repeatedly; never deletes or overwrites existing data)
const mongoose = require('mongoose');
const connectDB = require('../src/config/db');
const seedCatalog = require('../src/seeds/seedCatalog');
const Domain = require('../src/models/Domain');
const Level = require('../src/models/Level');
const Question = require('../src/models/Question');

(async () => {
  try {
    await connectDB();
    await Promise.all([Domain.init(), Level.init(), Question.init()]); // ensure unique indexes exist
    const stats = await seedCatalog();
    console.log('Seed complete:', stats);
  } catch (err) {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
