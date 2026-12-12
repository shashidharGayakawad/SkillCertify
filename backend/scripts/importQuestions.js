// Usage: npm run import-questions -- <file.json> [--dry-run]
// File: { "domain": "<domain slug>", "level": <levelNumber>, "questions": [ { questionText, options[4], correctAnswer,
//         explanation?, difficulty?, isActive? }, ... ] }
// Uses the same service as POST /api/admin/levels/:levelId/questions/bulk, in batches of 200.
//  - Each batch is all-or-nothing on validation. If a LATER batch fails, EARLIER batches stay imported.
//  - Re-running the same file is safe: identical existing questions are skipped ("already-exists"), never doubled.
//  - Duplicate texts anywhere in the file are rejected before anything is written.
// Exit code: 0 done and the level is assessment-ready, 2 done but the level is still not ready, 1 errors.
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const connectDB = require('../src/config/db');
const Domain = require('../src/models/Domain');
const Level = require('../src/models/Level');
const Question = require('../src/models/Question');
const AppError = require('../src/utils/AppError');
const { BULK_MAX } = require('../src/utils/catalogValidators');
const { bulkCreateQuestions, levelReadiness } = require('../src/services/questionBank.service');

function parseArgs(argv) {
  const files = argv.filter((a) => !a.startsWith('--'));
  const flags = argv.filter((a) => a.startsWith('--'));
  const unknown = flags.filter((f) => f !== '--dry-run');
  if (unknown.length) throw new Error(`Unknown option(s): ${unknown.join(', ')}`);
  if (files.length !== 1) throw new Error('Give exactly one JSON file');
  return { file: path.resolve(files[0]), dryRun: flags.includes('--dry-run') };
}

function readFile(file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read ${file}: ${err.message}`);
  }
  if (!data || typeof data !== 'object' || typeof data.domain !== 'string' || !Number.isInteger(data.level) || !Array.isArray(data.questions) || !data.questions.length) {
    throw new Error('File must be { "domain": "<slug>", "level": <number>, "questions": [ ... ] }');
  }
  const seen = new Map();
  const dupes = [];
  data.questions.forEach((q, i) => {
    const t = typeof q?.questionText === 'string' ? q.questionText.trim() : null;
    if (t === null) return;
    if (seen.has(t)) dupes.push(`item ${i} duplicates item ${seen.get(t)}`);
    else seen.set(t, i);
  });
  if (dupes.length) throw new Error(`Duplicate question texts in the file: ${dupes.join('; ')}`);
  return data;
}

(async () => {
  let options;
  let data;
  try {
    options = parseArgs(process.argv.slice(2));
    data = readFile(options.file);
  } catch (err) {
    console.error(`Invalid input: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  const summary = { file: options.file, dryRun: options.dryRun, batches: 0, inserted: 0, skipped: 0, wouldInsert: 0, readiness: null };
  try {
    await connectDB();
    await Question.init(); // unique {level, questionText} index must exist before importing
    const domain = await Domain.findOne({ slug: data.domain.toLowerCase() }).lean();
    if (!domain) throw new Error(`Domain "${data.domain}" not found`);
    const level = await Level.findOne({ domain: domain._id, levelNumber: data.level }).lean();
    if (!level) throw new Error(`Level ${data.level} not found in domain "${data.domain}"`);

    const extra = [];
    for (let offset = 0; offset < data.questions.length; offset += BULK_MAX) {
      const batch = data.questions.slice(offset, offset + BULK_MAX);
      let result;
      try {
        result = await bulkCreateQuestions(String(level._id), { questions: batch, dryRun: options.dryRun });
      } catch (err) {
        if (err instanceof AppError && err.statusCode === 400 && err.data?.errors) {
          for (const e of err.data.errors) console.error(`item ${offset + e.index}: ${e.messages.join('; ')}`);
          throw new Error(`Batch starting at item ${offset} rejected (nothing from that batch was written; ${summary.inserted} questions from earlier batches remain imported)`);
        }
        throw err;
      }
      summary.batches += 1;
      summary.inserted += result.inserted.length;
      summary.skipped += result.skipped.length;
      if (options.dryRun) {
        summary.wouldInsert += result.wouldInsert.length;
        for (const i of result.wouldInsert) if (batch[i].isActive !== false) extra.push(batch[i].difficulty || 'medium');
      }
      console.log(`batch ${summary.batches}: inserted ${result.inserted.length}, skipped ${result.skipped.length}${options.dryRun ? `, would insert ${result.wouldInsert.length}` : ''}`);
    }
    summary.readiness = await levelReadiness(level._id, options.dryRun ? extra : []);
    console.log(JSON.stringify(summary));
    process.exitCode = summary.readiness.ready ? 0 : 2;
  } catch (err) {
    console.error(`Import failed: ${err.message}`);
    console.log(JSON.stringify(summary));
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
