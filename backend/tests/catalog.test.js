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
const seedCatalog = require('../src/seeds/seedCatalog');

let server;
let base;
let admin;
let candidate;
const send = (method, path, body, cookie) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];
const A = (method, path, body) => send(method, `/api/admin${path}`, body, admin);

const goodQuestion = {
  questionText: 'Which keyword declares a module in Verilog?',
  options: ['module', 'class', 'function', 'package'],
  correctAnswer: 0,
  difficulty: 'easy',
};

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await mongoose.connection.dropDatabase();
  await Promise.all([User.init(), Domain.init(), Level.init(), Question.init()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  candidate = cookieOf(await send('POST', '/api/auth/register', { name: 'Cand', email: 'cand@example.com', password: 'Password123' }));
  await User.create({ name: 'Admin', email: 'admin@example.com', password: 'Password123', role: 'admin' });
  admin = cookieOf(await send('POST', '/api/auth/login', { email: 'admin@example.com', password: 'Password123' }));
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  server.close();
});

// ---------- security ----------
test('catalog endpoints: 401 unauthenticated, 403 candidate, 200 admin', async () => {
  for (const [m, p] of [['GET', '/domains'], ['POST', '/domains'], ['GET', '/questions'], ['POST', '/levels/abc/questions']]) {
    assert.equal((await send(m, `/api/admin${p}`, m === 'POST' ? {} : undefined)).status, 401, `${m} ${p}`);
    assert.equal((await send(m, `/api/admin${p}`, m === 'POST' ? {} : undefined, candidate)).status, 403, `${m} ${p}`);
  }
  assert.equal((await A('GET', '/domains')).status, 200);
});

// ---------- domains ----------
let verilog;
let dbms;
test('create domain: slug generated, duplicates rejected (any case/spacing)', async () => {
  const res = await A('POST', '/domains', { name: '  Verilog ', description: 'HDL' });
  const json = await res.json();
  assert.equal(res.status, 201);
  assert.equal(json.data.domain.name, 'Verilog');
  assert.equal(json.data.domain.slug, 'verilog');
  verilog = json.data.domain;
  dbms = (await (await A('POST', '/domains', { name: 'DBMS' })).json()).data.domain;
  assert.equal((await A('POST', '/domains', { name: 'VERILOG' })).status, 409);
  assert.equal((await A('POST', '/domains', { name: 'verilog ' })).status, 409);
});

test('invalid domain data rejected', async () => {
  for (const body of [{}, { name: 'x' }, { name: 123 }, { name: '!!!' }, { name: 'Valid', isActive: 'yes' }, { name: 'Valid', slug: 'hack' }, { name: 'Valid', description: 5 }]) {
    assert.equal((await A('POST', '/domains', body)).status, 400, JSON.stringify(body));
  }
});

test('list domains', async () => {
  const json = await (await A('GET', '/domains')).json();
  assert.deepEqual(json.data.domains.map((d) => d.slug), ['dbms', 'verilog']);
});

// ---------- levels ----------
let v1;
let d1;
test('create level; duplicate number in same domain rejected; same number in another domain allowed', async () => {
  const res = await A('POST', `/domains/${verilog.id}/levels`, { levelNumber: 1, name: 'Fundamentals' });
  assert.equal(res.status, 201);
  v1 = (await res.json()).data.level;
  assert.equal(v1.domain, verilog.id);
  assert.equal((await A('POST', `/domains/${verilog.id}/levels`, { levelNumber: 1, name: 'Again' })).status, 409);
  const other = await A('POST', `/domains/${dbms.id}/levels`, { levelNumber: 1, name: 'Fundamentals' });
  assert.equal(other.status, 201);
  d1 = (await other.json()).data.level;
  await A('POST', `/domains/${verilog.id}/levels`, { levelNumber: 2, name: 'Intermediate' });
});

test('level validation and invalid domain references', async () => {
  const ghost = new mongoose.Types.ObjectId().toString();
  assert.equal((await A('POST', `/domains/${ghost}/levels`, { levelNumber: 1, name: 'Nope' })).status, 404);
  assert.equal((await A('POST', '/domains/not-an-id/levels', { levelNumber: 1, name: 'Nope' })).status, 400);
  assert.equal((await A('GET', `/domains/${ghost}/levels`)).status, 404);
  for (const body of [{}, { levelNumber: 0, name: 'Bad' }, { levelNumber: -1, name: 'Bad' }, { levelNumber: 1.5, name: 'Bad' }, { levelNumber: '2', name: 'Bad' }, { levelNumber: 3 }, { levelNumber: 3, name: 'Ok', domain: ghost }]) {
    assert.equal((await A('POST', `/domains/${verilog.id}/levels`, body)).status, 400, JSON.stringify(body));
  }
  // model-level guard (e.g. for scripts): a level can't point at a nonexistent domain
  await assert.rejects(Level.create({ domain: ghost, levelNumber: 9, name: 'Orphan' }), /Domain does not exist/);
});

test('list levels ordered by number and scoped to the domain', async () => {
  const json = await (await A('GET', `/domains/${verilog.id}/levels`)).json();
  assert.deepEqual(json.data.levels.map((l) => l.levelNumber), [1, 2]);
  const other = await (await A('GET', `/domains/${dbms.id}/levels`)).json();
  assert.equal(other.data.levels.length, 1);
});

