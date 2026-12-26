const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const path = require('node:path');
require('ts-node').register({ transpileOnly: true, compilerOptions: { module: 'CommonJS', moduleResolution: 'node' } });
const audit = require('../lib/attendance-audit');
const links = require('../lib/homework-links');
const day = '2026-10-01';
let clock = '2026-10-01T16:59:59Z';
const student = { role: 'student', approvalStatus: 'approved', classId: 'a' };
let actor = { ...student, id: 's' };
const url = id => `https://www.apeuni.com/practice/answer_item?model=read_alouds&answer_id=${id}`;
const data = {
  users: { s: student, absent: student, other: { ...student, classId: 'b' }, pending: { ...student, approvalStatus: 'pending' }, later: { ...student, approvedAt: '2026-10-01T17:00:00Z' } },
  classes: { a: { teacherId: 't' }, b: { teacherId: 'u' } },
  homework: { legacy: { userId: 's', date: '2026-09-20', submissions: [{ link: url(1) }] } },
};
for (let i = 0; i < 25; i++) {
  data.users[i] = student;
  data.homework[i] = { userId: String(i), date: day, submissions: [{ link: url(2) }] };
}
function collection(name, filters = []) {
  const rows = data[name];
  return {
    where: (k, op, v) => collection(name, [...filters, row => row[k] === v]),
    select() { return this; },
    doc(id) { return { id, name, exists: !!rows[id], ref: { id, name }, data: () => structuredClone(rows[id]) }; },
    get() {
      const docs = Object.keys(rows).filter(id => filters.every(f => f(rows[id]))).map(id => this.doc(id));
      return { docs, empty: !docs.length };
    },
  };
}
const write = (ref, changes) => Object.assign(data[ref.name], { [ref.id]: { ...data[ref.name][ref.id], ...changes } });
// Simulate serialized commit order, not Firestore's lock implementation.
let queue = Promise.resolve();
const db = { collection, getAll: (...refs) => refs.slice(0, -1), runTransaction(fn) {
  const result = queue.then(() => fn({ get: q => q.get ? q.get() : q, getAll: (...docs) => docs.filter(d => !d.fieldMask), set: write, update: write }));
  queue = result.catch(() => {});
  return result;
} };
class AccessError extends Error { constructor(message, status = 403) { super(message); this.status = status; } }
const mocks = {
  'next/server': { NextResponse: { json: value => value } },
  'firebase-admin/firestore': { Timestamp: { now: () => clock } },
  '@/lib/server/firebase-admin': { adminDb: () => db },
  '@/lib/server/access': { currentAccount: () => actor, checkOrigin() {}, AccessError, apiError: err => { if (!(err instanceof AccessError)) throw err; return err; } },
  '@/lib/learning-access': require('../lib/learning-access'), '@/lib/homework-links': links,
  '@/lib/attendance-audit': { ...audit, vietnamDate: (now = new Date(clock)) => audit.vietnamDate(now) },
};
function load(name) {
  const source = fs.readFileSync(path.resolve(__dirname, `../app/api/learning/${name}/route.ts`), 'utf8');
  const out = {};
  new Function('require', 'exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText)(n => mocks[n] || require(n), out);
  return out;
}
const hw = load('homework');
const missing = load('missing');
const report = () => missing.GET({ url: `https://example.org/?date=${day}` });
const post = (link, date = day) => hw.POST({ json: () => ({ date, submissions: [{ link }] }) });
const current = () => data.homework[`s_${day}`].submissions[0];
const edit = link => hw.PATCH({ json: () => ({ ...current(), originalLink: current().link, link }) });
(async () => {
  assert.equal((await report()).status, 403);
  assert.equal((await post(url(2), '2026-10-02')).status, 409);
  assert.match((await post(`RA#2 ${url('001')}&share=yes`)).message, /20\/09\/2026/);
  assert.equal((await post(url(''))).status, 400);
  const pair = await Promise.all([post(url(2)), post(url(2))]);
  assert.deepEqual(pair.map(r => r.status || 200).sort(), [200, 409]);
  assert.equal((await edit(url(1))).status, 409);
  assert.equal((await edit(url(3))).link, url(3));
  const snapshot = structuredClone(data.homework);
  clock = '2026-10-01T17:00:00Z';
  assert.equal((await post(url(4))).status, 409);
  assert.equal((await edit(url(4))).status, 409);
  assert.equal((await post(url(2), '2026-10-02')).status, 409);
  assert.deepEqual(data.homework, snapshot);
  actor = data.users.t = { role: 'teacher', id: 't', assignedFeedbackTypes: ['Read aloud'] };
  const feedback = load('feedback');
  const saved = await feedback.POST({ json: () => ({ documentId: `s_${day}`, submissionId: current().id, feedback: 'Đã xem' }) });
  assert.equal(saved.success, true);
  assert.equal(current().feedback, 'Đã xem');
  assert.equal(current().link, url(3));
  for (actor of [{ role: 'teacher', id: 't' }, { role: 'assistant', assignedClassIds: ['a'], supportingTeacherId: 'u' }, { role: 'assistant', supportingTeacherId: 't' }]) {
    const result = await report();
    assert.equal(result.total, 27);
    assert.deepEqual(result.missing.map(s => s.id), ['absent']);
  }
  actor = { role: 'assistant' };
  assert.equal((await report()).status, 403);
  for (const role of ['admin', 'admin_support']) {
    actor = { role };
    assert.deepEqual((await report()).missing.map(s => s.id), ['absent', 'other']);
  }
  const change = (ids, excluded) => missing.PATCH({ json: () => ({ ids, excluded }) });
  const before = structuredClone(data.homework);
  actor = { role: 'student', id: 's' };
  assert.equal((await change(['absent'], true)).status, 403);
  for (actor of [data.users.t, { id: 'as', role: 'assistant', assignedClassIds: ['a'], supportingTeacherId: 'u' }, { id: 'as', role: 'assistant', supportingTeacherId: 't' }]) {
    data.users[actor.id] = actor;
    assert.deepEqual((await report()).excluded, []);
    assert.equal((await change(['absent', 'other'], true)).status, 403);
    assert.deepEqual((await report()).missing.map(s => s.id), ['absent']);
    assert.equal((await change(['absent'], true)).success, true);
    assert.deepEqual((await report()).excluded.map(s => s.id), ['absent']);
    assert.equal((await change(['other'], false)).status, 403);
    assert.equal((await change(['absent'], false)).success, true);
    assert.deepEqual((await report()).missing.map(s => s.id), ['absent']);
    data.users[actor.id] = { ...actor, role: 'student' };
    assert.equal((await change(['absent'], true)).status, 403);
    data.users[actor.id] = actor;
  }
  data.users.as = { id: 'as', role: 'assistant', assignedClassIds: ['b'] };
  assert.equal((await change(['absent'], true)).status, 403);
  actor = data.users.admin = { id: 'admin', role: 'admin' };
  assert.equal((await change(['absent', 't'], true)).status, 409);
  assert.equal((await change([], true)).status, 400);
  assert.equal((await change(['absent'], 'false')).status, 400);
  assert.equal((await change(['absent', 'other'], true)).success, true);
  const hidden = await report();
  assert.equal(hidden.total, 26);
  assert.deepEqual(hidden.missing, []);
  assert.deepEqual(hidden.excluded.map(s => s.id), ['absent', 'other']);
  actor = data.users.t;
  assert.deepEqual((await report()).excluded.map(s => s.id), ['absent']);
  assert.equal((await report()).total, 26);
  actor = data.users.support = { id: 'support', role: 'admin_support' };
  assert.equal((await change(['absent', 'other'], false)).success, true);
  assert.equal((await report()).total, 28);
  assert.deepEqual((await report()).missing.map(s => s.id), ['absent', 'other']);
  assert.deepEqual(data.homework, before);
  console.log('PASS: daily homework, scoped roster, shared exclusions, restore and permissions.');
})().catch(err => { console.error(err); process.exitCode = 1; });