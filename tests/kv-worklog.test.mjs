import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../worker.js';

function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE widget_settings (key TEXT PRIMARY KEY, value TEXT, updatedAt TEXT)');
  db.exec(readFileSync(new URL('../migrations/0004_worklog_rows.sql', import.meta.url), 'utf8'));
  const values = new Map(), writes = [], logs = [];
  let failRead = false, failWrite = false, failD1Write = false;
  const originalLog = console.log; console.log = line => logs.push(line); t.after(() => { console.log = originalLog; });
  const env = { DB: {
    prepare(sql) {
      const result = { bind(...args) { this.args = args; return this; }, args: [],
        async first() { if (failRead) throw new Error("exceeded D1's free tier daily row read limit"); return db.prepare(sql).get(...this.args) || null; },
        async all() { if (failRead) throw new Error("exceeded D1's free tier daily row read limit"); return { results: db.prepare(sql).all(...this.args) }; },
        async run() { if (failD1Write) throw new Error('D1 unavailable'); const r = db.prepare(sql).run(...this.args); return { meta: { changes: Number(r.changes) } }; } };
      return result;
    },
    async batch(statements) { const results = []; for (const stmt of statements) results.push(await stmt.run()); return results; },
  }, KV: { async get(key) { return values.get(key) || null; }, async put(key, value) {
    writes.push(key); if (failWrite) throw new Error('KV limit'); values.set(key, value);
  } } };
  async function request(path = '/api/worklog/state', body, background = false) {
    const pending = [];
    const response = await worker.fetch(new Request(`https://test${path}`, body ? { method: 'POST', body: JSON.stringify(body) } : {}), env,
      background ? { waitUntil(p) { pending.push(p); } } : undefined);
    await Promise.all(pending);
    return { status: response.status, ...await response.json() };
  }
  return { db, env, writes, logs, values, request, set failRead(v) { failRead = v; }, set failWrite(v) { failWrite = v; }, set failD1Write(v) { failD1Write = v; } };
}

test('worklog bootstrap once, repeated and concurrent GET zero, one real patch one backup, noop patches zero', async t => {
  const f = fixture(t);
  assert.equal((await f.request()).status, 200); assert.equal(f.writes.length, 1);
  await Promise.all(Array.from({ length: 10 }, () => f.request(undefined, undefined, true)));
  assert.equal(f.writes.length, 1);
  const task = { id: 'test', title: '테스트', date: '2099-01-01', status: 'wait' };
  const result = await f.request('/api/worklog/patch', { upserts: [task] });
  assert.equal(result.status, 200); assert.equal(f.writes.length, 2);
  for (const patch of [{}, { upserts: [task] }, { upserts: result.data.tasks }, { meta: { mode: 'work' } }, { deleteIds: ['missing'] }]) {
    assert.equal((await f.request('/api/worklog/patch', patch)).status, 200);
  }
  assert.equal(f.writes.length, 2);
  assert.equal((await f.request('/api/worklog/patch', { deleteIds: ['test'] })).status, 200);
  assert.equal(f.writes.length, 3);
});

test('rollover persists once, future and completed tasks do not move, fallback stays read-only', async t => {
  const f = fixture(t); await f.request();
  await f.request('/api/worklog/patch', { upserts: [
    { id: 'old', mode: 'life', date: '2020-01-01' },
    { id: 'done', date: '2020-01-01', done: true },
    { id: 'future', date: '2099-01-01' },
  ] });
  const before = f.writes.length, result = await f.request();
  assert.equal(f.writes.length, before + 1);
  assert.notEqual(result.data.tasks[0].date, '2020-01-01');
  assert.equal(result.data.tasks[1].date, '2020-01-01');
  assert.equal(result.data.tasks[2].date, '2099-01-01');
  await f.request(); assert.equal(f.writes.length, before + 1);
  f.failRead = true;
  const cached = await f.request();
  assert.equal(cached.status, 200); assert.equal(cached.cached, true);
  assert.equal(cached.data.tasks.length, 3);
  assert.equal((await f.request('/api/worklog/revision')).data.cached, true);
  assert.equal(f.writes.length, before + 1);
});

test('KV errors cannot fail successful D1 saves, with or without waitUntil; no immediate retry', async t => {
  const f = fixture(t); await f.request(); f.failWrite = true;
  for (const background of [false, true]) {
    const before = f.writes.length;
    const response = await f.request('/api/worklog/patch', { upserts: [{ id: String(background), title: '보존', date: '2099-01-01' }] }, background);
    assert.equal(response.status, 200); assert.equal(response.ok, true);
    assert.equal(f.writes.length, before + 1);
    assert.ok(response.data.tasks.some(task => task.id === String(background)));
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM worklog_tasks').get().n, 2);
});

test('failed D1 save performs no KV write; logs never expose an instance suffix', async t => {
  const f = fixture(t); await f.request(); f.failD1Write = true;
  const count = f.writes.length;
  assert.equal((await f.request('/api/worklog/patch', { upserts: [{ id: 'failed', date: '2099-01-01' }] })).status, 500);
  assert.equal(f.writes.length, count);
  assert.ok(f.logs.every(line => !line.includes('legacy')));
});
