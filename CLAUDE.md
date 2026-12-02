# SkillCertify — project context for Claude

AI-powered skill assessment, certification, ranking and recruitment platform. Candidates pick technical
domains (Verilog, DBMS, OOPS, …), clear sequential levels via MCQ assessments, earn certificates, and are
ranked; companies (later) recruit on verified skill. The user is a student developer: explain simply,
give complete working code, state exact file paths.

## How to work with this user (agreed workflow)
- Build in **phases**; implement only the requested phase. Inspect existing code before changing anything.
- Do not rewrite unrelated code, delete files/tests/history, or weaken tests. Fix root causes.
- Don't change business rules without discussing. Don't add dependencies without explaining why.
- **Never commit to Git** unless explicitly asked (nothing is committed so far; all work is untracked).
- After each phase: run the new tests alone, then the **full suite twice**, and report exact counts.
  Never claim tests passed unless run. Wait for background runs to finish before reporting.
- Final report per phase: files created/modified, design, APIs, tests, results, limitations, next step.
- Design-review requests: analyse only, change nothing, then stop for approval.

## Stack & layout
Node 22, Express 5, MongoDB 8 (**standalone — no transactions**), Mongoose 9, JWT, bcryptjs.
Tests: **Node built-in runner** (`node:test`), NOT Jest. Frontend not started (`frontend/` empty).
```
backend/src/{config,models,routes,controllers,services,middleware,utils,seeds}
backend/tests/*.test.js     backend/scripts/{seed,createAdmin}.js
```
Commands (in `backend/`): `npm run dev`, `npm test`, `npm run seed` (idempotent, non-destructive),
`npm run create-admin -- "Name" email Password123`. Tests use DB `skillcertify_test` (dropped after);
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
- Test-only config override: `setConfigOverrideForTests` in assessment.service (throws unless NODE_ENV=test).

## Business rules (do not change without discussion)
**Strict sequential progression** (per domain, independent across domains). One shared pure rule,
`evaluateProgression(allLevels, clearedLevelIds)` in `src/services/progression.js`, used by assessment start
(`assertEligible` + `startBlocker`), the progress APIs and (later) domain scoring — never duplicate it.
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
unlimited retakes; backend-only scoring; finalized attempt is source of truth; never rescore; certificates immutable, one per user+domain+level.
Assessment config `src/config/assessment.js`: pass 70%, 20 questions, 30 min, maxAttempts null, cooldown 0,
randomized questions+options. Each attempt stores a `configSnapshot`.

## Completed phases (191/191 tests passing, two consecutive full runs)
1. Backend foundation, health check `GET /api/health`.
2. Auth/RBAC: `/api/auth/register|login|logout|me`; admins only via create-admin script; `/api/admin/ping`.
3. Candidate profile (lazy-created): `GET/PUT /api/profile`.
4. Domain/Level/Question models + seed (Verilog, DBMS, OOPS × 3 levels × 3 questions) + admin
   create/list: `/api/admin/domains`, `/domains/:id/levels`, `/levels/:id/questions`, `/questions` (no update/delete yet).
5. Catalog `GET /api/domains[/:id[/levels]]`; enrollment `POST/GET /api/candidate/domains`, `DELETE /:domainId`.
6A. `CandidateDomainProgress`, `AssessmentAttempt` (partial unique: one in-progress per user+level; `answersRevision`).
6B. `POST /api/assessments/start` (eligibility, resume, randomized snapshots, server timer; 409 if bank < questionCount).
6C. `PUT /api/assessments/:id/answers`, `POST /:id/submit`. Single finalization path `finalizeAttempt`
    (atomic conditional update on status+deadline+answersRevision); expiry scored from saved answers;
    progress via `$addToSet` + self-verifying `highestClearedLevel`; `reconcileProgress` heals from passing attempts.
6D. `GET /api/progress[/:domainId]`, `GET /api/assessments/history` (finalized only, overdue finalized first),
    `GET /api/assessments/history/:id` (per-question answered/isCorrect, no key), active view restores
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
    Tests: `tests/progression.test.js` (17). Accepted provisionally; next is Stage 8A (awaiting approval).

## Phase 8 — Domain scoring ("Ranking") — Specification v3, FROZEN & APPROVED
Status: 8P COMPLETED. 8A–8E NOT STARTED (each stage needs explicit user approval). 8H deferred.

**No universal global ranking (critical product decision).** There is NO global candidate score, NO overall
candidate ranking, NO global leaderboard, NO top-N domain weighting. Domain scores are independent, permanent
achievements (candidates complete different domains/levels). Never add a global score/ranking formula.
Percentiles, tie-breakers and domain leaderboards are deferred to the recruitment phase.

**Level score S** = best `percentage` over finalized (`submitted|expired`) attempts with `passed=true` for that level.
Failed attempts never lower it; retakes may raise it; ties → earliest `submittedAt`, then `_id`. Historical `passed`
flags stay valid if the pass mark changes (never re-evaluated). Attempts preserved; certificates immutable.

**Domain score** `D_d = Σ(w_r·S_r) / Σ(w_r)`:
- Active levels sorted by `levelNumber`; `r` = position in that active sequence (NOT the raw levelNumber);
  `w_r = 1 + 0.5(r−1)`. Inactive levels count in neither numerator nor denominator.
