process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const { test, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/User');
const Domain = require('../src/models/Domain');
const Level = require('../src/models/Level');
const Question = require('../src/models/Question');
const Enrollment = require('../src/models/CandidateDomainEnrollment');
const Progress = require('../src/models/CandidateDomainProgress');
const Attempt = require('../src/models/AssessmentAttempt');
const Certificate = require('../src/models/Certificate');
const { snapshotOf } = require('../src/config/assessment');
const { setConfigOverrideForTests } = require('../src/services/assessment.service');
const certSvc = require('../src/services/certificate.service');
const { CERTIFICATE_ID_RE, VERIFICATION_TOKEN_RE } = require('../src/utils/certificateIds');

const QCOUNT = 4;
let server;
let base;
let admin;
let seq = 0;
let A;
let B;
let L; // [_, A1, A2, A3]
let BL1;

const send = (method, path, body, cookie) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];
const get = (c, path) => send('GET', path, undefined, c.cookie);
const ghost = () => new mongoose.Types.ObjectId();
const oid = () => new mongoose.Types.ObjectId();
const silence = () => mock.method(console, 'error', () => {}, { times: 1 });

async function candidate(name = 'Cand Test', ...domains) {
  const email = `cert${++seq}@example.com`;
  const cookie = cookieOf(await send('POST', '/api/auth/register', { name, email, password: 'Password123' }));
  const u = await User.findOne({ email });
  for (const d of domains) await Enrollment.create({ user: u._id, domain: d._id });
  return { cookie, id: u._id, email };
}

const fakeQ = () => ({ questionId: oid(), questionText: 'Fake question text', options: ['a', 'b', 'c', 'd'], correctOptionIndex: 0 });
// Inserts a valid attempt directly. Defaults to a finalized, passing one.
async function makeAttempt(userId, domain, level, n, over = {}) {
  const t = new Date(Date.UTC(2026, 0, 1, 10, 0, 0) + n * 3600 * 1000);
  return Attempt.create({
    user: userId, domain: domain._id, level: level._id, attemptNumber: n, status: 'submitted',
    startedAt: t, expiresAt: new Date(t.getTime() + 30 * 60000), submittedAt: new Date(t.getTime() + 10 * 60000),
    totalQuestions: 4, correctCount: 3, score: 3, percentage: 75, passed: true,
    configSnapshot: snapshotOf(), questions: [fakeQ(), fakeQ(), fakeQ(), fakeQ()], ...over,
  });
}
const failed = { passed: false, correctCount: 1, score: 1, percentage: 25 };
const inProgress = { status: 'in-progress', submittedAt: undefined, passed: false, correctCount: 0, score: 0, percentage: 0 };

const validCert = (over = {}) => ({
  user: oid(), domain: oid(), level: oid(), assessmentAttempt: oid(),
  domainNameSnapshot: 'Verilog', levelNameSnapshot: 'Fundamentals', levelNumberSnapshot: 1,
  score: 3, percentage: 75, correctCount: 3, totalQuestions: 4, ...over,
});

// ---- API-driven assessment helpers ----
const begin = async (c, domain, level) => {
  const res = await send('POST', '/api/assessments/start', { domainId: String(domain._id), levelId: String(level._id) }, c.cookie);
  assert.ok([200, 201].includes(res.status), `start failed: ${res.status}`);
  return (await res.json()).data.assessment.attemptId;
};
const answerN = async (c, id, n) => {
  const a = await Attempt.findById(id).select('+questions.correctOptionIndex');
  const answers = a.questions.map((q, i) => ({ questionId: String(q.questionId), selectedOptionIndex: i < n ? q.correctOptionIndex : (q.correctOptionIndex + 1) % 4 }));
  assert.equal((await send('PUT', `/api/assessments/${id}/answers`, { answers }, c.cookie)).status, 200);
};
const submit = (c, id) => send('POST', `/api/assessments/${id}/submit`, undefined, c.cookie);
const certsOf = (userId) => Certificate.find({ user: userId });
const tokenOf = async (certificateId) => (await Certificate.findOne({ certificateId }).select('+verificationToken')).verificationToken;

