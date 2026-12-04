// Usage: npm run rebuild-domain-scores -- [--stale-only] [--domain <id>] [--dry-run] [--batch-size <n>]
//   (no options)   full rebuild: every candidate × domain with a finalized attempt or a stored score.
//                  Run it after deployments or incidents: it is the only mode that finds MISSED refreshes.
//   --stale-only   only stored records whose ranking version / catalog no longer match (or under investigation).
//                  It cannot find a score record that is missing altogether.
//   --domain <id>  limit to one domain.   --dry-run  report what would change; writes nothing.
// Safe to repeat and to run while the application is live. Never deletes anything.
// Exit code: 0 ok, 1 failures or invalid arguments, 2 integrity problems found (scores under investigation).
const mongoose = require('mongoose');
const connectDB = require('../src/config/db');
const AssessmentAttempt = require('../src/models/AssessmentAttempt');
const CandidateDomainScore = require('../src/models/CandidateDomainScore');
const { rebuildDomainScores, parseArgs } = require('../src/services/domainScoreRebuild.service');

(async () => {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Invalid arguments: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  try {
    await connectDB();
    await Promise.all([CandidateDomainScore.init(), AssessmentAttempt.init()]); // unique + rebuild indexes exist
    const summary = await rebuildDomainScores({ ...options, log: (line) => console.log(line) });
    console.log(JSON.stringify(summary));
    process.exitCode = summary.exitCode;
  } catch (err) {
    console.error(`Rebuild failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
