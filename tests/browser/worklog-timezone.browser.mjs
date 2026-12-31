// 업무일지(기존·올리브) 시간대 검증: 기기 시간대나 시계가 서버(서울 오전 6시 기준)와 달라도 읽기·저장을 되풀이하지 않는다.
// 실제 worker.js를 메모리 SQLite에 붙여 돌린다. 요청은 브라우저 안에서 가로채며 운영 서버·실데이터에 닿지 않는다.
// 실행: PLAYWRIGHT_MODULE=<playwright 경로> node --test tests/browser/worklog-timezone.browser.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import worker from '../../worker.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = fileURLToPath(new URL('../../', import.meta.url));
const origin = 'http://127.0.0.1:4181';
const KEY = 'w_worklog_timezone_test_000000001';
const WIDGETS = {
  기존:'/Worklog/worklog.html',
  올리브:'/cream-olive-garden/Worklog/worklog-cream-olive-garden.html',
};
const TYPES = { '.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css', '.woff2':'font/woff2' };
const migration = readFileSync(new URL('../../migrations/0004_worklog_rows.sql', import.meta.url), 'utf8');
const seoul = time => Date.parse(`${time}+09:00`);
// 서버 코드 안에서만 시각을 바꾼다(전체를 바꾸면 Playwright가 맞춘 브라우저 시계까지 어긋난다).
const realNow = Date.now;
const serverClock = new AsyncLocalStorage();
Date.now = () => realNow() + (serverClock.getStore()?.offset || 0);
const settle = ms => new Promise(done => setTimeout(done, ms));

function server() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE widget_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updatedAt TEXT)');
  db.exec(migration);
  db.prepare('INSERT INTO widget_settings VALUES (?, ?, ?)').run(`instance-meta:${KEY}`, JSON.stringify({ id:KEY }), 'x');
  const statement = (sql, params) => ({
    sql, params,
    async first() { return db.prepare(sql).get(...params) ?? null; },
    async all() { return { results:db.prepare(sql).all(...params) }; },
    async run() { return { meta:{ changes:Number(db.prepare(sql).run(...params).changes) } }; },
  });
  const DB = {
    prepare:sql => ({ bind:(...params) => statement(sql, params) }),
    async batch(items) { for (const item of items) await item.run(); return items.map(() => ({ meta:{} })); },
  };
  return (clock, path, method = 'GET', body = null) => serverClock.run(clock, () =>
    worker.fetch(new Request(`https://x.test${path}`, { method, body }), { DB }, {}));
}

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

// serverTime·deviceTime: 실제 시각. 둘이 다르면 기기 시계가 틀린 경우다.
async function open(t, path, { timezoneId, serverTime, deviceTime = serverTime }) {
  const clock = { offset:serverTime - realNow() };
  const log = console.log; console.log = line => { if (!String(line).startsWith('worklog-read')) log(line); };
  t.after(() => { console.log = log; });
  const handle = server();
  const api = (...request) => handle(clock, ...request);
  const task = (id, date, title) => ({ id, mode:'work', date, proj:'', title, status:'wait', done:false });
  await api(`/api/worklog/patch?w=${KEY}`, 'POST', JSON.stringify({ upserts:[
    task('past', '2026-10-12', '지난 날짜 업무'), task('d13', '2026-10-13', '화요일 업무'), task('d14', '2026-10-14', '수요일 업무'),
  ] }));

  const requests = [];
  const context = await browser.newContext({ timezoneId, viewport:{ width:1100, height:900 } });
  t.after(() => context.close());
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) {
      const file = resolve(root, `.${decodeURIComponent(url.pathname)}`);
      if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return route.abort();
      try { return await route.fulfill({ body:await readFile(file), contentType:TYPES[extname(file)] || 'application/octet-stream' }); }
      catch { return route.fulfill({ status:404, body:'' }); }
    }
    if (!url.hostname.endsWith('.workers.dev') || !url.pathname.startsWith('/api/')) return route.abort();
    const method = route.request().method();
    if (url.pathname.startsWith('/api/worklog/')) requests.push(`${method} ${url.pathname.replace('/api/worklog/', '')}`);
    const response = await api(url.pathname + url.search, method, route.request().postData());
    try {
      await route.fulfill({ status:response.status, body:await response.text(), contentType:'application/json', headers:{ 'access-control-allow-origin':'*' } });
    } catch { /* 닫히는 중 */ }
  });
  const page = await context.newPage();
  await page.clock.install({ time:deviceTime });
  await page.goto(`${origin}${path}?w=${KEY}`);
  await settle(2500);
  const count = kind => requests.filter(item => item === kind).length;
  // 자동 확인 주기(2분)를 한 번 돌리고 그동안 나간 요청만 돌려준다
  const poll = async () => {
    requests.length = 0;
    clock.offset += 121000;
    await page.clock.fastForward(121000); // 밀린 타이머는 한 번씩만(애니메이션 프레임을 다 돌리지 않게)
    await settle(1000);
    return [...requests];
  };
  const stored = async () => (await (await api(`/api/worklog/state?w=${KEY}`)).json()).data;
  return { page, requests, count, poll, stored };
}