async function addQuestions(domain, level, n) {
  for (let i = 0; i < n; i++) {
    await Question.create({
      domain: domain._id, level: level._id, questionText: `${domain.name} L${level.levelNumber} question ${i}`,
      options: [`o${i}-a`, `o${i}-b`, `o${i}-c`, `o${i}-d`], correctAnswer: i % 4, explanation: 'SECRET-EXPLANATION',
    });
  }
}

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.init(), Domain.init(), Level.init(), Question.init(), Enrollment.init(), Progress.init(), Attempt.init(), Certificate.init()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  await User.create({ name: 'Admin', email: 'admin@example.com', password: 'Password123', role: 'admin' });
  admin = cookieOf(await send('POST', '/api/auth/login', { email: 'admin@example.com', password: 'Password123' }));

  A = await Domain.create({ name: 'CDomain A' });
  B = await Domain.create({ name: 'CDomain B' });
  L = [null];
  for (const n of [1, 2, 3]) {
    L[n] = await Level.create({ domain: A._id, levelNumber: n, name: `A-Level ${n}` });
    await addQuestions(A, L[n], 6);
  }
  BL1 = await Level.create({ domain: B._id, levelNumber: 1, name: 'B-Level 1' });
  await addQuestions(B, BL1, 6);
});

beforeEach(() => setConfigOverrideForTests({ cooldownMinutes: 0, minBankSize: 0, difficultyMix: null, questionCount: QCOUNT }));

