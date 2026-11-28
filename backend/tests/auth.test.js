// Use a separate database so tests never touch real data.
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/skillcertify_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/User');

let server;
let base;
const post = (path, body, cookie) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(body),
  });
const get = (path, cookie) => fetch(base + path, { headers: cookie ? { Cookie: cookie } : {} });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];

const candidate = { name: 'Test User', email: 'Test@Example.com', password: 'Password123' };

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await User.deleteMany({});
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

test('register candidate: normalized email, no password returned, role forced to candidate', async () => {
  const res = await post('/api/auth/register', { ...candidate, role: 'admin' });
  const json = await res.json();
  assert.equal(res.status, 201);
  assert.equal(json.data.user.email, 'test@example.com');
  assert.equal(json.data.user.role, 'candidate');
  assert.equal(json.data.user.password, undefined);
  const stored = await User.findOne({ email: 'test@example.com' }).select('+password');
  assert.notEqual(stored.password, candidate.password);
  assert.match(stored.password, /^\$2[aby]\$/);
});

test('duplicate registration rejected (case-insensitive)', async () => {
  const res = await post('/api/auth/register', { ...candidate, email: 'TEST@example.com' });
  assert.equal(res.status, 409);
});

test('invalid registration input rejected', async () => {
  const bad = [
    {},
    { ...candidate, email: 'nope' },
    { ...candidate, password: 'short' },
    { ...candidate, password: 'onlyletters' },
    { ...candidate, email: { $gt: '' } },
  ];
  for (const body of bad) assert.equal((await post('/api/auth/register', body)).status, 400);
});

test('login success sets httpOnly cookie', async () => {
  const res = await post('/api/auth/login', { email: 'test@example.com', password: 'Password123' });
  assert.equal(res.status, 200);
  assert.match(res.headers.getSetCookie()[0], /HttpOnly/i);
});

test('invalid login: same generic error for wrong password and unknown email', async () => {
  const a = await post('/api/auth/login', { email: 'test@example.com', password: 'WrongPass1' });
  const b = await post('/api/auth/login', { email: 'ghost@example.com', password: 'WrongPass1' });
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.deepEqual(await a.json(), await b.json());
});

test('/me requires authentication', async () => {
  assert.equal((await get('/api/auth/me')).status, 401);
  assert.equal((await get('/api/auth/me', 'token=garbage')).status, 401);
});

test('/me returns safe profile; RBAC enforced; logout clears cookie', async () => {
  const login = await post('/api/auth/login', { email: 'test@example.com', password: 'Password123' });
  const cookie = cookieOf(login);

  const me = await get('/api/auth/me', cookie);
  const json = await me.json();
  assert.equal(me.status, 200);
  assert.equal(json.data.user.email, 'test@example.com');
  assert.equal(json.data.user.password, undefined);

  assert.equal((await get('/api/admin/ping', cookie)).status, 403); // candidate blocked
  assert.equal((await get('/api/admin/ping')).status, 401);

  await User.create({ name: 'Admin', email: 'admin@example.com', password: 'Password123', role: 'admin' });
  const adminCookie = cookieOf(await post('/api/auth/login', { email: 'admin@example.com', password: 'Password123' }));
  assert.equal((await get('/api/admin/ping', adminCookie)).status, 200);

  const out = await post('/api/auth/logout', {}, cookie);
  assert.equal(out.status, 200);
  assert.match(out.headers.getSetCookie()[0], /token=;/);
});