for (const [name, path] of Object.entries(WIDGETS)) {
  for (const [timezoneId, time, today] of [
    ['Asia/Seoul', '2026-10-14T10:00:00', '2026-10-14'],
    ['UTC', '2026-10-14T10:00:00', '2026-10-14'],
    ['America/Los_Angeles', '2026-10-14T10:00:00', '2026-10-14'],
    ['Pacific/Auckland', '2026-10-14T03:00:00', '2026-10-13'], // 서울보다 날짜가 먼저 바뀌는 곳
  ]) {
    test(`${name} · ${timezoneId}: 서울 업무일(${today})을 보여 주고 요청을 되풀이하지 않는다`, async t => {
      const w = await open(t, path, { timezoneId, serverTime:seoul(time) });
      assert.ok(w.requests.length <= 6, `처음 열 때 요청 ${w.requests.length}번`);
      assert.equal(w.count('POST patch'), 0, '서버가 이미 이월했으므로 위젯이 다시 저장할 것이 없다');
      const titles = (await w.page.locator('.task-row').allInnerTexts()).join('\n');
      assert.match(titles, today === '2026-10-14' ? /수요일 업무/ : /화요일 업무/);
      assert.match(titles, /지난 날짜 업무/, '이월된 업무는 오늘 목록에 보인다');
      for (let round = 0; round < 2; round += 1) {
        const seen = await w.poll();
        assert.equal(seen.filter(item => item === 'POST patch').length, 0);
        assert.equal(seen.filter(item => item === 'GET state').length, 0);
        assert.ok(seen.length <= 3, seen.join(', '));
      }
      assert.equal((await w.stored()).lastRollDay, today);
    });
  }
  for (const [label, serverTime, deviceTime] of [
    ['정확함', '2026-10-14T05:59:00', '2026-10-14T05:59:00'],
    ['5분 빠름', '2026-10-14T05:57:00', '2026-10-14T06:02:00'],
    ['5분 느림', '2026-10-14T06:02:00', '2026-10-14T05:57:00'],
  ]) {
    test(`${name} · 오전 6시 전후에 기기 시계가 ${label}: 요청을 되풀이하지 않는다`, async t => {
      const w = await open(t, path, { timezoneId:'Asia/Seoul', serverTime:seoul(serverTime), deviceTime:seoul(deviceTime) });
      const first = [...w.requests];
      assert.ok(first.length <= 8, `처음 열 때 요청 ${first.length}번`);
      assert.ok(first.filter(item => item === 'POST patch').length <= 1);
      const seen = [];
      for (let round = 0; round < 4; round += 1) seen.push(...await w.poll()); // 서버와 기기 모두 6시를 넘긴다
      assert.ok(seen.length <= 16, `8분 동안 요청 ${seen.length}번`);
      assert.ok(seen.filter(item => item === 'POST patch').length <= 1);
      assert.equal((await w.stored()).lastRollDay, '2026-10-14');
    });
  }
}