after(async () => {
  mock.restoreAll();
  setConfigOverrideForTests(null);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

// =============== model ===============
test('model: valid certificate gets a readable id, a random token, and hides the token by default', async () => {
  const c = await Certificate.create(validCert());
  assert.match(c.certificateId, CERTIFICATE_ID_RE);
  assert.match(c.verificationToken, VERIFICATION_TOKEN_RE); // present on the freshly created doc only
  assert.ok(c.issuedAt instanceof Date);
  const reloaded = await Certificate.findById(c._id);
  assert.equal(reloaded.verificationToken, undefined); // select:false
  assert.equal((await Certificate.findById(c._id).select('+verificationToken')).verificationToken, c.verificationToken);
  const other = await Certificate.create(validCert());
  assert.notEqual(other.certificateId, c.certificateId);
  assert.notEqual(other.verificationToken, c.verificationToken);
});

test('model: required fields', async () => {
  for (const f of ['user', 'domain', 'level', 'assessmentAttempt', 'domainNameSnapshot', 'levelNameSnapshot', 'levelNumberSnapshot', 'score', 'percentage', 'correctCount', 'totalQuestions']) {
    const doc = validCert();
    delete doc[f];
    await assert.rejects(new Certificate(doc).validate(), (e) => e.name === 'ValidationError' && f in e.errors, f);
  }
});

test('model: invalid scores, percentages, counts, names and identifiers', async () => {
  const bad = [
    { score: -1 }, { score: 1.5 }, { score: 5 }, // above totalQuestions
    { percentage: -1 }, { percentage: 100.5 },
    { correctCount: -1 }, { correctCount: 2.5 }, { correctCount: 5 },
    { totalQuestions: 0 }, { totalQuestions: 2.5 },
    { levelNumberSnapshot: 0 }, { levelNumberSnapshot: 1.5 },
    { domainNameSnapshot: '' }, { levelNameSnapshot: '' },
    { certificateId: 'SC-0000-0000-0000' }, { certificateId: 'nope' },
    { verificationToken: 'short' }, { verificationToken: 'x'.repeat(43) + '!' },
  ];
  for (const over of bad) await assert.rejects(new Certificate(validCert(over)).validate(), (e) => e.name === 'ValidationError', JSON.stringify(over));
});

test('model: uniqueness of candidate+domain+level, certificateId, verificationToken and assessmentAttempt', async () => {
  const base1 = await Certificate.create(validCert());
  const dup = (e) => e.code === 11000;
  await assert.rejects(Certificate.create(validCert({ user: base1.user, domain: base1.domain, level: base1.level })), dup);
  await assert.rejects(Certificate.create(validCert({ certificateId: base1.certificateId })), dup);
  await assert.rejects(Certificate.create(validCert({ verificationToken: base1.verificationToken })), dup);
  await assert.rejects(Certificate.create(validCert({ assessmentAttempt: base1.assessmentAttempt })), dup);
  await Certificate.create(validCert({ user: base1.user, domain: base1.domain })); // other level is fine
  await Certificate.create(validCert({ user: base1.user, level: base1.level })); // other domain is fine
});

test('model: every field is immutable through save() and update queries', async () => {
  const c = await Certificate.create(validCert());
  const doc = await Certificate.findById(c._id);
  Object.assign(doc, { score: 0, percentage: 1, domainNameSnapshot: 'Hacked', certificateId: 'SC-AAAA-AAAA-AAAA', user: oid() });
  await doc.save();
  await Certificate.updateOne({ _id: c._id }, { $set: { score: 1, correctCount: 0, levelNameSnapshot: 'Hacked', issuedAt: new Date(0) } });
  await Certificate.findOneAndUpdate({ _id: c._id }, { totalQuestions: 99, percentage: 100 });
  const after2 = await Certificate.findById(c._id);
  for (const k of ['score', 'percentage', 'correctCount', 'totalQuestions', 'domainNameSnapshot', 'levelNameSnapshot', 'certificateId', 'issuedAt']) {
    assert.deepEqual(after2[k], c[k], k);
  }
  assert.equal(String(after2.user), String(c.user));
});

// =============== issuance service ===============
test('issuance: a passing finalized attempt gets a certificate matching it exactly', async () => {
  const c = await candidate('Cand Test', A);
  const attempt = await makeAttempt(c.id, A, L[2], 1, { correctCount: 7, score: 7, percentage: 87.5, totalQuestions: 8, questions: Array.from({ length: 8 }, fakeQ) });
  const cert = await certSvc.issueCertificateForAttempt(attempt._id);
  assert.deepEqual(
    [String(cert.user), String(cert.domain), String(cert.level), String(cert.assessmentAttempt)],
    [String(c.id), String(A._id), String(L[2]._id), String(attempt._id)]
  );
  assert.deepEqual([cert.score, cert.percentage, cert.correctCount, cert.totalQuestions], [7, 87.5, 7, 8]);
  assert.deepEqual([cert.domainNameSnapshot, cert.levelNameSnapshot, cert.levelNumberSnapshot], ['CDomain A', 'A-Level 2', 2]);
  assert.match(cert.certificateId, CERTIFICATE_ID_RE);
  assert.equal(await Certificate.countDocuments({ user: c.id }), 1);
});

test('issuance: expired-but-passed attempts qualify; failed, in-progress, foreign, missing and inconsistent ones do not', async () => {
  const c = await candidate('Cand Test', A);
  const other = await candidate('Other Person', A);

  const expiredPass = await makeAttempt(c.id, A, L[1], 1, { status: 'expired' });
  assert.ok(await certSvc.issueCertificateForAttempt(expiredPass._id));

  const fail = await makeAttempt(c.id, A, L[2], 1, failed);
  await assert.rejects(certSvc.issueCertificateForAttempt(fail._id), (e) => e.statusCode === 409);
  const active = await makeAttempt(c.id, A, L[3], 1, inProgress);
  await assert.rejects(certSvc.issueCertificateForAttempt(active._id), (e) => e.statusCode === 409);

  const pass = await makeAttempt(other.id, A, L[1], 1);
  await assert.rejects(certSvc.issueCertificateForAttempt(pass._id, { expectedUserId: c.id }), (e) => e.statusCode === 403);
  await assert.rejects(certSvc.issueCertificateForAttempt(ghost()), (e) => e.statusCode === 404);
  await assert.rejects(certSvc.issueCertificateForAttempt('nope'), (e) => e.statusCode === 400);

  const wrongDomain = await makeAttempt(other.id, B, L[2], 9); // level L2 belongs to domain A, not B
  await assert.rejects(certSvc.issueCertificateForAttempt(wrongDomain._id), (e) => e.statusCode === 409);

  assert.equal(await Certificate.countDocuments({ user: c.id }), 1); // only the expired-but-passed one
  assert.equal(await Certificate.countDocuments({ user: other.id }), 0);
});

test('issuance: repeating it, or passing the level again, returns the existing certificate untouched', async () => {
  const c = await candidate('Cand Test', A);
  const first = await makeAttempt(c.id, A, L[1], 1, { percentage: 75 });
  const cert1 = await certSvc.issueCertificateForAttempt(first._id);
  const again = await certSvc.issueCertificateForAttempt(first._id);
  assert.equal(String(again._id), String(cert1._id));

  const retake = await makeAttempt(c.id, A, L[1], 2, { correctCount: 4, score: 4, percentage: 100 }); // better retake
  const cert2 = await certSvc.issueCertificateForAttempt(retake._id);
  assert.equal(String(cert2._id), String(cert1._id));
  const stored = await Certificate.findById(cert1._id);
  assert.equal(String(stored.assessmentAttempt), String(first._id)); // still earned by the first pass
  assert.equal(stored.percentage, 75); // not overwritten by the better retake
  assert.equal(await Certificate.countDocuments({ user: c.id }), 1);
});

test('issuance: concurrent requests never create duplicates', async () => {
  const c = await candidate('Cand Test', A);
  const a1 = await makeAttempt(c.id, A, L[1], 1);
  const a2 = await makeAttempt(c.id, A, L[1], 2);
  const results = await Promise.all([
    ...Array.from({ length: 6 }, () => certSvc.issueCertificateForAttempt(a1._id)),
    ...Array.from({ length: 4 }, () => certSvc.issueCertificateForAttempt(a2._id)),
  ]);
  assert.equal(new Set(results.map((r) => String(r._id))).size, 1);
  assert.equal(await Certificate.countDocuments({ user: c.id, level: L[1]._id }), 1);
});

test('issuance: a duplicate-key failure falls back to the existing certificate', async () => {
  const c = await candidate('Cand Test', A);
  const attempt = await makeAttempt(c.id, A, L[1], 1);
  const existing = await certSvc.issueCertificateForAttempt(attempt._id);
  // Simulate losing the race: both "already exists?" lookups miss, so create() hits the unique index.
  mock.method(Certificate, 'findOne', async () => null, { times: 2 });
  const result = await certSvc.issueCertificateForAttempt(attempt._id);
  assert.equal(String(result._id), String(existing._id));
  assert.equal(await Certificate.countDocuments({ user: c.id }), 1);
});

test('issuance: scores come from the stored attempt, not from live data', async () => {
  const c = await candidate('Cand Test', A);
  const attempt = await makeAttempt(c.id, A, L[3], 1, { correctCount: 3, score: 3, percentage: 75 });
  await Question.updateMany({ level: L[3]._id }, { correctAnswer: 0 }); // live question bank changes must be irrelevant
  const cert = await certSvc.issueCertificateForAttempt(attempt._id);
  assert.deepEqual([cert.score, cert.percentage, cert.correctCount], [3, 75, 3]);
});

// =============== automatic issuance (integration with finalization) ===============
test('finalizing a passing assessment issues the certificate for that exact attempt; failing issues none', async () => {
  const c = await candidate('Cand Test', A);
  const failId = await begin(c, A, L[1]);
  await answerN(c, failId, 1);
  await submit(c, failId);
  assert.equal(await Certificate.countDocuments({ user: c.id }), 0);

  const passId = await begin(c, A, L[1]);
  await answerN(c, passId, 4);
  const result = (await (await submit(c, passId)).json()).data.result;
  const certs = await certsOf(c.id);
  assert.equal(certs.length, 1);
  assert.equal(String(certs[0].assessmentAttempt), passId);
  assert.deepEqual([certs[0].score, certs[0].percentage, certs[0].correctCount, certs[0].totalQuestions], [result.score, result.percentage, result.correctCount, result.totalQuestions]);
  assert.equal(String((await Progress.findOne({ user: c.id, domain: A._id })).completedLevels[0]), String(L[1]._id)); // progression intact

  await submit(c, passId); // idempotent re-submit
  const retake = await begin(c, A, L[1]);
  await answerN(c, retake, 4);
  await submit(c, retake); // passing the same level again
  assert.equal(await Certificate.countDocuments({ user: c.id }), 1);
});

test('an expired-but-passing attempt finalized on read also gets its certificate', async () => {
  const c = await candidate('Cand Test', A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 3);
  await Attempt.updateOne({ _id: id }, { startedAt: new Date(Date.now() - 31 * 60000), expiresAt: new Date(Date.now() - 1000) });
  await get(c, `/api/assessments/${id}`);
  const certs = await certsOf(c.id);
  assert.equal(certs.length, 1);
  assert.equal(String(certs[0].assessmentAttempt), id);
});

test('a certificate failure never breaks finalization, and recovery issues it later', async () => {
  const c = await candidate('Cand Test', A);
  const id = await begin(c, A, L[1]);
  await answerN(c, id, 4);
  silence();
  mock.method(Certificate, 'create', async () => { throw new Error('simulated outage'); }, { times: 1 });
  const res = await submit(c, id);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).data.result.passed, true);
  const stored = await Attempt.findById(id);
  assert.deepEqual([stored.status, stored.passed, stored.correctCount], ['submitted', true, 4]); // attempt intact
  assert.equal(await Certificate.countDocuments({ user: c.id }), 0); // certificate missed
  assert.equal((await Progress.findOne({ user: c.id, domain: A._id })).completedLevels.length, 1);

  const list = await (await get(c, '/api/certificates')).json(); // reading certificates triggers recovery
  assert.equal(list.data.certificates.length, 1);
  assert.equal(String((await certsOf(c.id))[0].assessmentAttempt), id);
});

