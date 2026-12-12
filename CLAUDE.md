# SkillCertify — project context for Claude

AI-powered skill assessment, certification, ranking and recruitment platform. Candidates pick technical
domains (Verilog, DBMS, OOPS, …), clear sequential levels via MCQ assessments, earn certificates, and are
ranked; companies (later) recruit on verified skill. The user is a student developer: explain simply,
give complete working code, state exact file paths.

## How to work with this user (agreed workflow)
- Build in **phases**; implement only the requested phase. Inspect existing code before changing anything.
- Do not rewrite unrelated code, delete files/tests/history, or weaken tests. Fix root causes.
- Don't change business rules without discussing. Don't add dependencies without explaining why.
- **Never commit to Git** unless explicitly asked (the user makes commits; latest: `c6361c1`). Never discard,
  reset or overwrite changes you didn't make (e.g. the user's README.md edit).
- After each phase: run the new tests alone, then the **full suite twice**, and report exact counts.
  Never claim tests passed unless run. Wait for background runs to finish before reporting.
- Final report per phase: files created/modified, design, APIs, tests, results, limitations, next step.
- Design-review requests: analyse only, change nothing, then stop for approval.

## Stack & layout
Node 22, Express 5, MongoDB 8 (**standalone — no transactions**), Mongoose 9, JWT, bcryptjs.
Tests: **Node built-in runner** (`node:test`), NOT Jest. Frontend not started (`frontend/` empty).
```
backend/src/{config,models,routes,controllers,services,middleware,utils,seeds}
backend/tests/*.test.js     backend/scripts/{seed,createAdmin,rebuildDomainScores,importQuestions}.js
```
Commands (in `backend/`): `npm run dev`, `npm test`, `npm run seed` (idempotent, non-destructive),
`npm run create-admin -- "Name" email Password123`, `npm run rebuild-domain-scores` (Phase 8),
`npm run import-questions -- <file.json> [--dry-run]` (Phase 9). Tests use DB `skillcertify_test` (dropped after);
they are slow (bcrypt) — run full suite in background. `.env`: PORT, NODE_ENV, MONGO_URI, CLIENT_URL,
JWT_SECRET, JWT_EXPIRES_IN (git-ignored).

## Conventions
- Routes → thin controllers → services (business logic) → models. `asyncHandler` + `AppError(msg, status)`;
  central `errorHandler` returns `{success:false,message}`. Success: `{success:true,data:{...}}`.
- Auth: JWT in httpOnly cookie `token` (Bearer also accepted). `authenticate`, `authorize('candidate'|'admin')`.
  User id ALWAYS from `req.user.id`, never from body/query. Strict whitelists: unknown body fields → 400;
  list endpoints reject unknown query params (`assertAllowedQuery`). Pagination via `parsePagination`.
- Explicit response mappers only (never raw Mongoose docs). Answer keys (`Question.correctAnswer`,
  `explanation`, attempt `questions.correctOptionIndex`, certificate `verificationToken`) are `select:false`.
- Test-only config override: `setConfigOverrideForTests` in assessment.service (throws unless NODE_ENV=test);
  likewise the `config`/`onInputsLoaded` options of domainScore.service and `setStartHookForTests(fn)` in
  assessment.service (8H/9: awaited at start points `decided`, `selected` (picked, not yet reserved) and
  `before-insert` (reserved + snapshotted) so race tests can interleave requests deterministically), and
  `setQuestionBankHookForTests(fn)` in questionBank.service (Phase 9: bulk import `before-insert`).
  Cross-service calls that tests must mock go through the module object (e.g. `domainScores.updateDomainScoreSafely`).

## Business rules (do not change without discussion)
**Strict sequential progression** (per domain, independent across domains). One shared pure rule,
`evaluateProgression(allLevels, clearedLevelIds)` in `src/services/progression.js`, used by assessment start
(`assertEligible` + `startBlocker`), the progress APIs and domain scoring (`rankingMath`) — never duplicate it.
- Walk level numbers 1, 2, 3, …; a level continues the chain only if it EXISTS, is ACTIVE and is CLEARED
  (cleared = in `CandidateDomainProgress.completedLevels`, healed from passing attempts). No skipping, ever.
