// Stage 8C — rebuild / recovery of candidate domain scores (used by scripts/rebuildDomainScores.js).
// It only DISCOVERS candidate × domain pairs and hands each to domainScore.service (refreshDomainScore, or the
// read-only previewDomainScore for dry runs). No score is calculated here; nothing is ever deleted.
//
// Modes
//   full (default)   every {user, domain} with ANY finalized attempt (passed or failed) + every existing score record.
//                    The only mode that finds missed refreshes (e.g. a crash after finalization) and integrity
//                    problems of candidates whose attempts are all failed.
//   domain (--domain) passing finalized attempts in that domain (partial index passing_attempts_by_domain) + the
//                    domain's existing records. Failed-only integrity cases are left to full mode.
//   stale-only       existing records only: rankingVersion or catalogHash out of date, flagged for investigation, or
//                    domain gone. Cannot discover a completely missing record (use full mode for that).
const mongoose = require('mongoose');
const AssessmentAttempt = require('../models/AssessmentAttempt');
const CandidateDomainScore = require('../models/CandidateDomainScore');
const Domain = require('../models/Domain');
const Level = require('../models/Level');
const domainScores = require('./domainScore.service'); // through the module object (mockable in tests)
const { rankingConfig } = require('../config/ranking');
const { catalogHash } = require('./rankingMath');

const FINALIZED = ['submitted', 'expired'];
const HEX24 = /^[0-9a-fA-F]{24}$/;
const MAX_LISTED = 100; // failures/integrity entries kept in the summary (counts are always complete)
const DEFAULT_BATCH = 100;

// ---------------- arguments ----------------

// --stale-only  --dry-run  --domain <id>  --batch-size <n>. Unknown or repeated flags are rejected.
function parseArgs(argv) {
  const options = { staleOnly: false, dryRun: false, domainId: null, batchSize: DEFAULT_BATCH };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (seen.has(flag)) throw new Error(`Duplicate option: ${flag}`);
    seen.add(flag);
    if (flag === '--stale-only') options.staleOnly = true;
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--domain') {
      const value = argv[++i];
      if (!value || !HEX24.test(value)) throw new Error('--domain needs a valid domain id');
      options.domainId = value;
    } else if (flag === '--batch-size') {
      const value = argv[++i];
      if (!/^\d+$/.test(value || '') || Number(value) < 1 || Number(value) > 10000) throw new Error('--batch-size needs an integer from 1 to 10000');
      options.batchSize = Number(value);
    } else throw new Error(`Unknown option: ${flag}`);
  }
  return options;
}

// ---------------- discovery (cursors: bounded client memory) ----------------

// Full / domain mode: one server-side aggregation that unions attempt pairs with record pairs and de-duplicates them.
function discoveryPipeline(domainId) {
  const domain = domainId ? new mongoose.Types.ObjectId(String(domainId)) : null;
  const attemptMatch = domain
    ? { domain, passed: true, status: { $in: FINALIZED } } // `passed: true` lets MongoDB use passing_attempts_by_domain
    : { status: { $in: FINALIZED } }; // passed AND failed: failed-only candidates are checked for integrity too
  return [
    { $match: attemptMatch },
    { $group: { _id: { user: '$user', domain: '$domain' } } },
    {
      $unionWith: {
        coll: CandidateDomainScore.collection.collectionName,
        pipeline: [{ $match: domain ? { domain } : {} }, { $project: { _id: { user: '$user', domain: '$domain' } } }],
      },
    },
    { $group: { _id: '$_id' } },
    { $sort: { '_id.user': 1, '_id.domain': 1 } },
    { $project: { _id: 0, user: '$_id.user', domain: '$_id.domain' } },
  ];
}