// =============== recovery ===============
test('recovery issues missing certificates from finalized passes only, without touching attempts', async () => {
  const c = await candidate('Cand Test', A, B);
  await makeAttempt(c.id, A, L[1], 1);
  await makeAttempt(c.id, A, L[2], 1, { status: 'expired' });
  await makeAttempt(c.id, B, BL1, 1);
  await makeAttempt(c.id, A, L[3], 1, failed); // failed
  await makeAttempt(c.id, A, L[3], 2, inProgress); // active
  const attemptsBefore = (await Attempt.find({ user: c.id }).sort({ _id: 1 })).map((a) => JSON.stringify(a.toObject()));

  const out = await certSvc.recoverCertificates(c.id);
  assert.deepEqual(out, { issued: 3, existing: 0, failed: 0 });
  assert.deepEqual((await certsOf(c.id)).map((x) => x.levelNumberSnapshot).sort(), [1, 1, 2]);

  const attemptsAfter = (await Attempt.find({ user: c.id }).sort({ _id: 1 })).map((a) => JSON.stringify(a.toObject()));
  assert.deepEqual(attemptsAfter, attemptsBefore); // nothing rescored or modified
});

test('recovery is idempotent and never modifies existing certificates', async () => {
  const c = await candidate('Cand Test', A);
  await makeAttempt(c.id, A, L[1], 1);
  await makeAttempt(c.id, A, L[2], 1);
  await certSvc.recoverCertificates(c.id);
  const snap = async () => (await Certificate.find({ user: c.id }).select('+verificationToken').sort({ _id: 1 })).map((x) => JSON.stringify(x.toObject()));
  const before2 = await snap();
  for (let i = 0; i < 3; i++) assert.deepEqual(await certSvc.recoverCertificates(c.id), { issued: 0, existing: 2, failed: 0 });
  assert.deepEqual(await snap(), before2);
});