- First break decides `nextLevel`: active+uncleared → `available`; missing number with a higher active level →
  `coming-soon`; inactive level with a higher active level → `unavailable`; nothing active above → `nextLevel: null`,
  `trackComplete: true`. Everything above the break is `locked`.
- Startable: a level inside the cleared chain (retake) or exactly the next level. 403 messages: "You must pass
  Level N before starting this level." / "Level N is coming soon. Higher levels unlock after you pass it." /
  "Level N is currently unavailable. Higher levels unlock after it returns and you pass it." Inactive target → 404.
- `highestConsecutiveClearedLevelNumber` (= `highestClearedLevel`, kept for compatibility) controls progression.
  `highestPassedLevelNumber` = highest level with a historical pass: informational only, never grants access.
- Historical passes above a break (e.g. level 2 later deactivated, or level 2 missing) stay visible
  (`completed: true`) but are `locked`, cannot be retaken, and unlock nothing. Attempts/certificates are never
  changed; an attempt already in progress above a new break may still be submitted but does not count.
- Stored `CandidateDomainProgress.highestClearedLevel` is a write-only cache: no logic or response reads it;
  progress responses derive everything from `completedLevels` + the live catalog.

Pass = clears level; failed attempts never clear; every attempt preserved forever (no TTL, no deletes);
unlimited retakes, subject to the 8H retake cooldown; backend-only scoring; finalized attempt is source of truth;
never rescore; certificates immutable, one per user+domain+level.
Assessment config `src/config/assessment.js`: pass 70%, 20 questions, 30 min, maxAttempts null, **cooldownMinutes 60**,
**minBankSize 60**, **difficultyMix {easy 0.3, medium 0.5, hard 0.2}** (frozen), randomized questions+options.
Each attempt stores a `configSnapshot` (unchanged keys: pass mark, count, duration, negative marking, randomization).

**Answer-integrity rules (8H)** — see the Phase 8H section below for details:
- History detail never reveals correctness: per question only `{questionId, questionText, options,
  selectedOptionIndex, answered}` (own choice); no `isCorrect`, key, correct option or explanation (old attempts too).
- Retake cooldown: 60 min per candidate per level after ANY finalized attempt (pass/fail, submitted/expired), from the
  latest attempt's `submittedAt` (= `expiresAt` when expired). 429 with `data.retakeAvailableAt`; resuming an
  in-progress attempt and other levels are never blocked.
- A level is assessable only with ≥60 active questions incl. ≥18 easy, ≥30 medium, ≥12 hard (never below the
  per-attempt quota); else 409 "not ready" (no backfilling between difficulties). Attempts are 6/10/4.

**Question content locking (Phase 9).** A question's content (text, options, correct answer) is locked the first time
an assessment reserves it (`Question.contentLockedAt`, never cleared); afterwards content edits are 409 — retire it
(`isActive:false`) and create a corrected one. Explanation, difficulty and isActive are always editable. Questions are
never deleted. One question id therefore always means one question content in history.

## Completed phases (359/359 tests passing, two consecutive full runs, 0 failures/skips/cancellations — after Phase 9)
1. Backend foundation, health check `GET /api/health`.
2. Auth/RBAC: `/api/auth/register|login|logout|me`; admins only via create-admin script; `/api/admin/ping`.
3. Candidate profile (lazy-created): `GET/PUT /api/profile`.
4. Domain/Level/Question models + seed (Verilog, DBMS, OOPS × 3 levels × 3 questions) + admin
   create/list: `/api/admin/domains`, `/domains/:id/levels`, `/levels/:id/questions`, `/questions` (question
   edit/retire/bulk/readiness added in Phase 9; still no update/delete for domains and levels).
5. Catalog `GET /api/domains[/:id[/levels]]`; enrollment `POST/GET /api/candidate/domains`, `DELETE /:domainId`.
6A. `CandidateDomainProgress`, `AssessmentAttempt` (partial unique: one in-progress per user+level; `answersRevision`).
6B. `POST /api/assessments/start` (eligibility, resume, randomized snapshots, server timer; 409 if bank < questionCount).
6C. `PUT /api/assessments/:id/answers`, `POST /:id/submit`. Single finalization path `finalizeAttempt`
    (atomic conditional update on status+deadline+answersRevision); expiry scored from saved answers;
    progress via `$addToSet` + self-verifying `highestClearedLevel`; `reconcileProgress` heals from passing attempts.
