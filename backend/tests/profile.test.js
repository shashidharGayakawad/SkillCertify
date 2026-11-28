process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/User');
const CandidateProfile = require('../src/models/CandidateProfile');

let server;
let base;
const send = (method, path, body, cookie) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];
const register = async (name, email) =>
  cookieOf(await send('POST', '/api/auth/register', { name, email, password: 'Password123' }));

let alice;
let bob;
let admin;

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await User.deleteMany({});
  await CandidateProfile.deleteMany({});
  await CandidateProfile.init(); // make sure the unique index exists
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

test('profile endpoints require authentication', async () => {
  assert.equal((await send('GET', '/api/profile')).status, 401);
  assert.equal((await send('PUT', '/api/profile', { bio: 'x' })).status, 401);
});

test('admins cannot use candidate profile endpoints', async () => {
  assert.equal((await send('GET', '/api/profile', undefined, admin)).status, 403);
  assert.equal((await send('PUT', '/api/profile', { bio: 'x' }, admin)).status, 403);
});

test('first GET initializes an empty profile; only one profile per user', async () => {
  const res = await send('GET', '/api/profile', undefined, alice);
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(json.data.profile.skills, []);
  assert.equal(json.data.profile.graduationYear, null);
  assert.equal(json.data.profile.user, undefined);

  await Promise.all([send('GET', '/api/profile', undefined, alice), send('GET', '/api/profile', undefined, alice)]);
  const alicesId = (await User.findOne({ email: 'alice@example.com' }))._id;
  assert.equal(await CandidateProfile.countDocuments({ user: alicesId }), 1);
});

test('update profile fields and read them back', async () => {
  const body = {
    college: ' IIT Madras ',
    degree: 'B.Tech',
    branch: 'ECE',
    graduationYear: 2027,
    bio: 'Loves RTL design.',
    skills: ['Verilog', 'verilog', ' SystemVerilog '],
  };
  const res = await send('PUT', '/api/profile', body, alice);
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.data.profile.college, 'IIT Madras');
  assert.deepEqual(json.data.profile.skills, ['Verilog', 'SystemVerilog']);

  const again = await (await send('GET', '/api/profile', undefined, alice)).json();
  assert.equal(again.data.profile.graduationYear, 2027);

  // partial update keeps other fields
  await send('PUT', '/api/profile', { bio: 'Updated' }, alice);
  const after2 = await (await send('GET', '/api/profile', undefined, alice)).json();
  assert.equal(after2.data.profile.bio, 'Updated');
  assert.equal(after2.data.profile.college, 'IIT Madras');
});

test('invalid data is rejected', async () => {
  const bad = [
    {},
    [],
    { college: 123 },
    { bio: 'x'.repeat(501) },
    { graduationYear: '2027' },
    { graduationYear: 1900 },
    { graduationYear: 2027.5 },
    { skills: 'Verilog' },
    { skills: [1, 2] },
    { skills: [''] },
    { skills: Array(31).fill('a') },
    { college: { $gt: '' } },
  ];
  for (const body of bad) assert.equal((await send('PUT', '/api/profile', body, alice)).status, 400, JSON.stringify(body));
});

test('unexpected fields are rejected (mass assignment)', async () => {
  const bobsId = (await User.findOne({ email: 'bob@example.com' }))._id;
  for (const body of [{ role: 'admin' }, { user: String(bobsId) }, { email: 'x@y.com' }, { password: 'Hacked123' }, { bio: 'ok', role: 'admin' }]) {
    assert.equal((await send('PUT', '/api/profile', body, alice)).status, 400, JSON.stringify(body));
  }
  const alicesUser = await User.findOne({ email: 'alice@example.com' });
  assert.equal(alicesUser.role, 'candidate');
  assert.equal(alicesUser.email, 'alice@example.com');
  assert.equal(await CandidateProfile.countDocuments({ user: bobsId }), 0); // Alice never touched Bob's profile
});

test("candidates only ever see and edit their own profile", async () => {
  await send('PUT', '/api/profile', { bio: 'Bob here' }, bob);
  const a = await (await send('GET', '/api/profile', undefined, alice)).json();
  const b = await (await send('GET', '/api/profile', undefined, bob)).json();
  assert.equal(a.data.profile.bio, 'Updated');
  assert.equal(b.data.profile.bio, 'Bob here');
  // a user id in the URL or query string is ignored
  const sneaky = await (await send('GET', `/api/profile?user=${(await User.findOne({ email: 'bob@example.com' }))._id}`, undefined, alice)).json();
  assert.equal(sneaky.data.profile.bio, 'Updated');
});