test('recovery uses the earliest passing attempt of each level', async () => {
  const c = await candidate('Cand Test', A);
  const late = await makeAttempt(c.id, A, L[1], 5);
  const early = await makeAttempt(c.id, A, L[1], 2);
  await certSvc.recoverCertificates(c.id);
  const certs = await certsOf(c.id);
  assert.equal(certs.length, 1);
  assert.equal(String(certs[0].assessmentAttempt), String(early._id));
  assert.ok(late);
});

test('recovery relies on attempts, not on progress records', async () => {
  const c = await candidate('Cand Test', A);
  await Progress.create({ user: c.id, domain: A._id, completedLevels: [L[3]._id], highestClearedLevel: 0 }); // progress alone proves nothing
  await makeAttempt(c.id, A, L[1], 1); // an attempt with no progress record at all
  await certSvc.recoverCertificates(c.id);
  assert.deepEqual((await certsOf(c.id)).map((x) => x.levelNumberSnapshot), [1]);
});

test('recovery is scoped to the given candidate; reading certificates never recovers someone else', async () => {
  const alice = await candidate('Alice Brown', A);
  const bob = await candidate('Bob Stone', A);
  await makeAttempt(alice.id, A, L[1], 1);
  await makeAttempt(bob.id, A, L[2], 1);

  await get(bob, '/api/certificates'); // Bob's request
  assert.equal(await Certificate.countDocuments({ user: alice.id }), 0);
  assert.equal(await Certificate.countDocuments({ user: bob.id }), 1);

  await certSvc.recoverCertificates(alice.id);
  assert.equal(await Certificate.countDocuments({ user: alice.id }), 1);
  assert.equal(await Certificate.countDocuments({ user: bob.id }), 1);
});