6D. `GET /api/progress[/:domainId]`, `GET /api/assessments/history` (finalized only, overdue finalized first),
    `GET /api/assessments/history/:id` (per-question answered + own selection, no key; `isCorrect` removed in 8H), active view restores
    `selectedOptionIndex`. Route order: `/history` before `/:attemptId`. (Original skip-inactive-levels rule
    `firstBlockingLevel` was replaced in 8P.)
7. Certificates: model `Certificate` (all fields immutable; unique user+domain+level, certificateId
   `SC-XXXX-XXXX-XXXX`, 256-bit verificationToken, assessmentAttempt). Auto-issued in `onPassed` (best-effort,
   never breaks finalization); `recoverCertificates` (earliest passing attempt) runs on list.
   `GET /api/certificates`, `GET /api/certificates/:certificateId`, public `GET /api/certificates/verify/:token`
   (masked name e.g. "A**** B.", minimal fields; invalid → 404 `{data:{status:'invalid'}}`). No update/delete routes.
8P. Strict sequential progression (Phase 6 amendment): `src/services/progression.js`; `assertEligible` and progress
    views use it; progress API adds `highestConsecutiveClearedLevelNumber`, `highestPassedLevelNumber`, `nextLevel`
    `{levelNumber,status,levelId,levelName}` (id/name null for coming-soon/unavailable), `trackComplete`.
    Tests: `tests/progression.test.js` (17).
8A. Ranking maths: `src/config/ranking.js` (frozen), pure `src/services/rankingMath.js`. Tests: `rankingMath.test.js` (42).
8B. `CandidateDomainScore` model + `src/services/domainScore.service.js` (compare-and-set persistence). Tests:
    `domainScore.test.js` (31).
8C. Automatic refresh in `onPassed`, `passing_attempts_by_domain` index, rebuild service + CLI. Tests:
    `domainScoreIntegration.test.js` (11), `domainScoreRebuild.test.js` (13).
8D. Ranking APIs `/api/rankings/*` (`rankings.service.js`, `rankings.controller.js`, `rankings.routes.js`).
    Tests: `rankingsApi.test.js` (24).
8E. Final validation: per-stage suites, regressions (160), full suite 312/312 twice; independent re-implementation of
    the scoring rules agreed with `computeDomainScore` on 20,000 random catalogs (gaps, inactive levels, ties).
8H. Answer-integrity protection: history without correctness, 60-min per-level retake cooldown (`retakeAvailableAt`
    in 429 `data` and progress API), bank minimums + difficulty-stratified unseen-first selection
    (`src/services/questionSelection.js`), race-safe start loop. Tests: `questionSelection.test.js` (7),
    `assessmentIntegrity.test.js` (17, incl. race tests R1–R5). Full suite 336/336 twice.
9.  Question bank administration (admin-only): edit/retire questions with content locking, bulk import (≤200 per
    batch, dry run, idempotent), readiness reports, JSON CLI importer. `questionBank.service.js`,
    `scripts/importQuestions.js`. Tests: `questionBank.test.js` (23). Full suite 359/359 twice.

## Phase 8 — Domain scoring ("Ranking") — Specification v3, IMPLEMENTED (8P, 8A–8E and 8H complete)

**No universal global ranking (critical product decision).** There is NO global candidate score, NO overall
candidate ranking, NO global leaderboard, NO top-N domain weighting, NO `CandidateGlobalScore`. Domain scores are
independent, permanent achievements (candidates complete different domains/levels). Never add a global
score/ranking formula. Percentiles, tie-breakers and domain leaderboards are deferred to the recruitment phase.

**Level score S** = best `percentage` over finalized (`submitted|expired`) attempts with `passed=true` for that level.
Failed attempts never lower it; retakes may raise it; ties → earliest `submittedAt`, then smallest `_id`. Historical
`passed` flags stay valid if the pass mark changes (never re-evaluated). Attempts preserved; certificates immutable.