// ---------- questions ----------
test('create valid MCQ; domain derived from level', async () => {
  const res = await A('POST', `/levels/${v1.id}/questions`, goodQuestion);
  const json = await res.json();
  assert.equal(res.status, 201);
  assert.equal(json.data.question.domain, verilog.id);
  assert.equal(json.data.question.level, v1.id);
  assert.equal(json.data.question.correctAnswer, 0);
  assert.equal((await A('POST', `/levels/${v1.id}/questions`, goodQuestion)).status, 409); // same text, same level
});

test('invalid options, answer, difficulty and unexpected fields rejected', async () => {
  const bad = [
    { ...goodQuestion, options: ['a', 'b', 'c'] },
    { ...goodQuestion, options: ['a', 'b', 'c', 'd', 'e'] },
    { ...goodQuestion, options: ['a', 'b', 'c', ''] },
    { ...goodQuestion, options: ['a', 'b', 'c', 5] },
    { ...goodQuestion, options: ['same', 'Same', 'c', 'd'] },
    { ...goodQuestion, options: 'a,b,c,d' },
    { ...goodQuestion, correctAnswer: 4 },
    { ...goodQuestion, correctAnswer: -1 },
    { ...goodQuestion, correctAnswer: '0' },
    { ...goodQuestion, correctAnswer: undefined },
    { ...goodQuestion, difficulty: 'impossible' },
    { ...goodQuestion, questionText: 'abc' },
    { ...goodQuestion, domain: dbms.id },
    { ...goodQuestion, source: 'ai' },
  ];
  for (const body of bad) assert.equal((await A('POST', `/levels/${v1.id}/questions`, { ...body, questionText: body.questionText === 'abc' ? 'abc' : `${body.questionText} #${Math.random()}` })).status, 400, JSON.stringify(body));
});

test('invalid level references', async () => {
  const ghost = new mongoose.Types.ObjectId().toString();
  assert.equal((await A('POST', `/levels/${ghost}/questions`, goodQuestion)).status, 404);
  assert.equal((await A('POST', '/levels/zzz/questions', goodQuestion)).status, 400);
});

test('model rejects a level that belongs to a different domain', async () => {
  await assert.rejects(
    Question.create({ ...goodQuestion, questionText: 'Mismatched domain question', domain: dbms.id, level: v1.id, correctAnswer: 0 }),
    /Level does not belong to the given domain/
  );
  await assert.rejects(
    Question.create({ ...goodQuestion, questionText: 'Ghost level question', domain: verilog.id, level: new mongoose.Types.ObjectId() }),
    /Level does not exist/
  );
});

test('answer key is hidden by default at the model level', async () => {
  const q = await Question.findOne({ level: v1.id });
  assert.equal(q.correctAnswer, undefined);
  assert.equal(q.explanation, undefined);
  const withKey = await Question.findOne({ level: v1.id }).select('+correctAnswer');
  assert.equal(withKey.correctAnswer, 0);
});

test('list questions: pagination and filters (admin)', async () => {
  for (let i = 0; i < 4; i++) {
    await A('POST', `/levels/${d1.id}/questions`, { ...goodQuestion, questionText: `DBMS question number ${i}`, options: ['w', 'x', 'y', 'z'], correctAnswer: i % 4 });
  }
  const page1 = await (await A('GET', '/questions?limit=2&page=1')).json();
  assert.equal(page1.data.items.length, 2);
  assert.equal(page1.data.total, 5);
  assert.equal(page1.data.totalPages, 3);
  const filtered = await (await A('GET', `/questions?levelId=${d1.id}`)).json();
  assert.equal(filtered.data.total, 4);
  assert.ok(filtered.data.items.every((q) => q.domain === dbms.id));
  for (const qs of ['page=0', 'limit=101', 'limit=abc', 'levelId=bad', 'difficulty=nope']) {
    assert.equal((await A('GET', `/questions?${qs}`)).status, 400, qs);
  }
});

// ---------- seed ----------
test('seed: runs, is idempotent, and leaves unrelated data untouched', async () => {
  await mongoose.connection.dropDatabase();
  await Promise.all([Domain.init(), Level.init(), Question.init()]);
  const custom = await Domain.create({ name: 'Custom Domain', description: 'keep me' });
  const customLevel = await Level.create({ domain: custom._id, levelNumber: 1, name: 'Mine' });
  const edited = await Domain.create({ name: 'Verilog', description: 'admin edited description' });

  const first = await seedCatalog();
  assert.equal(first.domainsCreated, 2); // Verilog already existed
  assert.equal(first.levelsCreated, 9);
  assert.equal(first.questionsCreated, 27);

  const counts = async () => [await Domain.countDocuments(), await Level.countDocuments(), await Question.countDocuments()];
  assert.deepEqual(await counts(), [4, 10, 27]);

  const second = await seedCatalog();
  assert.deepEqual(second, { domainsCreated: 0, levelsCreated: 0, questionsCreated: 0 });
  assert.deepEqual(await counts(), [4, 10, 27]);

  assert.ok(await Domain.exists({ _id: custom._id }));
  assert.ok(await Level.exists({ _id: customLevel._id }));
  assert.equal((await Domain.findById(edited._id)).description, 'admin edited description'); // not overwritten

  // every seeded question: valid answer index, level belongs to its domain
  const qs = await Question.find().select('+correctAnswer').populate('level');
  for (const q of qs) {
    assert.ok(q.correctAnswer >= 0 && q.correctAnswer < 4);
    assert.equal(String(q.level.domain), String(q.domain));
  }
});