test('recovery survives a failure on one certificate and reports it', async () => {
  const c = await candidate('Cand Test', A);
  await makeAttempt(c.id, A, L[1], 1);
  await makeAttempt(c.id, A, L[2], 1);
  silence();
  mock.method(Certificate, 'create', async () => { throw new Error('simulated outage'); }, { times: 1 });
  const first = await certSvc.recoverCertificates(c.id);
  assert.deepEqual([first.issued, first.failed], [1, 1]);
  const second = await certSvc.recoverCertificates(c.id); // the next run completes the job
  assert.deepEqual([second.issued, second.existing, second.failed], [1, 1, 0]);
  assert.equal(await Certificate.countDocuments({ user: c.id }), 2);
});

// =============== candidate APIs ===============
test('certificate APIs: 401 unauthenticated, 403 admin', async () => {
  for (const p of ['/api/certificates', '/api/certificates/SC-AAAA-AAAA-AAAA']) {
    assert.equal((await send('GET', p)).status, 401, p);
    assert.equal((await send('GET', p, undefined, admin)).status, 403, p);
  }
});

test('list: own certificates only, newest first, paginated, whitelisted, no secrets', async () => {
  const alice = await candidate('Alice Brown', A, B);
  const bob = await candidate('Bob Stone', A);
  await makeAttempt(alice.id, A, L[1], 1);
  await makeAttempt(alice.id, A, L[2], 1);
  await makeAttempt(alice.id, B, BL1, 1);
  await makeAttempt(bob.id, A, L[1], 1);
  await certSvc.recoverCertificates(alice.id);
  await certSvc.recoverCertificates(bob.id);
  // force a deterministic issuance order
  const ordered = await Certificate.find({ user: alice.id }).sort({ _id: 1 });
  for (const [i, cert] of ordered.entries()) await Certificate.collection.updateOne({ _id: cert._id }, { $set: { issuedAt: new Date(Date.UTC(2026, 1, 1 + i)) } });

  const res = await get(alice, '/api/certificates');
  const text = await res.text();
  const json = JSON.parse(text);
  assert.equal(res.status, 200);
  assert.equal(json.data.certificates.length, 3);
  assert.deepEqual(json.data.certificates.map((x) => x.certificateId), ordered.map((x) => x.certificateId).reverse());
  assert.deepEqual(json.data.pagination, { page: 1, limit: 10, total: 3, totalPages: 1 });
  assert.deepEqual(Object.keys(json.data.certificates[0]).sort(), ['certificateId', 'correctCount', 'domainId', 'domainName', 'issuedAt', 'levelId', 'levelName', 'levelNumber', 'percentage', 'score', 'totalQuestions']);
  assert.doesNotMatch(text, /verificationToken|"user"|"_id"|"__v"|assessmentAttempt|email|createdAt|updatedAt/);
  const bobsIds = (await certsOf(bob.id)).map((x) => x.certificateId);
  assert.ok(bobsIds.every((id) => !text.includes(id)));

  const page2 = (await (await get(alice, '/api/certificates?limit=2&page=2')).json()).data;
  assert.equal(page2.certificates.length, 1);
  assert.deepEqual(page2.pagination, { page: 2, limit: 2, total: 3, totalPages: 2 });
  for (const q of ['page=0', 'limit=0', 'limit=51', 'limit=abc', `userId=${bob.id}`, 'user=x']) {
    assert.equal((await get(alice, `/api/certificates?${q}`)).status, 400, q);
  }
});