**Domain score** `D_d = Σ(w_r·S_r) / Σ(w_r)` (`computeDomainScore` in `rankingMath.js`; never re-implement it):
- Active levels sorted by `levelNumber`; `r` = position in that active sequence (NOT the raw levelNumber);
  `w_r = 1 + 0.5(r−1)`. Inactive levels count in neither numerator nor denominator.
- Numerator: only levels `1..H`, `H = highestConsecutiveClearedLevelNumber` from `evaluateProgression` (same rule
  as 8P: a missing/inactive/uncleared level stops the run; historical passes above a break never count).
  Denominator: every active level (k of them).
- Qualifies only if domain exists and is active, k ≥ 1 and H ≥ 1 (a cleared level, not "score > 0").
  Non-qualifying → stored `scoreE4: null` and API `score: null` (never 0).
- Integer implementation: `wX2 = r + 1`; `P = Math.round(S × 100)`; `Num = Σ_{r≤H} wX2·P`; `Den = k(k+3)/2`;
  `D_E4 = roundHalfUp(100·Num, Den)` with `roundHalfUp(n,d) = floor((2n+d)/(2d))` (BigInt, exact); `D = D_E4 / 10000`.
- Monotonic with an unchanged catalog: clearing another level or improving a best score never lowers D;
  failed attempts change nothing. Catalog changes may move D either way (scores follow the current catalog).
- Examples: active L1–L3 (Den 9), L1=85, L2=90 → Num 44000 → 48.8889; +L3=75 → 82.2222; add active L4 → 52.8571.

**catalogHash / rankingVersion (never confuse them).** `catalogHash` = SHA-256 content hash (not a counter) of the
domain's id + active state + ALL its levels (id, levelNumber, isActive, inactive included): any level creation/
deletion/(de)activation/renumbering or domain (de)activation changes it (also seed and direct DB edits).
`rankingVersion` (`src/config/ranking.js`, currently 1) changes only when the methodology changes. Score fingerprint
= hash(rankingVersion, catalogHash, per-level bestP:bestAttemptId); integrity fingerprint = hash(rankingVersion,
catalogHash, full issue list incl. offending values). Production always uses the frozen config; the `config` and
`onInputsLoaded` options of the score service throw unless NODE_ENV=test.

**Model `CandidateDomainScore`** (`src/models/CandidateDomainScore.js`; derived, rebuildable, never deleted).
One per candidate+domain with ≥1 finalized passing attempt (even if non-qualifying) or an integrity problem.
Unique `{user, domain}`; index `{domain, rankingVersion, catalogHash}`. "Last valid result" fields (written only by
successful computations): rankingVersion, catalogHash, fingerprint, status (`qualified|no-cleared-run|
domain-inactive|no-active-levels`, null if never valid), qualifies, scoreE4, weightedNumerator/Denominator,
activeLevelCount, highestConsecutiveClearedLevelNumber, highestPassedLevelNumber (informational), highestClearedP,
nextLevel, trackComplete, catalogSnapshot, levels[] (active levels: position, weightX2, passed, countsTowardScore,
blockedBy, bestP, bestAttempt, attemptNumber, achievedAt), validComputedAt, lastChange {reason, previous score/
status/hash/version, at}. Separate `integrity` {status ok|needs-investigation, issues (≤50 stored), issueCount,
inputFingerprint, since, detectedAt, resolvedAt}. `revision` = compare-and-set token.

**Writes (`domainScore.service.js`).** `refreshDomainScore(user, domain, {reason})`: read record (revision) FIRST,
then inputs (attempts lean with strict projection, all statuses, never questions/answers; levels/domain hydrated),
compute, then one atomic write: insert (unique index settles races) or `updateOne({_id, revision})` + `$inc revision`.
After a successful write the loop re-checks (verification pass); ≤5 write attempts (`maxComputeRetries`) → else
`contended` (logged, not stored). Results only move forward; no clocks, no transactions. Outcomes: `current |
created | updated | needs-investigation | not-applicable | contended`. `refreshCandidateScores(user)` detects with 4
shared queries and delegates any write to a fresh per-domain refresh. Also `previewDomainScore` (read-only, dry
runs), `updateDomainScoreSafely` (never throws), `loadDomainInputs`, `toScoreFields`, `isRecordUsable`.