- Numerator: only the consecutive cleared prefix, i.e. levels `1..H` with `H = highestConsecutiveClearedLevelNumber`
  from `evaluateProgression` (`src/services/progression.js`, same rule as 8P — no skipping missing/inactive levels;
  historical passes above a break never count). Denominator: every active level (k of them).
- Qualifies only if domain exists and is active, k ≥ 1 and H ≥ 1 (a cleared level, not "score > 0").
- Integer implementation: `wX2 = r + 1`; `P = Math.round(S × 100)`; `Num = Σ_{r≤H} wX2·P`; `Den = k(k+3)/2`;
  `D_E4 = roundHalfUp(100·Num, Den)` with `roundHalfUp(n,d) = floor((2n+d)/(2d))`; display `D = D_E4 / 10000`.
- Monotonic with an unchanged catalog: clearing another level or improving a best score never lowers D;
  failed attempts change nothing. Catalog changes may move D either way (scores follow the current catalog).
- Example: active L1–L3 (Den 9), L1=85, L2=90 → Num 44000 → D 48.8889.

**catalogHash / rankingVersion.** `catalogHash` = SHA-256 content hash (not a counter) of the domain's active state
plus ALL its levels (id, levelNumber, isActive, inactive included): any level creation/deletion/(de)activation/
renumbering or domain (de)activation changes it (also catches seed and direct DB edits). `rankingVersion`
(`src/config/ranking.js`) changes only when the methodology changes. Score records store hash, catalog snapshot,
rankingVersion and an input fingerprint (rankingVersion, catalogHash, per-level bestP:bestAttemptId, integrity codes).

**Model `CandidateDomainScore`** (derived, rebuildable from attempts; never deleted): one per candidate+domain with
≥1 finalized passing attempt, even if non-qualifying. Unique `{user, domain}`; index `{domain, rankingVersion,
catalogHash}`. Key fields: qualifies, status (`qualified|no-cleared-run|domain-inactive|no-active-levels`), scoreE4,
weightedNumerator/Denominator, activeLevelCount, highestConsecutiveClearedLevelNumber, highestPassedLevelNumber
(informational), highestClearedP, per-level breakdown, integrity, computeStartedAt/computedAt/lastValidComputedAt,
lastChange {reason, previous score/hash/version}. Writes: guarded upsert (`computeStartedAt ≤ t0`, E11000 = newer
result exists → skip) + verify loop (re-hash inputs, redo ≤5×); write only when the fingerprint changes.
New attempt index (8C): partial `{domain:1, user:1}` where `passed:true`.

**Integrity (fail-safe).** Invalid/inconsistent source data (bad percentage, percentage ≠ counts, missing fields,
passed-flag mismatch, passed while in-progress, missing level/domain, level in wrong domain) is never skipped and
never produces a partial score: keep the last valid score + metadata, set `integrity.status='needs-investigation'`,
log IDs + issue codes only (no private data), recompute automatically once data is corrected. API shows
`scoreState: 'under-review'`; rebuild script exits 2. Recruitment must not use records under review.

**Freshness & recovery.** `onPassed` (8C) gets one line after progress + certificate:
`await updateDomainScoreSafely(user, domain)` — best-effort, catches/logs everything, idempotent, never fails or
rolls back finalization/progress/certificates. Candidate `/me` reads recompute and heal that candidate's own scores
(and serve the fresh values). `npm run rebuild-rankings [--domain id] [--stale-only]` refreshes everyone else (full
mode also heals missed hooks). No admin/seed hooks. Candidates who never log in may keep a stale stored score until
the rebuild runs. Future recruitment must refresh all affected domain scores first and use only current records.

**APIs (8D)** — `GET /api/rankings/me` (candidate; enrolled domains + domains with a score record),
`GET /api/rankings/me/domains/:domainId` (candidate; per-level breakdown), `GET /api/rankings/methodology` (public,
static). No leaderboards, never other candidates' data. Explicit whitelists: never expose user ids, emails, attempt
IDs, fingerprints, hashes, integrity details, questions or answers.

**Future recruitment phase (not Phase 8).** Company submits a JD → platform recommends domains, weights and
mandatory/optional flags → company approves → candidates evaluated for that job only.
`G_job = Σ(W_d × D_d)`, weights sum to 100% (10,000 basis points). Missing mandatory domain → ineligible; missing
optional domain contributes 0 and its weight stays unallocated (no redistribution/normalization). Snapshot job
config, scoring version and D values at evaluation time. Different jobs give the same candidate different scores.

**Stages:** 8P strict progression (COMPLETED) → 8A `src/config/ranking.js` + pure `src/services/rankingMath.js` +
`tests/rankingMath.test.js` → 8B `CandidateDomainScore` model + `src/services/domainScore.service.js` → 8C onPassed
hook, attempt index, `scripts/rebuildRankings.js` + npm script, recovery/concurrency tests → 8D controller +
`src/routes/rankings.routes.js` + mount → 8E hardening/regression. Deferred **8H** (before any frontend/company use):
60-min retake cooldown, larger banks (≥60, aim 100+ per level), difficulty-stratified selection, remove per-question
`isCorrect` from history responses. Also before recruitment launch: email verification, rate limiting.

## Known limitations / backlog
No rate limiting; no email verification/password reset; logout stateless; no admin update/delete for
catalog; no profile visibility settings; candidate can't yet obtain own verification link (needed for
PDF phase); seed banks are tiny (3 q/level) so real 20-question assessments report "not ready".
Later phases: company module, jobs/criteria, offers, agreements, admin dashboard, AI, frontend, deployment.