test('list: empty for a candidate without certificates', async () => {
  const c = await candidate('Cand Test', A);
  const json = await (await get(c, '/api/certificates')).json();
  assert.deepEqual(json.data, { certificates: [], pagination: { page: 1, limit: 10, total: 0, totalPages: 0 } });
});

test('detail: own certificate only; 404 for others and unknown ids; 400 for malformed ids', async () => {
  const alice = await candidate('Alice Brown', A);
  const bob = await candidate('Bob Stone', A);
  await makeAttempt(alice.id, A, L[1], 1);
  await certSvc.recoverCertificates(alice.id);
  const cert = (await certsOf(alice.id))[0];

  const res = await get(alice, `/api/certificates/${cert.certificateId}`);
  const text = await res.text();
  const json = JSON.parse(text);
  assert.equal(res.status, 200);
  assert.equal(json.data.certificate.certificateId, cert.certificateId);
  assert.deepEqual(Object.keys(json.data.certificate).sort(), ['certificateId', 'correctCount', 'domainId', 'domainName', 'issuedAt', 'levelId', 'levelName', 'levelNumber', 'percentage', 'score', 'totalQuestions']);
  assert.doesNotMatch(text, /verificationToken|"user"|"_id"|"__v"|assessmentAttempt|email/);
  assert.equal((await get(alice, `/api/certificates/${cert.certificateId.toLowerCase()}`)).status, 200); // case-insensitive

  assert.equal((await get(bob, `/api/certificates/${cert.certificateId}`)).status, 404); // someone else's
  assert.equal((await get(alice, '/api/certificates/SC-AAAA-AAAA-AAAA')).status, 404); // well-formed but unknown
  for (const bad of ['not-an-id', 'SC-0000-0000-0000', String(cert._id), 'verify']) {
    assert.equal((await get(alice, `/api/certificates/${bad}`)).status, 400, bad);
  }
});

// =============== public verification ===============
test('verification: public, minimal, masked name, snapshot names, no leaks', async () => {
  const c = await candidate('Alice Brown', A);
  await makeAttempt(c.id, A, L[2], 1, { correctCount: 3, score: 3, percentage: 75 });
  await certSvc.recoverCertificates(c.id);
  const cert = (await certsOf(c.id))[0];
  const token = await tokenOf(cert.certificateId);

  const res = await send('GET', `/api/certificates/verify/${token}`); // no cookie at all
  const text = await res.text();
  const json = JSON.parse(text);
  assert.equal(res.status, 200);
  assert.deepEqual(json.data.certificate, {
    certificateId: cert.certificateId, status: 'valid', candidateName: 'A**** B.', domainName: 'CDomain A',
    levelName: 'A-Level 2', levelNumber: 2, score: 3, percentage: 75, issuedAt: json.data.certificate.issuedAt,
  });
  assert.equal(new Date(json.data.certificate.issuedAt).getTime(), cert.issuedAt.getTime());
  assert.doesNotMatch(text, new RegExp(`${c.email}|@|${token}|${c.id}|${cert._id}|assessmentAttempt|answers|questions|explanation|verificationToken|"user"|"_id"|domainId|levelId`));
  assert.ok(!text.includes('Alice') && !text.includes('Brown')); // full name is never shown
});