**Integrity (fail-safe).** Invalid/inconsistent source data (bad percentage, percentage ≠ counts, missing fields,
pass-flag mismatch vs the attempt's own snapshot pass mark, passed while in-progress, missing level/domain, level or
attempt in the wrong domain) is never skipped and never produces a partial score: only `integrity.*` is written, the
last valid score stays byte-identical, one log line (IDs + codes only) per new/changed problem, automatic
`integrity-resolved` recompute once the data is fixed. API shows `scoreState: 'under-review'`; rebuild exits 2.
Recruitment must not use records under review (`isRecordUsable` false).

**Automatic refresh (8C).** `onPassed` = `recordPassedLevels` → `issueCertificateSafely` → (last)
`domainScores.updateDomainScoreSafely(user, domain, {attemptId})`. Runs only for passing finalizations (every
finalization path goes through `finalizeAttempt`), after the attempt is persisted; best-effort, never throws, logs
`domain-score-refresh-failed` {userId, domainId, attemptId, error}; idempotent on repeated finalization. Failed
attempts trigger no refresh (they cannot change a score; their corruption is found by full rebuilds and `/me`).
Pre-existing behaviour kept: if `recordPassedLevels` throws, the submit fails after finalizing and no refresh runs.

**Rebuild / recovery CLI.** `npm run rebuild-domain-scores -- [--stale-only] [--domain <id>] [--dry-run]
[--batch-size <n>]` (`scripts/rebuildDomainScores.js` → `src/services/domainScoreRebuild.service.js`).
- Full (default): every {user, domain} with ANY finalized attempt (passed or failed) ∪ every score record (server-side
  `$unionWith` aggregation, cursor). The ONLY mode that finds missed refreshes (crash after finalization, logged hook
  failures) and failed-only integrity corruption. Run it after relevant deployments and recovery incidents.
- `--domain`: passing attempts in that domain (uses partial index `passing_attempts_by_domain` `{domain:1, user:1}`
  where `passed:true`; queries must include `passed:true`) ∪ that domain's records. Failed-only cases → full mode.
- `--stale-only`: existing records with old rankingVersion, catalogHash ≠ live, flagged, or domain gone. CANNOT
  discover a completely missing record.
- `--dry-run` uses `previewDomainScore`, never writes. Per-pair failures are recorded and the run continues.
  Exit: 1 failures/contended/invalid args, else 2 integrity problems, else 0. Always disconnects.
- Safe to rerun and to run while live; never deletes. Scheduled/automatic rebuilds are deferred (no queue/outbox).

**APIs (8D)** — `src/services/rankings.service.js`, `rankings.controller.js`, `routes/rankings.routes.js`.
- `GET /api/rankings/me` (candidate; admins 403): enrolled domains ∪ domains from attempts ∪ score records (kept after
  unenrolling), sorted by name then id; refreshed via `refreshCandidateScores`; enrolled-only domains computed
  read-only (no record created). `GET /api/rankings/me/domains/:domainId`: 400 malformed id; identical 404
  "Domain score not found" for unknown/unrelated domains (visible if enrolled or a record exists); refreshed via
  `refreshDomainScore`; adds rankingVersion, calculation {numerator, denominator}, per-level breakdown (weight,
  bestPercentage, attemptNumber, achievedAt, blockedBy), lastChange. `GET /api/rankings/methodology`: public, built
  from the frozen config (weights from `weightX2`).
- `status`: qualified | no-cleared-run | domain-inactive | no-active-levels | not-started | pending.
  `scoreState`: current (verified this request) | under-review (integrity; last valid score shown) | stale (refresh
  failed/contended; stored values shown). Stale/under-review are never labelled current. Refresh failure → 200 with
  stored data (or `pending`, score null) + log `domain-score-read-refresh-failed`; DB unreachable → normal 500.
- Never exposed: questions/options/answer keys/submitted answers, fingerprints, catalogHash/snapshot, integrity
  details, attempt ids/bestAttempt, revision, `_id`/user, email/password. Summary and detail values always agree.

