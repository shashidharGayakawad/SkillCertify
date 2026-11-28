process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/User');
const Domain = require('../src/models/Domain');
const Level = require('../src/models/Level');
const Question = require('../src/models/Question');
const Enrollment = require('../src/models/CandidateDomainEnrollment');

let server;
let base;
let alice;
let bob;
let admin;
let verilog;
let dbms;
let hidden;
const send = (method, path, body, cookie) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];
const register = async (name, email) => cookieOf(await send('POST', '/api/auth/register', { name, email, password: 'Password123' }));
const ghost = () => new mongoose.Types.ObjectId().toString();

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.init(), Domain.init(), Level.init(), Question.init(), Enrollment.init()]);

  verilog = await Domain.create({ name: 'Verilog', description: 'HDL' });
  dbms = await Domain.create({ name: 'DBMS' });
  hidden = await Domain.create({ name: 'Hidden Domain', isActive: false });
  // created out of order, with one inactive level
  const l2 = await Level.create({ domain: verilog._id, levelNumber: 2, name: 'Intermediate' });
  await Level.create({ domain: verilog._id, levelNumber: 1, name: 'Fundamentals' });
  await Level.create({ domain: verilog._id, levelNumber: 3, name: 'Retired', isActive: false });
  await Level.create({ domain: hidden._id, levelNumber: 1, name: 'Nope' });
  await Question.create({
    domain: verilog._id, level: l2._id, questionText: 'Secret question text here',
    options: ['a', 'b', 'c', 'd'], correctAnswer: 2, explanation: 'secret explanation',
  });

  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  alice = await register('Alice', 'alice@example.com');
  bob = await register('Bob', 'bob@example.com');
  await User.create({ name: 'Admin', email: 'admin@example.com', password: 'Password123', role: 'admin' });
  admin = cookieOf(await send('POST', '/api/auth/login', { email: 'admin@example.com', password: 'Password123' }));
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

// ---------- catalog ----------
test('catalog requires authentication', async () => {
  for (const p of ['/api/domains', `/api/domains/${verilog.id}`, `/api/domains/${verilog.id}/levels`]) {
    assert.equal((await send('GET', p)).status, 401, p);
  }
});

test('list active domains only, with safe fields', async () => {
  const res = await send('GET', '/api/domains', undefined, alice);
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(json.data.domains.map((d) => d.slug), ['dbms', 'verilog']);
  assert.deepEqual(Object.keys(json.data.domains[0]).sort(), ['description', 'id', 'name', 'slug']);
});

test('domain details; inactive, unknown and invalid ids', async () => {
  const ok = await send('GET', `/api/domains/${verilog.id}`, undefined, alice);
  assert.equal((await ok.json()).data.domain.name, 'Verilog');
  assert.equal((await send('GET', `/api/domains/${hidden.id}`, undefined, alice)).status, 404);
  assert.equal((await send('GET', `/api/domains/${ghost()}`, undefined, alice)).status, 404);
  assert.equal((await send('GET', '/api/domains/not-an-id', undefined, alice)).status, 400);
});

test('levels: ordered, inactive excluded, bad domains handled', async () => {
  const json = await (await send('GET', `/api/domains/${verilog.id}/levels`, undefined, alice)).json();
  assert.deepEqual(json.data.levels.map((l) => l.levelNumber), [1, 2]);
  assert.equal((await send('GET', `/api/domains/${hidden.id}/levels`, undefined, alice)).status, 404);
  assert.equal((await send('GET', `/api/domains/${ghost()}/levels`, undefined, alice)).status, 404);
  assert.equal((await send('GET', '/api/domains/xyz/levels', undefined, alice)).status, 400);
});

test('catalog responses never expose answers, explanations or questions', async () => {
  await send('POST', '/api/candidate/domains', { domainId: verilog.id }, alice);
  const bodies = [];
  for (const p of ['/api/domains', `/api/domains/${verilog.id}`, `/api/domains/${verilog.id}/levels`, '/api/candidate/domains']) {
    bodies.push(await (await send('GET', p, undefined, alice)).text());
  }
  for (const text of bodies) assert.doesNotMatch(text, /correctAnswer|explanation|Secret question|secret/i);
  await send('DELETE', `/api/candidate/domains/${verilog.id}`, undefined, alice);
});

// ---------- enrollment ----------
test('enrollment endpoints: 401 unauthenticated, 403 admin', async () => {
  for (const [m, p, b] of [['GET', '/api/candidate/domains'], ['POST', '/api/candidate/domains', { domainId: verilog.id }], ['DELETE', `/api/candidate/domains/${verilog.id}`]]) {
    assert.equal((await send(m, p, b)).status, 401, `${m} unauth`);
    assert.equal((await send(m, p, b, admin)).status, 403, `${m} admin`);
  }
});