// Stale-only: records whose stored version/catalog no longer match, that are under investigation, or whose domain is gone.
async function staleFilter(domainId) {
  const domainFilter = domainId ? { _id: domainId } : {};
  const [domains, levels] = await Promise.all([
    Domain.find(domainFilter).select('isActive'),
    Level.find(domainId ? { domain: domainId } : {}).select('domain levelNumber isActive'),
  ]);
  const levelsByDomain = new Map();
  for (const l of levels) {
    const key = String(l.domain);
    if (!levelsByDomain.has(key)) levelsByDomain.set(key, []);
    levelsByDomain.get(key).push({ _id: l._id, levelNumber: l.levelNumber, isActive: l.isActive });
  }
  const or = [
    { rankingVersion: { $ne: rankingConfig.rankingVersion } },
    { 'integrity.status': 'needs-investigation' },
    { domain: { $nin: domains.map((d) => d._id) } },
    ...domains.map((d) => ({
      domain: d._id,
      catalogHash: { $ne: catalogHash(d._id, { _id: d._id, isActive: d.isActive }, levelsByDomain.get(String(d._id)) || []) },
    })),
  ];
  return domainId ? { domain: new mongoose.Types.ObjectId(String(domainId)), $or: or } : { $or: or };
}

async function pairsCursor({ staleOnly, domainId, batchSize }) {
  if (staleOnly) {
    return CandidateDomainScore.find(await staleFilter(domainId)).select('user domain').sort({ user: 1, domain: 1 }).lean().cursor({ batchSize });
  }
  return AssessmentAttempt.aggregate(discoveryPipeline(domainId)).allowDiskUse(true).cursor({ batchSize });
}

// ---------------- rebuild ----------------

const STATE_KEYS = {
  created: 'created',
  updated: 'updated',
  current: 'current',
  'not-applicable': 'notApplicable',
  'needs-investigation': 'needsInvestigation',
  contended: 'contended',
  'would-create': 'wouldCreate',
  'would-update': 'wouldUpdate',
  'would-flag': 'wouldFlag',
};
const INTEGRITY_STATES = ['needs-investigation', 'would-flag'];

// Processes every discovered pair one at a time. A pair that throws is recorded and the run continues.
// exitCode: 1 if any pair failed or stayed contended; else 2 if any pair has integrity problems; else 0.
async function rebuildDomainScores(options = {}) {
  const { staleOnly = false, dryRun = false, domainId = null, batchSize = DEFAULT_BATCH, log = () => {} } = options;
  if (domainId !== null && !HEX24.test(String(domainId))) throw new Error('Invalid domain id');
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('Invalid batch size');

  const summary = {
    mode: staleOnly ? 'stale-only' : 'full',
    domainId: domainId ? String(domainId) : null,
    dryRun,
    pairs: 0,
    ...Object.fromEntries(Object.values(STATE_KEYS).map((k) => [k, 0])),
    failed: 0,
    failures: [],
    integrity: [],
    exitCode: 0,
  };

  const cursor = await pairsCursor({ staleOnly, domainId, batchSize });
  for await (const pair of cursor) {
    summary.pairs += 1;
    const userId = pair.user === null || pair.user === undefined ? null : String(pair.user);
    const pairDomain = pair.domain === null || pair.domain === undefined ? null : String(pair.domain);
    try {
      const res = dryRun
        ? await domainScores.previewDomainScore(userId, pairDomain)
        : await domainScores.refreshDomainScore(userId, pairDomain, { reason: 'rebuild' });
      const key = STATE_KEYS[res.state];
      if (!key) throw new Error(`Unexpected refresh state: ${res.state}`);
      summary[key] += 1;
      if (INTEGRITY_STATES.includes(res.state) && summary.integrity.length < MAX_LISTED) {
        const codes = [...new Set((res.result?.integrity?.issues || []).map((i) => i.code))].sort();
        summary.integrity.push({ userId, domainId: pairDomain, codes });
      }
    } catch (err) {
      summary.failed += 1; // not skipped silently: counted, listed and reflected in the exit code
      if (summary.failures.length < MAX_LISTED) summary.failures.push({ userId, domainId: pairDomain, error: `${err.name}: ${err.message}` });
    }
    if (summary.pairs % batchSize === 0) log(`progress: ${summary.pairs} pairs processed`);
  }
  if (summary.pairs % batchSize !== 0) log(`progress: ${summary.pairs} pairs processed`);

  if (summary.failed || summary.contended) summary.exitCode = 1;
  else if (summary.needsInvestigation || summary.wouldFlag) summary.exitCode = 2;
  return summary;
}

module.exports = { rebuildDomainScores, parseArgs, discoveryPipeline, staleFilter };