**Future recruitment phase (not Phase 8).** Company submits a JD → platform recommends domains, weights and
mandatory/optional flags → company approves → candidates evaluated for that job only.
`G_job = Σ(W_d × D_d)`, weights sum to 100% (10,000 basis points). Missing mandatory domain → ineligible; missing
optional domain contributes 0 and its weight stays unallocated (no redistribution/normalization). Snapshot job
config, scoring version and D values at evaluation time. Different jobs give the same candidate different
scores. Before scoring: full refresh of affected domains
(`--domain` / full rebuild) and use only `isRecordUsable` records.

## Phase 8H — Assessment answer-integrity protection (COMPLETE)
Ranking maths, score storage, best-score selection, certificates, progression and stored results were NOT changed.
- **History** (`assessmentHistory.service.getHistoryDetail`): returns text, displayed options and the candidate's own
  selection/answered flag per question plus stored totals; never `isCorrect` or any key (the key isn't even loaded).
- **Cooldown** (`assertCooldownOver` in `assessment.service`): 60 min per candidate+level after any finalized attempt;
  429 `{success:false, message:"You can retake this level after <ISO>.", data:{retakeAvailableAt}}`. `AppError(msg,
  status, data)` — `errorHandler` returns `data` only for operational 4xx errors. Progress API `levels[].
  retakeAvailableAt` = ISO during the cooldown, null otherwise or while an attempt is in progress.
- **Question bank & selection** (`src/services/questionSelection.js`, pure): `quotasFor` (largest remainder: 20 →
  6/10/4, 60 → 18/30/12), `bankRequirements`/`isBankReady` (strict: ≥60 total and ≥18/30/12, never below the attempt
  quota), `pickQuestions`: per difficulty, questions never given to this candidate at this level first (random), then
  least-recently-seen (by earlier attempts' `startedAt`, random among ties); final order shuffled (crypto). Option
  order still shuffled per attempt; snapshots immutable. Missing difficulty counts as `medium` (schema default).
- **Race-safe start** (`startAssessment` loop, ≤5 tries, no transactions/new index): read the in-progress attempt and
  the LATEST attempt for that user+domain+level → in progress: resume, or finalize if overdue and re-evaluate →
  finalized: enforce cooldown → select questions → insert `attemptNumber = latest + 1`. The unique
  `{user,domain,level,attemptNumber}` index makes that insert fail if any attempt was created after the read; on that
  expected duplicate-key collision (or `one_active_attempt_per_level`) the WHOLE decision restarts (status, cooldown,
  number) — a number is never just recomputed. Other DB errors are rethrown. A stale request therefore can't bypass
  the cooldown even if another request creates AND finalizes an attempt meanwhile (test R1; R6 showed the old
  recompute-and-create retry fails R1). Resume is only returned for an attempt still genuinely in progress.
- **Tests:** existing suites pin `cooldownMinutes: 0, minBankSize: 0, difficultyMix: null` in their
  `setConfigOverrideForTests` calls; `assessmentIntegrity.test.js` runs at production settings.
- **Seed banks:** `src/seeds/catalogData.js` has 3 questions per level, so all 9 seeded levels (Verilog, DBMS, OOPS ×
  3) return 409 "not ready" under production settings. Making them assessable needs ≥60 questions per level with
  ≥18 easy / 30 medium / 12 hard — at least **540 questions** (900 at the 100-per-level target), each with unique
  text, 4 unique options, correct index, explanation and difficulty, reviewed for quality; add via
  `POST /api/admin/levels/:id/questions` or by extending the idempotent seed. Never lower production requirements.
- **Residual risk (not eliminated):** after the unseen pool is used up (~3 attempts for a 60-question bank) questions
  repeat; every result still shows the total correct, so over many attempts (each ≥60–90 min apart) a determined
  candidate — or several accounts sharing results — can gradually infer answers from aggregate scores. Cooldown and
  larger banks only raise the cost. Future mitigations: 100+ question banks, periodic bank rotation, monitoring of
  unusual attempt counts, per-account attempt caps, email verification and rate limiting (before recruitment).

## Phase 9 — Question bank administration (COMPLETE)
Scoring, ranking, certificates, progression, cooldown, question selection rules and existing attempts unchanged.
- **Routes** (`routes/adminCatalog.routes.js`, behind `authenticate` + `authorize('admin')`):
  `PATCH /api/admin/questions/:questionId` → `{question, readiness}`; `POST /api/admin/levels/:levelId/questions/bulk`;
  `GET /api/admin/levels/:levelId/readiness`; `GET /api/admin/readiness` (all levels, one aggregation);
  `GET /api/admin/questions?isActive=true|false` (new filter). Admin question view includes `correctAnswer`,
  `explanation`, `contentLockedAt` — admin-only; candidate APIs never return bank questions.
- **Edit validation** (`validateQuestionUpdate`): same rules as create; partial; ≥1 field; `domain`/`level` never
  changeable (move = retire + create); changing `options` requires `correctAnswer`; duplicate text → 409.
- **Reservation boundary (atomic, no transactions).** `selectQuestions` picks questions, then
  `updateMany({_id:{$in}, contentLockedAt:null}, {$set:{contentLockedAt}})`, then RE-READS them and checks each is still
  active, same level/domain, same difficulty, 4 options; snapshots are built ONLY from the re-read documents; any change
  → re-select (≤3 tries, then 409 "try again"). Admin content edits are `findOneAndUpdate({_id, contentLockedAt:null})`:
  an edit that commits first is what the attempt snapshots; once the lock commits, edits are 409. Metadata changes
  after reservation affect only future attempts and readiness. Locks are never released (a start that fails after
  locking leaves them locked — conservative). Pre-Phase-9 attempts never set locks: a content edit on an unlocked
  question first checks `AssessmentAttempt.exists({'questions.questionId'})` (no index; admin-only) and, if used,
  locks it and returns 409.
- **Bulk import** (`bulkCreateQuestions`, per batch ≤200): validation is all-or-nothing — any invalid item, in-batch
  duplicate text, or same text as an existing question with different content → 400 `data.errors [{index, messages}]`
  and nothing written. Identical existing questions → `skipped: already-exists` (idempotent reruns). Write: pre-assigned
  `_id`s + `insertMany({ordered:false, throwOnValidationError:true})`; after any error, reconcile against the DB by
  those ids: if every write error is a duplicate key on `{level, questionText}` and every item is accounted for →
  201 with `inserted [{index,id}]` + `skipped [{index, reason:'concurrent-duplicate', existingId}]`; otherwise → 500
  (never reported as success; inserted ids logged; rerun is safe). The unique `{level, questionText}` index guarantees
  at most one copy. `dryRun` returns `wouldInsert` + projected readiness without writing.
- **Readiness** (`levelReadiness`, `readinessOverview`): `{ready, required, active, shortfall, inactive,
  perAttemptQuota}` from 8H's `bankRequirements`/`isBankReady` at PRODUCTION settings (60 / 18 / 30 / 12); pool = active
  questions with 4 options (same as selection).
- **CLI** `npm run import-questions -- <file.json> [--dry-run]`, file `{domain:<slug>, level:<n>, questions:[…]}`:
  rejects duplicate texts across the whole file first, then batches of 200 through the same service. Each batch is
  all-or-nothing; if a later batch fails, EARLIER batches stay imported; rerunning is safe. Exit 0 ready, 2 imported
  but level not ready, 1 errors. Always disconnects. No new dependency (JSON only, no CSV/upload).
- **Not included:** audit fields / edit history, domain/level edit or deactivate APIs, CSV upload.

## Known limitations / backlog
No rate limiting; no email verification/password reset; logout stateless; no admin update/delete for
catalog; no profile visibility settings; candidate can't yet obtain own verification link (needed for
PDF phase); seed banks are tiny (3 q/level) so every seeded level reports 409 "not ready" under production settings
(needs ≥540 questions; see Phase 8H) — load content with `npm run import-questions` (Phase 9). Residual answer-inference risk from aggregate scores (see Phase 8H).
Phase 9 limits: content locks are never released (failed starts may lock questions); legacy-usage check scans attempts
(no index); exact-text duplicate matching only; no audit trail; `GET /api/admin/questions` does not reject unknown
query params (pre-existing).
Phase 8 limits: missed score refreshes need a full rebuild or the
candidate's own `/me` read; no scheduled rebuilds; `/api/rankings/me` is unpaginated (bounded by the candidate's
own domains); 5xx responses include `stack` outside production (existing error handler).
Later phases: company module, jobs/criteria, offers, agreements, admin dashboard, AI, frontend, deployment.