test('enroll: 201 first time, 200 and no duplicate on repeat (even concurrently)', async () => {
  const first = await send('POST', '/api/candidate/domains', { domainId: verilog.id }, alice);
  const json = await first.json();
  assert.equal(first.status, 201);
  assert.equal(json.data.alreadyEnrolled, false);
  assert.equal(json.data.enrollment.domain.slug, 'verilog');

  const again = await send('POST', '/api/candidate/domains', { domainId: verilog.id }, alice);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).data.alreadyEnrolled, true);

  await Promise.all([1, 2, 3].map(() => send('POST', '/api/candidate/domains', { domainId: dbms.id }, alice)));
  const aliceId = (await User.findOne({ email: 'alice@example.com' }))._id;
  assert.equal(await Enrollment.countDocuments({ user: aliceId }), 2);
});

test('enroll validation: inactive, unknown, invalid id, bad body, unexpected fields', async () => {
  const post = (b) => send('POST', '/api/candidate/domains', b, bob);
  assert.equal((await post({ domainId: hidden.id })).status, 404);
  assert.equal((await post({ domainId: ghost() })).status, 404);
  for (const body of [{ domainId: 'nope' }, {}, { domainId: 123 }, { domainId: { $gt: '' } }, [], { domainId: verilog.id, extra: 1 }]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(await Enrollment.countDocuments({ domain: hidden._id }), 0);
});

test('client cannot supply a user id', async () => {
  const aliceId = String((await User.findOne({ email: 'alice@example.com' }))._id);
  const bobId = String((await User.findOne({ email: 'bob@example.com' }))._id);
  for (const body of [{ domainId: verilog.id, user: aliceId }, { domainId: verilog.id, userId: aliceId }]) {
    assert.equal((await send('POST', '/api/candidate/domains', body, bob)).status, 400);
  }
  assert.equal(await Enrollment.countDocuments({ user: bobId }), 0);
});

test("listing returns only the caller's enrollments, with active levels", async () => {
  const a = await (await send('GET', '/api/candidate/domains', undefined, alice)).json();
  assert.deepEqual(a.data.enrollments.map((e) => e.domain.slug), ['verilog', 'dbms']);
  const v = a.data.enrollments.find((e) => e.domain.slug === 'verilog');
  assert.deepEqual(v.levels.map((l) => l.levelNumber), [1, 2]);
  assert.equal(v.available, true);

  const b = await (await send('GET', '/api/candidate/domains', undefined, bob)).json();
  assert.deepEqual(b.data.enrollments, []);

  await send('POST', '/api/candidate/domains', { domainId: dbms.id }, bob);
  const b2 = await (await send('GET', '/api/candidate/domains', undefined, bob)).json();
  assert.deepEqual(b2.data.enrollments.map((e) => e.domain.slug), ['dbms']);
});

test('a domain deactivated after enrollment is flagged and shows no levels', async () => {
  await Domain.updateOne({ _id: dbms._id }, { isActive: false });
  const a = await (await send('GET', '/api/candidate/domains', undefined, alice)).json();
  const d = a.data.enrollments.find((e) => e.domain.slug === 'dbms');
  assert.equal(d.available, false);
  assert.deepEqual(d.levels, []);
  await Domain.updateOne({ _id: dbms._id }, { isActive: true });
});

test('removing enrollments: own only, 404 when not enrolled, 400 for bad id', async () => {
  // Bob cannot remove Alice's enrollment: for Bob, Verilog simply isn't enrolled
  assert.equal((await send('DELETE', `/api/candidate/domains/${verilog.id}`, undefined, bob)).status, 404);
  const aliceId = (await User.findOne({ email: 'alice@example.com' }))._id;
  assert.ok(await Enrollment.exists({ user: aliceId, domain: verilog._id }));

  assert.equal((await send('DELETE', `/api/candidate/domains/${verilog.id}`, undefined, alice)).status, 200);
  assert.equal((await send('DELETE', `/api/candidate/domains/${verilog.id}`, undefined, alice)).status, 404);
  assert.equal((await send('DELETE', `/api/candidate/domains/${ghost()}`, undefined, alice)).status, 404);
  assert.equal((await send('DELETE', '/api/candidate/domains/bad', undefined, alice)).status, 400);
  assert.equal(await Enrollment.countDocuments({ user: aliceId }), 1); // dbms still there
});