test('verification: unknown and malformed tokens get the same invalid response', async () => {
  const unknown = 'A'.repeat(43);
  for (const t of [unknown, 'short', 'x'.repeat(44), 'bad token!', '..%2F..']) {
    const res = await send('GET', `/api/certificates/verify/${encodeURIComponent(t)}`);
    const json = await res.json();
    assert.equal(res.status, 404, t);
    assert.deepEqual(json, { success: false, message: 'Invalid certificate', data: { status: 'invalid' } });
  }
  const c = await candidate('Cand Test', A);
  await makeAttempt(c.id, A, L[1], 1);
  await certSvc.recoverCertificates(c.id);
  const cert = (await certsOf(c.id))[0];
  assert.equal((await send('GET', `/api/certificates/verify/${cert.certificateId}`)).status, 404); // the public id is NOT a token
});

test('verification: single-word names are masked too', () => {
  assert.equal(certSvc.maskName('Cher'), 'C***');
  assert.equal(certSvc.maskName('Bo'), 'B*');
  assert.equal(certSvc.maskName('Alice Mary Brown'), 'A**** B.');
  assert.equal(certSvc.maskName(''), 'SkillCertify candidate');
  assert.equal(certSvc.maskName(undefined), 'SkillCertify candidate');
});

// =============== immutability ===============
test('renaming a domain or level later does not change issued certificates', async () => {
  const dom = await Domain.create({ name: 'CDomain Rename' });
  const lvl = await Level.create({ domain: dom._id, levelNumber: 1, name: 'Original Level Name' });
  const c = await candidate('Rena Mer', dom);
  await makeAttempt(c.id, dom, lvl, 1);
  await certSvc.recoverCertificates(c.id);
  const cert = (await certsOf(c.id))[0];
  const token = await tokenOf(cert.certificateId);

  await Domain.updateOne({ _id: dom._id }, { name: 'Renamed Domain' });
  await Level.updateOne({ _id: lvl._id }, { name: 'Renamed Level', levelNumber: 7 });

  const detail = (await (await get(c, `/api/certificates/${cert.certificateId}`)).json()).data.certificate;
  assert.deepEqual([detail.domainName, detail.levelName, detail.levelNumber], ['CDomain Rename', 'Original Level Name', 1]);
  const pub = (await (await send('GET', `/api/certificates/verify/${token}`)).json()).data.certificate;
  assert.deepEqual([pub.domainName, pub.levelName, pub.levelNumber], ['CDomain Rename', 'Original Level Name', 1]);
});

test('there are no update or delete routes for certificates', async () => {
  const c = await candidate('Cand Test', A);
  await makeAttempt(c.id, A, L[1], 1);
  await certSvc.recoverCertificates(c.id);
  const cert = (await certsOf(c.id))[0];
  const token = await tokenOf(cert.certificateId);
  const before2 = JSON.stringify((await Certificate.findById(cert._id)).toObject());

  for (const method of ['PUT', 'PATCH', 'DELETE', 'POST']) {
    for (const path of [`/api/certificates/${cert.certificateId}`, '/api/certificates', `/api/certificates/verify/${token}`]) {
      const res = await send(method, path, { score: 0, domainNameSnapshot: 'Hacked' }, c.cookie);
      assert.equal(res.status, 404, `${method} ${path}`);
    }
  }
  assert.equal(JSON.stringify((await Certificate.findById(cert._id)).toObject()), before2);
});

// =============== regression ===============
test('regression: failed attempts and progression keep working alongside certificates', async () => {
  const c = await candidate('Cand Test', A);
  const id1 = await begin(c, A, L[1]);
  await answerN(c, id1, 4);
  await submit(c, id1);
  assert.equal((await send('POST', '/api/assessments/start', { domainId: String(A._id), levelId: String(L[2]._id) }, c.cookie)).status, 201); // level 2 unlocked
  const prog = (await (await get(c, '/api/progress')).json()).data.progress[0];
  assert.equal(prog.highestClearedLevel, 1);
  const hist = (await (await get(c, '/api/assessments/history')).json()).data;
  assert.equal(hist.pagination.total, 1);
  assert.equal(await Certificate.countDocuments({ user: c.id }), 1);
});
