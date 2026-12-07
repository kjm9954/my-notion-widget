// sky-lime 위젯 4종 오프라인 브라우저 검증. 모든 요청은 이 저장소 파일과 메모리 테스트 데이터로만 응답한다.
// 운영 Worker 주소로 나가는 요청은 브라우저 안에서 가로채며 실제 서버·실데이터에 닿지 않는다.
// 실행: PLAYWRIGHT_MODULE=<playwright 경로> [SKY_LIME_SHOTS=<스크린샷 폴더>] node --test sky-lime/tests/sky-lime.browser.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { subsOf } from '../Worklog/sky-lime-model.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = fileURLToPath(new URL('../../', import.meta.url));
const shots = process.env.SKY_LIME_SHOTS || '';
const origin = 'http://127.0.0.1:4180';
const prefix = '/sky-lime/Worklog/';
const KEY = 'w_skylime_test_instance_123456789';
const OTHER_KEY = 'w_skylime_other_instance_98765432';
const NOW = new Date('2026-10-14T10:00:00+09:00');
const TODAY = '2026-10-14';
const FILES = { goals:'weekly-goals', worklog:'worklog-sky-lime', week:'week-review', notes:'notes' };
const HEIGHTS = { goals:214, worklog:900, week:330, notes:370 };
const FONT_CSS = `@font-face{font-family:"Pretendard Variable";font-weight:45 920;font-style:normal;font-display:block;src:url("${origin}/cream-olive-garden/assets/fonts/pretendard-1.3.9/PretendardVariable.woff2") format("woff2-variations");}`;

// 시안 예시와 다른, 테스트 전용 데이터.
function task(id, extra = {}) {
  return { id, mode:'work', date:TODAY, proj:'', q:null, title:`테스트 업무 ${id}`, due:null, start:null, end:null, progress:null, est:null,
    status:'wait', done:false, doneAt:null, goalId:null, memo:'', rolledFrom:null, progressTouched:false, ...extra };
}
function fixture() {
  const tasks = [
    task('a1', { title:'분기 지표 정리 문서 초안 작성', status:'doing', due:'2026-10-16', proj:'문서', goalId:'worklog:goal:1',
      memo:'지표 정의를 먼저 맞추고 표 세 개를 정리한 다음, 공유 전에 숫자 단위와 표기 방식을 한 번 더 확인하기',
      subs:[{ id:'s1', t:'지표 정의 맞추기', done:true }, { id:'s2', t:'표 세 개 정리', done:true }, { id:'s3', t:'숫자 단위 확인', done:false }, { id:'s4', t:'공유 전 검토', done:false }] }),
    task('a2', { title:'신규 기능 점검 회의 자료를 모으고 안건 순서와 참석자 확인까지 마치기', status:'doing', due:TODAY, proj:'회의', goalId:'worklog:goal:2', memo:'참석자 일정 다시 확인' }),
    task('a3', { title:'계약 조건 확인 요청', status:'review', due:'2026-10-15', memo:'회신 기다리는 중' }),
    task('a4', { title:'백로그 우선순위 재정렬', due:'2026-10-12', proj:'문서', goalId:'worklog:goal:3', memo:'다음 주 일정 기준' }),
    task('a5', { title:'사내 안내문 초안', due:TODAY }),
    task('a6', { title:'영수증 묶음 제출', due:'2026-10-17', memo:'세 장 첨부' }),
    task('a7', { title:'행사 장소 후보 찾기' }),
    task('a8', { title:'문의 메일 회신', status:'done', done:true, doneAt:TODAY, prevStatus:'doing', goalId:'worklog:goal:1', memo:'두 건 처리' }),
    task('b1', { title:'지난 회고 작성', date:'2026-10-13', status:'done', done:true, doneAt:'2026-10-13' }),
    task('b2', { title:'배포 체크 점검', date:'2026-10-12', status:'done', done:true, doneAt:'2026-10-12' }),
    task('b3', { title:'어제 시작해 오늘 끝낸 일', date:'2026-10-13', status:'done', done:true, doneAt:TODAY }),
    task('c1', { title:'협력사 미팅 준비', date:'2026-10-15', due:'2026-10-15' }),
    task('c2', { title:'월간 계획 공유', date:'2026-10-16' }),
    task('l1', { mode:'life', title:'저녁 산책 30분', status:'doing', goalId:'worklog:goal:1' }),
    task('l2', { mode:'life', title:'장보기 목록 만들기', due:'2026-10-15' }),
    task('l3', { mode:'life', title:'세탁물 찾기', status:'done', done:true, doneAt:TODAY })
  ];
  return {
    worklog:{ revision:1, mode:'work', workView:'time', tasks, projects:[], lastRollDay:TODAY, lastRollWeek:'2026-W42', lastRollCount:0,
      bannerDismissedDay:'', bannerDismissedWeek:'', manualOrder:{}, columnSplit:{ work:.73, life:6 / 11 }, lastUsed:{ work:{ proj:'미분류', q:null }, life:{ proj:'미분류', q:null } } },
    notes:{ items:[
      { id:'n1', text:'회의실 예약 확인', done:false, doneAt:null },
      { id:'n2', text:'공유 폴더 권한 요청하고 다음 주 일정표에 반영하기, 담당자 회신 오면 체크리스트 갱신', done:false, doneAt:null, mode:'work' },
      { id:'n3', text:'출력물 수령', done:true, doneAt:TODAY, mode:'work' },
      { id:'n4', text:'우유 사기', done:false, doneAt:null, mode:'life' }
    ] },
    goals:{ week:'', items:[], seq:0, carryHandledWeek:'' },
    requests:[], writes:[]
  };
}
const emptyFixture = () => ({ ...fixture(), worklog:{ ...fixture().worklog, tasks:[] }, notes:{ items:[] } });

// legacy=true: review·prevStatus·메모 mode·하위 할 일(subs)을 모르는 기존 서버처럼 응답한다.
// legacy='review': 그 서버에서 상태 목록에 review만 더한 경우(저장된 업무에는 아직 review가 없다).
// legacy=false(새 서버): subs는 서버와 같은 규칙으로 정리하고, upsert에 subs가 없으면 저장된 값을 유지한다.
function normalizeTask(raw, legacy, previous = null) {
  const next = { ...raw };
  if (legacy) {
    const statuses = legacy === 'review' ? ['doing', 'done', 'wait', 'review'] : ['doing', 'done', 'wait'];
    if (!statuses.includes(next.status)) next.status = 'wait';
    delete next.prevStatus;
    delete next.statusChangedAt;
    delete next.subs;
  } else {
    next.subs = subsOf({ subs:Object.hasOwn(raw, 'subs') ? raw.subs : previous?.subs });
  }
  if (next.done || next.status === 'done') { next.done = true; next.status = 'done'; }
  return next;
}

async function setup(browser, { dbs = { [KEY]:fixture(), [OTHER_KEY]:fixture() }, legacy = false, viewport = { width:1450, height:900 }, contextOptions = {} } = {}) {
  if (legacy) {
    // 현재 운영 서버처럼: 저장된 기록에도 review·prevStatus·statusChangedAt·메모 mode·subs가 없다.
    for (const db of Object.values(dbs)) {
      db.worklog.tasks = db.worklog.tasks.map(item => normalizeTask(item, true));
      db.notes.items = db.notes.items.map(({ mode, ...item }) => item);
    }
  } else {
    // 새 서버: 모든 업무에 subs 배열(없으면 빈 배열)
    for (const db of Object.values(dbs)) db.worklog.tasks = db.worklog.tasks.map(item => normalizeTask(item, false));
  }
  const context = await browser.newContext({ viewport, timezoneId:'Asia/Seoul', serviceWorkers:'block', ...contextOptions });
  const errors = [];
  const external = [];
  context.on('page', page => {
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin) {
      if (url.pathname.startsWith('/__preview/')) return route.fulfill({ contentType:'text/html', body:previewHtml(url) });
      const path = resolve(root, '.' + decodeURIComponent(url.pathname));
      if (!path.startsWith(resolve(root) + sep)) return route.abort();
      try {
        const type = { '.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css', '.png':'image/png', '.webp':'image/webp', '.woff2':'font/woff2' }[extname(path)] || 'application/octet-stream';
        return route.fulfill({ body:await readFile(path), contentType:type });
      } catch { return route.fulfill({ status:404, body:'Not found' }); }
    }
    if (url.hostname === 'cdn.jsdelivr.net' && url.pathname.includes('pretendard')) return route.fulfill({ contentType:'text/css', body:FONT_CSS });
    if (url.hostname === 'notion-widget.wldnjsdkk.workers.dev') {
      const headers = { 'access-control-allow-origin':'*', 'access-control-allow-headers':'*', 'access-control-allow-methods':'GET, POST, OPTIONS' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status:204, headers });
      const instance = url.searchParams.get('w');
      const db = dbs[instance];
      const entry = { path:url.pathname, method:request.method(), instance, page:request.frame()?.url() || '' };
      if (!db) { (dbs.__unknown ||= []).push(entry); return route.fulfill({ status:404, headers, json:{ ok:false, error:'unknown fixture instance' } }); }
      db.requests.push(entry);
      if (db.fail) return route.fulfill({ status:503, headers, json:{ ok:false, error:'offline fixture' } });
      if (db.failWrites && request.method() === 'POST') { db.failedWrites = (db.failedWrites || 0) + 1; return route.fulfill({ status:500, headers, json:{ ok:false, error:'write failure fixture' } }); }
      let data;
      if (request.method() === 'POST') {
        entry.body = request.postData() || '';
        db.writes.push(entry);
        const body = request.postDataJSON();
        if (url.pathname === '/api/worklog/patch') {
          for (const upsert of body.upserts || []) {
            const index = db.worklog.tasks.findIndex(item => item.id === upsert.id);
            const next = normalizeTask(upsert, legacy, db.worklog.tasks[index]);
            if (index >= 0) db.worklog.tasks[index] = next; else db.worklog.tasks.push(next);
          }
          db.worklog.tasks = db.worklog.tasks.filter(item => !(body.deleteIds || []).includes(item.id));
          if (body.meta) Object.assign(db.worklog, body.meta);
          db.worklog.revision += 1;
          data = db.worklog;
        } else if (url.pathname === '/api/worklog/status') {
          const target = db.worklog.tasks.find(item => item.id === body.id);
          if (target) {
            const before = target.done ? 'done' : target.status;
            if (body.status === 'done') Object.assign(target, { status:'done', done:true, doneAt:TODAY, prevStatus:before });
            else Object.assign(target, { status:body.status, done:false, doneAt:null });
            target.statusChangedAt = NOW.toISOString();
          }
          db.worklog.revision += 1;
          data = db.worklog;
        } else if (url.pathname === '/api/notes/patch') {
          for (const update of body.updates || []) {
            let note = db.notes.items.find(item => item.id === update.id);
            if (!note && update.create) { note = { id:update.id, text:'', done:false, doneAt:null }; db.notes.items.push(note); }
            if (!note) continue;
            const changes = { ...update.changes };
            if (legacy) delete changes.mode;
            Object.assign(note, changes);
            if ('done' in changes) note.doneAt = note.done ? TODAY : null;
          }
          db.notes.items = db.notes.items.filter(item => !(body.deleteIds || []).includes(item.id)
            && !(body.cleanupCompleted && item.done && item.doneAt && item.doneAt < TODAY));
          data = db.notes;
        } else if (url.pathname === '/api/weekly-goals/state') { db.goals = body; data = db.goals; }
        else throw new Error(`예상하지 못한 쓰기 ${url.pathname}`);
      } else if (url.pathname === '/api/worklog/state') data = db.worklog;
      else if (url.pathname === '/api/worklog/revision') data = { revision:db.worklog.revision, day:TODAY };
      else if (url.pathname === '/api/notes/state') data = db.notes;
      else if (url.pathname === '/api/weekly-goals/state') data = db.goals;
      else if (url.pathname === '/api/widget-layout') data = { layouts:{} };
      else throw new Error(`예상하지 못한 읽기 ${url.pathname}`);
      return route.fulfill({ headers, json:{ ok:true, data:structuredClone(data) } });
    }
    external.push(url.href);
    return route.fulfill({ status:204, body:'' });
  });
  async function open(kind, { key = KEY, width, height, query } = {}) {
    const page = await context.newPage();
    await page.clock.setFixedTime(NOW);
    if (width) await page.setViewportSize({ width, height:height || HEIGHTS[kind] });
    const search = query ?? (key ? `?w=${key}` : '');
    await page.goto(`${origin}${prefix}${FILES[kind]}.html${search}`);
    await page.waitForFunction(() => ['ready', 'error', 'stale'].includes(document.getElementById('app')?.dataset.status));
    await page.evaluate(() => document.fonts.ready);
    return page;
  }
  return { context, dbs, errors, external, open };
}

function previewHtml(url) {
  const width = Number(url.searchParams.get('width')) || 1450;
  const key = url.searchParams.get('w') || KEY;
  const mode = url.searchParams.get('mode') || 'work';
  const frame = (kind, style) => `<iframe title="${kind}" src="${prefix}${FILES[kind]}.html?w=${key}" style="display:block;border:0;${style}"></iframe>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:24px;background:#FFFFFF;font:13px sans-serif;color:#999}
    .page{width:${width}px;display:flex;flex-direction:column;gap:14px}.row{display:flex;gap:14px}.slot{flex:0 0 calc(65% - 14px);height:370px;border:1px dashed #DDD;border-radius:20px;display:flex;align-items:center;justify-content:center}</style>
    <script>try{localStorage.setItem('sky-lime-worklog-mode-v1:${key}','${mode}')}catch(e){}</script></head><body><div class="page">
    ${frame('goals', `width:100%;height:${HEIGHTS.goals}px`)}
    ${frame('worklog', `width:100%;height:${HEIGHTS.worklog}px`)}
    ${frame('week', `width:100%;height:${HEIGHTS.week}px`)}
    <div class="row"><div class="slot">2단계 캘린더 검색 자리</div>${frame('notes', `flex:1 1 35%;height:${HEIGHTS.notes}px`)}</div>
    </div></body></html>`;
}

const browser = await chromium.launch();
test.after(() => browser.close());
const shot = async (target, name) => {
  if (!shots) return;
  await mkdir(shots, { recursive:true });
  await target.screenshot({ path:resolve(shots, `${name}.png`) });
};
async function noOverflow(page) {
  return page.evaluate(() => ({
    scroll:document.scrollingElement.scrollHeight > innerHeight + 1 || document.scrollingElement.scrollWidth > innerWidth + 1,
    rootHeight:document.getElementById('app').closest('main').getBoundingClientRect().height
  }));
}

test('4개 위젯이 키 주소로 테스트 데이터를 읽고, 고정 높이 안에서 잘림·스크롤이 없다', { timeout:120000 }, async () => {
  const h = await setup(browser);
  for (const width of [1450, 1050]) {
    for (const kind of Object.keys(FILES)) {
      const page = await h.open(kind, { width:kind === 'notes' ? Math.round(width * .35) : width });
      assert.equal(await page.locator('#app').getAttribute('data-status'), 'ready', kind);
      const { scroll, rootHeight } = await noOverflow(page);
      assert.equal(scroll, false, `${kind} ${width} 스크롤`);
      // 소수점 임베드에서 끝선이 잘리지 않도록 오른쪽·아래 1px 여유
      assert.equal(Math.round(rootHeight), HEIGHTS[kind] - 1, `${kind} 높이`);
      await page.close();
    }
  }
  assert.ok(h.dbs[KEY].requests.every(entry => entry.instance === KEY), '다른 키 요청 없음');
  assert.equal(h.dbs[OTHER_KEY].requests.length, 0);
  assert.deepEqual(h.external, []);
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('업무일지: 3열 보드, 정렬, 번호 원, D-day, 완료 줄, n개 남음', { timeout:60000 }, async () => {
  const h = await setup(browser);
  const page = await h.open('worklog', { width:1450, height:900 });
  const lane = status => page.locator(`[data-lane="${status}"] [data-task]`).evaluateAll(nodes => nodes.map(node => node.dataset.task));
  assert.deepEqual(await lane('doing'), ['a2', 'a1']);
  assert.deepEqual(await lane('review'), ['a3']);
  assert.deepEqual(await lane('wait'), ['a4', 'a5', 'a6', 'a7']);
  assert.equal(await page.locator('#remain').textContent(), '7개 남음');
  assert.equal(await page.locator('#title').textContent(), '오늘의 업무');
  assert.match(await page.locator('[data-task="a4"] .sl-due').textContent(), /D\+2 지남/);
  assert.equal(await page.locator('[data-task="a4"] .sl-due').evaluate(node => getComputedStyle(node).color), 'rgb(217, 59, 59)');
  assert.equal(await page.locator('[data-task="a5"] .sl-due').textContent(), 'D-day');
  assert.equal(await page.locator('[data-task="a1"] .sl-num').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(206, 241, 140)');
  // 번호가 있든 없든 오른쪽 칸 글자 시작선이 같다.
  const lefts = await page.locator('.sl-card-title').evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().left - node.closest('.sl-card').getBoundingClientRect().left)));
  assert.equal(new Set(lefts).size, 1);
  assert.deepEqual(await page.locator('.sl-done [data-task]').evaluateAll(nodes => nodes.map(node => node.dataset.task)), ['a8']);
  await shot(page, 'worklog-1450');
  // 900px 미만은 상태별 세로 목록
  await page.setViewportSize({ width:860, height:900 });
  await page.waitForFunction(() => document.getElementById('app').classList.contains('is-narrow'));
  assert.equal(await page.locator('.sl-lanes').evaluate(node => getComputedStyle(node).flexDirection), 'column');
  assert.equal((await noOverflow(page)).scroll, false);
  await shot(page, 'worklog-860-list');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('체크하면 완료, 해제하면 prevStatus(없으면 진행중)로 복원 · 다른 위젯과 새로고침에 반영', { timeout:60000 }, async () => {
  const h = await setup(browser);
  const worklog = await h.open('worklog', { width:1450 });
  const goals = await h.open('goals', { width:1450 });
  const week = await h.open('week', { width:1450 });
  await worklog.locator('[data-toggle="a3"]').click();
  await worklog.waitForFunction(() => document.querySelector('.sl-done [data-task="a3"]'));
  await goals.waitForFunction(() => true);
  let saved = h.dbs[KEY].worklog.tasks.find(item => item.id === 'a3');
  await worklog.waitForFunction(() => !document.querySelector('[data-lane="review"] [data-task="a3"]'));
  await new Promise(done => setTimeout(done, 300));
  saved = h.dbs[KEY].worklog.tasks.find(item => item.id === 'a3');
  assert.deepEqual([saved.status, saved.done, saved.doneAt, saved.prevStatus], ['done', true, TODAY, 'review']);
  // 이번 주 한 일(오늘 칸)에 바로 반영: 남은 개수 7 → 6
  await week.waitForFunction(() => document.querySelector('[data-date="2026-10-14"] .sl-day-count')?.textContent === '6개 남음');
  // 체크 해제 → 검토 대기로 복원
  await worklog.locator('.sl-done [data-toggle="a3"]').click();
  await worklog.waitForFunction(() => document.querySelector('[data-lane="review"] [data-task="a3"]'));
  await new Promise(done => setTimeout(done, 300));
  assert.equal(h.dbs[KEY].worklog.tasks.find(item => item.id === 'a3').status, 'review');
  // prevStatus 없는 완료 업무는 진행중으로
  delete h.dbs[KEY].worklog.tasks.find(item => item.id === 'a8').prevStatus;
  await worklog.reload();
  await worklog.waitForFunction(() => document.getElementById('app').dataset.status === 'ready');
  await worklog.locator('.sl-done [data-toggle="a8"]').click();
  await worklog.waitForFunction(() => document.querySelector('[data-lane="doing"] [data-task="a8"]'));
  // 새로고침 후에도 서버 값 유지
  await new Promise(done => setTimeout(done, 300));
  await worklog.reload();
  await worklog.waitForFunction(() => document.getElementById('app').dataset.status === 'ready');
  assert.ok(await worklog.locator('[data-lane="doing"] [data-task="a8"]').count());
  assert.ok(h.dbs[KEY].writes.every(entry => entry.path === '/api/worklog/patch' || entry.path === '/api/notes/patch'));
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('상태 전용 함수(updateWorklogTaskStatus)가 있으면 그것으로 저장', { timeout:60000 }, async () => {
  const h = await setup(browser);
  const page = await h.open('worklog', { width:1450 });
  await page.evaluate(KEY => {
    // 서버 작업에서 추가될 함수를 흉내 낸다(테스트 전용).
    window.Store.updateWorklogTaskStatus = async (id, status) => {
      const response = await fetch(`https://notion-widget.wldnjsdkk.workers.dev/api/worklog/status?w=${KEY}`, { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ id, status }) });
      return (await response.json()).data;
    };
  }, KEY);
  await page.locator('[data-toggle="a1"]').click();
  await page.waitForFunction(() => document.querySelector('.sl-done [data-task="a1"]'));
  await new Promise(done => setTimeout(done, 300));
  assert.ok(h.dbs[KEY].writes.some(entry => entry.path === '/api/worklog/status'));
  assert.ok(!h.dbs[KEY].writes.some(entry => entry.path === '/api/worklog/patch'));
  assert.equal(h.dbs[KEY].worklog.tasks.find(item => item.id === 'a1').prevStatus, 'doing');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('현재 운영 서버(review·prevStatus·메모 mode 미지원)에서 오류 없이 동작', { timeout:90000 }, async () => {
  const h = await setup(browser, { legacy:true });
  const db = h.dbs[KEY];
  const page = await h.open('worklog', { width:1450 });
  assert.equal(await page.locator('[data-lane="review"] [data-task]').count(), 0);
  // 진행중 업무를 검토 대기로 → 서버가 예정(wait)으로 바꿔 저장, 화면도 바로 예정 열(오류 없음)
  await page.locator('[data-task="a1"] .sl-card-title').click();
  await page.locator('[data-pick-status="review"]').click();
  await page.waitForFunction(() => document.querySelector('[data-pick-status="wait"]')?.classList.contains('is-on'));
  await new Promise(done => setTimeout(done, 400));
  assert.equal(db.worklog.tasks.find(item => item.id === 'a1').status, 'wait');
  assert.ok(await page.locator('[data-pick-status="wait"]').evaluate(node => node.classList.contains('is-on')));
  await page.locator('.sl-close[data-close-detail]').click();
  await page.waitForFunction(() => document.querySelector('[data-lane="wait"] [data-task="a1"]'));
  // 이미 예정인 업무에서 검토 대기 → 서버가 받지 않으므로 그대로 예정
  await page.locator('[data-task="a5"]').click();
  await page.locator('[data-pick-status="review"]').click();
  await new Promise(done => setTimeout(done, 400));
  assert.equal(db.worklog.tasks.find(item => item.id === 'a5').status, 'wait');
  assert.ok(await page.locator('[data-pick-status="wait"]').evaluate(node => node.classList.contains('is-on')));
  await page.locator('.sl-close[data-close-detail]').click();
  // 끌어서 검토 대기 열에 놓아도 예정으로
  const card = await page.locator('[data-task="a2"]').boundingBox();
  const lane = await page.locator('[data-lane="review"]').boundingBox();
  await page.mouse.move(card.x + 120, card.y + 12); await page.mouse.down();
  await page.mouse.move(card.x + 100, card.y + 30, { steps:4 }); await page.mouse.move(lane.x + 80, lane.y + 300, { steps:8 });
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector('[data-lane="wait"] [data-task="a2"]'));
  // prevStatus가 없으면 체크 해제 시 진행중
  await page.locator('[data-toggle="a6"]').click();
  await page.waitForFunction(() => document.querySelector('.sl-done [data-task="a6"]'));
  await new Promise(done => setTimeout(done, 400));
  assert.equal(Object.hasOwn(db.worklog.tasks.find(item => item.id === 'a6'), 'prevStatus'), false);
  await page.locator('.sl-done [data-toggle="a6"]').click();
  await page.waitForFunction(() => document.querySelector('[data-lane="doing"] [data-task="a6"]'));
  // 메모 mode 없음 → 업무/일상이 같은 목록, 전환 버튼은 그대로
  const notes = await h.open('notes', { width:500 });
  const ids = () => notes.locator('.sl-note').evaluateAll(nodes => nodes.map(node => node.dataset.noteId));
  const work = await ids();
  assert.deepEqual(work, ['n1', 'n2', 'n3', 'n4']);
  assert.equal(await notes.locator('.sl-seg [data-mode]').count(), 2);
  await notes.locator('[data-mode="life"]').click();
  await notes.waitForFunction(() => document.getElementById('app').dataset.mode === 'life');
  assert.deepEqual(await ids(), work);
  await notes.locator('#addInput').fill('일상에서 적은 메모');
  await notes.locator('#addInput').press('Enter');
  await new Promise(done => setTimeout(done, 400));
  await notes.locator('[data-mode="work"]').click();
  await notes.waitForFunction(() => document.querySelectorAll('.sl-note').length === 5);
  assert.equal(Object.hasOwn(db.notes.items.at(-1), 'mode'), false);
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('세부 정보: 번호·구분·마감·상태·메모·삭제와 이번 주 목표 반영', { timeout:90000 }, async () => {
  const h = await setup(browser);
  const page = await h.open('worklog', { width:1050, height:900 });
  const goals = await h.open('goals', { width:1050 });
  await page.locator('[data-task="a1"] .sl-card-title').click();
  await page.locator('.sl-detail').waitFor();
  await shot(page, 'worklog-1050-detail');
  // 번호 1 → 3
  await page.locator('[data-pick-number="3"]').click();
  await goals.waitForFunction(() => [...document.querySelectorAll('.sl-goal[data-goal-id]')].map(node => node.dataset.goalId).join(',') === 'a2,a1,a4');
  // 구분 추가(최대 6개)
  await page.locator('[data-cat-add]').click();
  await page.locator('[data-cat-input]').fill('검토');
  await page.locator('[data-cat-input]').press('Enter');
  await page.waitForFunction(() => document.querySelector('[data-pick-cat="검토"]')?.classList.contains('is-on'));
  // 마감: 내일 → 달력에서 20일
  await page.locator('[data-pick-due="2026-10-15"]').click();
  await page.waitForFunction(() => document.querySelector('[data-pick-due="2026-10-15"]')?.classList.contains('is-on'));
  await page.locator('[data-open-cal]').click();
  await page.locator('[data-pick-date="2026-10-20"]').click();
  await page.waitForFunction(() => document.querySelector('[data-open-cal]')?.classList.contains('is-on'));
  // 상태 검토 대기
  await page.locator('[data-pick-status="review"]').click();
  // 제목·메모(blur 시 저장)
  await page.locator('[data-field="title"]').fill('분기 지표 정리 문서 최종본');
  await page.locator('[data-field="memo"]').fill('표 정리 완료');
  await page.locator('[data-field="title"]').focus();
  await page.locator('[data-close-detail].sl-close').click();
  await new Promise(done => setTimeout(done, 500));
  const saved = h.dbs[KEY].worklog.tasks.find(item => item.id === 'a1');
  assert.deepEqual([saved.goalId, saved.proj, saved.due, saved.status, saved.title, saved.memo],
    ['worklog:goal:3', '검토', '2026-10-20', 'review', '분기 지표 정리 문서 최종본', '표 정리 완료']);
  assert.ok(await page.locator('[data-lane="review"] [data-task="a1"]').count());
  // 삭제(한 번에)
  await page.locator('[data-task="a7"]').click();
  await page.locator('[data-detail-delete]').click();
  await page.waitForFunction(() => !document.querySelector('[data-task="a7"]'));
  await new Promise(done => setTimeout(done, 300));
  assert.ok(!h.dbs[KEY].worklog.tasks.some(item => item.id === 'a7'));
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('서버가 review를 받기 시작하면 코드 수정 없이 검토 대기로 저장·표시', { timeout:60000 }, async () => {
  const h = await setup(browser, { legacy:'review' });
  const db = h.dbs[KEY];
  const page = await h.open('worklog', { width:1450 });
  assert.equal(await page.locator('[data-lane="review"] [data-task]').count(), 0, '저장된 업무에 review가 아직 없다');
  // 세부 정보에서 검토 대기
  await page.locator('[data-task="a1"] .sl-card-title').click();
  await page.locator('[data-pick-status="review"]').click();
  await page.waitForFunction(() => document.querySelector('[data-pick-status="review"]')?.classList.contains('is-on'));
  assert.equal(db.worklog.tasks.find(item => item.id === 'a1').status, 'review');
  await page.locator('.sl-close[data-close-detail]').click();
  await page.waitForFunction(() => document.querySelector('[data-lane="review"] [data-task="a1"]'));
  // 예정 업무를 검토 대기 열로 끌어 놓기
  const card = await page.locator('[data-task="a5"]').boundingBox();
  const lane = await page.locator('[data-lane="review"]').boundingBox();
  await page.mouse.move(card.x + 120, card.y + 12); await page.mouse.down();
  await page.mouse.move(card.x + 100, card.y + 30, { steps:4 }); await page.mouse.move(lane.x + 80, lane.y + 300, { steps:8 });
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector('[data-lane="review"] [data-task="a5"]'));
  await new Promise(done => setTimeout(done, 300));
  assert.equal(db.worklog.tasks.find(item => item.id === 'a5').status, 'review');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('카드를 다른 열로 끌어 놓으면 상태가 바뀐다(마우스)', { timeout:60000 }, async () => {
  const h = await setup(browser);
  const page = await h.open('worklog', { width:1450, height:900 });
  const card = await page.locator('[data-task="a6"]').boundingBox();
  const lane = await page.locator('[data-lane="doing"]').boundingBox();
  await page.mouse.move(card.x + 120, card.y + 12);
  await page.mouse.down();
  await page.mouse.move(card.x + 100, card.y + 30, { steps:4 });
  await page.mouse.move(lane.x + 80, lane.y + 300, { steps:8 });
  assert.equal(await page.locator('#ghost').isVisible(), true);
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector('[data-lane="doing"] [data-task="a6"]'));
  await new Promise(done => setTimeout(done, 300));
  assert.equal(h.dbs[KEY].worklog.tasks.find(item => item.id === 'a6').status, 'doing');
  assert.equal(await page.locator('.sl-detail').count(), 0, '끌기 뒤 세부 정보 창이 열리지 않는다');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('메모가 8개를 넘게 저장돼 있으면 8줄만 보이고 안내문에 외 n개', { timeout:60000 }, async () => {
  const db = fixture();
  db.notes.items = Array.from({ length:10 }, (_, i) => ({ id:`m${i}`, text:`저장된 메모 ${i + 1}`, done:false, doneAt:null }));
  const h = await setup(browser, { dbs:{ [KEY]:db } });
  const page = await h.open('notes', { width:500, height:370 });
  assert.equal(await page.locator('.sl-note').count(), 8);
  assert.equal(await page.locator('#full').textContent(), '완료한 메모를 지우면 추가할 수 있어요 · 외 2개');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('말줄임된 메모 말풍선은 0.3초 뒤, 위젯 안에 표시', { timeout:60000 }, async () => {
  const h = await setup(browser);
  const page = await h.open('worklog', { width:1050, height:900 });
  await page.locator('[data-task="a1"] [data-memo]').hover();
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#tip').isVisible(), false);
  await page.waitForFunction(() => document.getElementById('tip').classList.contains('is-on'));
  const box = await page.locator('#tip').boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 1050 && box.width <= 281);
  await page.waitForTimeout(250);
  await shot(page, 'worklog-1050-tooltip');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('한 열 12개 이상이면 그 열만 단계적으로 압축하고 외 n개 → 전체 목록 창', { timeout:60000 }, async () => {
  const db = fixture();
  for (let i = 0; i < 14; i += 1) db.worklog.tasks.push(task(`w${i}`, { title:`대기 업무 ${i + 1} 길게 적은 업무명이 두 줄까지 넘어가는지 확인`, due:i % 3 ? `2026-10-${String(15 + i).padStart(2, '0')}` : null, memo:'메모 한 줄' }));
  const h = await setup(browser, { dbs:{ [KEY]:db } });
  const page = await h.open('worklog', { width:1450, height:900 });
  assert.equal(await page.locator('[data-lane="wait"]').getAttribute('data-stage'), '3');
  assert.equal(await page.locator('[data-lane="doing"]').getAttribute('data-stage'), '0');
  assert.match(await page.locator('[data-more="wait"]').textContent(), /^외 \d+개$/);
  assert.equal((await noOverflow(page)).scroll, false);
  await shot(page, 'worklog-1450-compressed');
  await page.locator('[data-more="wait"]').click();
  assert.equal(await page.locator('.sl-lane-panel .sl-panel-row').count(), 18);
  await shot(page, 'worklog-1450-lane-panel');
  await page.locator('[data-close-lane].sl-close').click();
  // 업무가 줄면 원래 모양으로 돌아온다.
  // 다른 기기에서 업무를 정리한 뒤 다음 확인 주기(캐시 2분 이후)에 반영되는 상황
  db.worklog.tasks = db.worklog.tasks.filter(item => !item.id.startsWith('w'));
  db.worklog.revision += 1;
  await page.clock.setFixedTime(new Date(NOW.getTime() + 360001));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => document.querySelector('[data-lane="wait"]')?.dataset.stage === '0');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('업무/일상 전환이 4개 위젯에서 함께 바뀌고 메모는 mode로 나뉜다', { timeout:60000 }, async () => {
  const h = await setup(browser);
  const pages = {};
  for (const kind of Object.keys(FILES)) pages[kind] = await h.open(kind, { width:kind === 'notes' ? 500 : 1450 });
  await pages.notes.locator('[data-mode="life"]').click();
  for (const kind of Object.keys(FILES)) await pages[kind].waitForFunction(() => document.getElementById('app').dataset.mode === 'life');
  assert.equal(await pages.worklog.locator('#title').textContent(), '오늘의 일상');
  assert.deepEqual(await pages.notes.locator('.sl-note').evaluateAll(nodes => nodes.map(node => node.dataset.noteId)), ['n4']);
  assert.deepEqual(await pages.goals.locator('.sl-goal[data-goal-id]').evaluateAll(nodes => nodes.map(node => node.dataset.goalId)), ['l1']);
  // 일상 메모 추가 → mode 함께 저장
  await pages.notes.locator('#addInput').fill('화분 물 주기');
  await pages.notes.locator('#addInput').press('Enter');
  await new Promise(done => setTimeout(done, 300));
  assert.equal(h.dbs[KEY].notes.items.at(-1).mode, 'life');
  await pages.goals.locator('[data-mode="work"]').click();
  for (const kind of Object.keys(FILES)) await pages[kind].waitForFunction(() => document.getElementById('app').dataset.mode === 'work');
  // mode 없는 기존 메모는 업무
  assert.ok(await pages.notes.locator('[data-note-id="n1"]').count());
  // 저장된 값은 전환 상태뿐
  const keys = await pages.notes.evaluate(() => Object.keys(localStorage));
  assert.deepEqual(keys, [`sky-lime-worklog-mode-v1:${'w_skylime_test_instance_123456789'}`]);
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('메모: 체크·삭제·8줄 제한 문구', { timeout:60000 }, async () => {
  const h = await setup(browser);
  const page = await h.open('notes', { width:500, height:370 });
  await page.locator('[data-toggle="n1"]').click();
  await page.waitForFunction(() => document.querySelector('[data-note-id="n1"]').classList.contains('is-done'));
  assert.equal(await page.locator('[data-note-id="n1"] .sl-note-text').evaluate(node => getComputedStyle(node).textDecorationLine), 'line-through');
  await page.locator('[data-delete="n3"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-note-id="n3"]'));
  for (let i = 0; i < 6; i += 1) { await page.locator('#addInput').fill(`추가 메모 ${i + 1}`); await page.locator('#addInput').press('Enter'); }
  await page.waitForFunction(() => document.querySelectorAll('.sl-note').length === 8);
  assert.equal(await page.locator('#full').isVisible(), true);
  assert.equal(await page.locator('#addForm').isVisible(), false);
  assert.equal((await noOverflow(page)).scroll, false);
  // 8번째 줄까지 목록 영역 안에 온전히 보인다.
  const clipped = await page.evaluate(() => {
    const list = document.getElementById('list').getBoundingClientRect();
    return [...document.querySelectorAll('.sl-note')].some(row => row.getBoundingClientRect().bottom > list.bottom + .5);
  });
  assert.equal(clipped, false);
  await new Promise(done => setTimeout(done, 400));
  assert.equal(h.dbs[KEY].notes.items.filter(item => (item.mode || 'work') === 'work').length, 8);
  await shot(page, 'notes-full');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('다른 키의 데이터와 섞이지 않고, 키 없는 주소는 서버 요청을 하지 않는다', { timeout:60000 }, async () => {
  const other = fixture();
  other.worklog.tasks = [task('x1', { title:'다른 세트 업무', status:'doing' })];
  other.notes.items = [];
  const h = await setup(browser, { dbs:{ [KEY]:fixture(), [OTHER_KEY]:other } });
  const page = await h.open('worklog', { key:OTHER_KEY, width:1450 });
  assert.deepEqual(await page.locator('[data-task]').evaluateAll(nodes => nodes.map(node => node.dataset.task)), ['x1']);
  assert.equal(h.dbs[KEY].requests.length, 0);
  for (const kind of Object.keys(FILES)) {
    const keyless = await h.open(kind, { query:'' });
    assert.equal(await keyless.locator('#app').getAttribute('data-status'), 'error');
    assert.doesNotMatch(await keyless.content(), /w_skylime/);
    await keyless.close();
  }
  assert.equal(h.dbs.__unknown, undefined);
  assert.equal(h.dbs[KEY].requests.length, 0);
  await h.context.close();
});

test('데이터가 없을 때 빈 상태 문구와 높이 유지', { timeout:60000 }, async () => {
  const h = await setup(browser, { dbs:{ [KEY]:emptyFixture() } });
  const goals = await h.open('goals', { width:1450 });
  assert.equal(await goals.locator('.sl-message').textContent(), '업무일지에서 번호를 지정하면 여기에 표시돼요');
  const notes = await h.open('notes', { width:500 });
  assert.equal(await notes.locator('.sl-message').textContent(), '메모가 없어요');
  const week = await h.open('week', { width:1450 });
  assert.equal(await week.locator('.sl-day-empty').count(), 5);
  const worklog = await h.open('worklog', { width:1450 });
  assert.equal(await worklog.locator('.sl-lane-empty').count(), 3);
  for (const [kind, page] of Object.entries({ goals, notes, week, worklog })) {
    const { scroll, rootHeight } = await noOverflow(page);
    assert.equal(scroll, false);
    assert.equal(Math.round(rootHeight), HEIGHTS[kind] - 1);
  }
  if (shots) {
    const preview = await h.context.newPage();
    await preview.clock.setFixedTime(NOW);
    await preview.setViewportSize({ width:1450 + 48, height:1920 });
    await preview.goto(`${origin}/__preview/page.html?width=1450`);
    await preview.waitForTimeout(1500);
    await shot(preview, 'page-1450-empty');
  }
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('기존 cream-olive-garden 업무일지와 같은 키·같은 데이터', { timeout:60000 }, async () => {
  const h = await setup(browser);
  const cream = await h.context.newPage();
  await cream.clock.setFixedTime(NOW);
  await cream.goto(`${origin}/cream-olive-garden/Worklog/worklog-cream-olive-garden.html?w=${KEY}`);
  await cream.waitForFunction(() => document.querySelector('[data-widget-card]')?.dataset.readStatus === 'ready', null, { timeout:15000 });
  const page = await h.open('worklog', { width:1450 });
  await page.locator('[data-toggle="a5"]').click();
  await new Promise(done => setTimeout(done, 400));
  // 기존 위젯은 같은 서버 기록을 읽는다(같은 키·같은 API).
  await cream.reload();
  await cream.waitForFunction(() => document.querySelector('[data-widget-card]')?.dataset.readStatus === 'ready', null, { timeout:15000 });
  const creamText = await cream.locator('body').innerText();
  assert.match(creamText, /사내 안내문 초안/);
  assert.equal(h.dbs[KEY].worklog.tasks.find(item => item.id === 'a5').done, true);
  assert.equal(await cream.locator('[data-toggle-task="a5"]').getAttribute('aria-checked'), 'true');
  // 기존 위젯에서 완료 해제 → 새 위젯에 반영
  await cream.locator('[data-toggle-task="a5"]').click();
  await page.waitForFunction(() => document.querySelector('[data-lane] [data-task="a5"]'), null, { timeout:15000 });
  assert.deepEqual(h.errors.filter(message => !/favicon/.test(message)), []);
  await h.context.close();
});

test('스크린샷: 1450px · 1050px 페이지 배치', { timeout:120000, skip:!shots }, async () => {
  const current = await setup(browser, { legacy:true });
  for (const width of [1450, 1050]) {
    const page = await current.context.newPage();
    await page.clock.setFixedTime(NOW);
    await page.setViewportSize({ width:width + 48, height:1920 });
    await page.goto(`${origin}/__preview/page.html?width=${width}&mode=work`);
    for (const frame of page.frames().slice(1)) await frame.waitForFunction(() => document.getElementById('app')?.dataset.status === 'ready');
    await page.waitForTimeout(400);
    await shot(page, `page-${width}-current-server`);
    await page.close();
  }
  assert.deepEqual(current.errors, []);
  await current.context.close();
  const h = await setup(browser);
  for (const width of [1450, 1050]) {
    for (const mode of ['work', 'life']) {
      const page = await h.context.newPage();
      await page.clock.setFixedTime(NOW);
      await page.setViewportSize({ width:width + 48, height:1920 });
      await page.goto(`${origin}/__preview/page.html?width=${width}&mode=${mode}`);
      for (const frame of page.frames().slice(1)) await frame.waitForFunction(() => document.getElementById('app')?.dataset.status === 'ready');
      await page.waitForTimeout(400);
      await shot(page, `page-${width}-${mode}`);
      await page.close();
    }
  }
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

// ───────── 하위 할 일(subs) ─────────
const settle = (ms = 350) => new Promise(done => setTimeout(done, ms));
const savedSubs = (db, id) => db.worklog.tasks.find(item => item.id === id).subs;
const subTexts = page => page.locator('[data-subs-list] [data-sub]').evaluateAll(rows => rows.map(row => row.querySelector('.sl-sub-text, .sl-sub-input')?.textContent || row.querySelector('input')?.value));
const panelBox = page => page.locator('.sl-detail').evaluate(node => { const r = node.getBoundingClientRect(); return { x:r.x, y:r.y, width:r.width, height:r.height }; });
const subsBox = page => page.locator('.sl-subs').evaluate(node => { const r = node.getBoundingClientRect(); return { x:Math.round(r.x), y:Math.round(r.y), width:Math.round(r.width) }; });

test('하위 할 일 PC 1320: 두 칸 창 · 추가·체크·고치기·삭제 · 카드 완료/전체 · 같은 값·입력 중 저장 없음 · 달력 전환', { timeout:180000 }, async () => {
  const h = await setup(browser, { viewport:{ width:1320, height:900 }, contextOptions:{ deviceScaleFactor:2 } });
  const db = h.dbs[KEY];
  const page = await h.open('worklog', { width:1320, height:900 });
  // 카드: 메타 줄 끝 "· 2/4"(같은 회색·크기), 높이는 그대로
  assert.equal(await page.locator('[data-task="a1"] .sl-card-meta').textContent(), '문서·D-2·2/4');
  const style = selector => page.locator(selector).evaluate(node => [getComputedStyle(node).color, getComputedStyle(node).fontSize, getComputedStyle(node).fontWeight]);
  assert.deepEqual(await style('[data-task="a1"] [data-sub-count]'), await style('[data-task="a1"] .sl-card-meta > span:first-child'));
  const cardHeight = await page.locator('[data-task="a1"]').evaluate(node => node.getBoundingClientRect().height);
  await shot(page, 'subs-pc-1320-board');

  await page.locator('[data-task="a1"] .sl-card-title').click();
  await page.locator('.sl-detail.is-split').waitFor();
  const first = await panelBox(page);
  assert.equal(Math.round(first.width), 820);
  const geo = await page.evaluate(() => {
    const left = document.querySelector('.sl-detail-left').getBoundingClientRect();
    const right = document.querySelector('.sl-subs').getBoundingClientRect();
    const subs = getComputedStyle(document.querySelector('.sl-subs'));
    return { right:right.width, gap:right.left - left.right, top:right.top - left.top, border:subs.borderStyle, bg:subs.backgroundColor };
  });
  assert.deepEqual([Math.round(geo.right), Math.round(geo.gap), Math.round(geo.top)], [300, 36, 0]);
  assert.deepEqual([geo.border, geo.bg], ['none', 'rgba(0, 0, 0, 0)'], '구분선·박스 없음');
  assert.equal(await page.locator('.sl-subs-head').textContent(), '하위 할 일2/4');
  assert.deepEqual(await subTexts(page), ['지표 정의 맞추기', '표 세 개 정리', '숫자 단위 확인', '공유 전 검토']);
  assert.equal(Math.round(await page.locator('[data-sub="s1"]').evaluate(node => node.getBoundingClientRect().height)), 34);
  assert.deepEqual(await page.locator('[data-sub="s1"] .sl-sub-text').evaluate(node => [getComputedStyle(node).textDecorationLine, getComputedStyle(node).color]), ['line-through', 'rgb(154, 154, 150)']);
  assert.equal(await page.locator('[data-sub="s3"] .sl-sub-text').evaluate(node => getComputedStyle(node).textDecorationLine), 'none');
  assert.equal(await page.locator('[data-sub-add]').getAttribute('placeholder'), '하위 할 일 추가');
  // ✕는 줄에 올렸을 때만
  assert.equal(await page.locator('[data-sub-delete="s3"]').evaluate(node => getComputedStyle(node).opacity), '0');
  await page.locator('[data-sub="s3"]').hover();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-sub-delete="s3"]')).opacity === '1');
  await shot(page, 'subs-pc-1320-detail');

  let writes = db.writes.length;
  const add = page.locator('[data-sub-add]');
  // 입력하는 동안에는 저장하지 않고, Enter로 추가 · 커서 유지
  await add.click();
  await add.pressSequentially('발표 자료 묶기');
  await settle();
  assert.equal(db.writes.length, writes, '입력 중 저장 없음');
  await add.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('[data-subs-list] [data-sub]').length === 5);
  assert.equal(await page.evaluate(() => document.activeElement?.matches('[data-sub-add]')), true, '커서 유지');
  assert.equal(await add.inputValue(), '');
  await settle();
  assert.equal(db.writes.length, ++writes);
  assert.equal(savedSubs(db, 'a1').at(-1).t, '발표 자료 묶기');
  assert.equal(await page.locator('[data-task="a1"] [data-sub-count]').textContent(), '2/5');
  assert.equal(await page.locator('.sl-subs-count').textContent(), '2/5');
  // 빈 값은 추가하지 않고, 120자까지만
  await add.fill('    ');
  await add.press('Enter');
  await settle();
  assert.equal(db.writes.length, writes, '빈 값 저장 없음');
  await add.fill('가'.repeat(130));
  assert.equal((await add.inputValue()).length, 120);
  await add.press('Enter');
  await settle();
  assert.equal(db.writes.length, ++writes);
  assert.equal(savedSubs(db, 'a1').at(-1).t.length, 120);
  // 체크: 회색 + 취소선, 카드 숫자 갱신. 부모 업무 상태는 그대로
  await page.locator('[data-sub-toggle="s3"]').click();
  await page.waitForFunction(() => document.querySelector('[data-sub="s3"]')?.classList.contains('is-done'));
  await settle();
  assert.equal(db.writes.length, ++writes);
  assert.equal(savedSubs(db, 'a1').find(sub => sub.id === 's3').done, true);
  assert.equal(db.worklog.tasks.find(item => item.id === 'a1').status, 'doing');
  assert.equal(await page.locator('[data-task="a1"] [data-sub-count]').textContent(), '3/6');
  // 글자 눌러 고치기: Enter = 저장
  await page.locator('[data-sub-edit="s4"]').click();
  const edit = page.locator('[data-sub-input="s4"]');
  await edit.waitFor();
  assert.equal(await edit.evaluate(node => document.activeElement === node), true);
  await edit.fill('공유 전 최종 검토');
  await settle();
  assert.equal(db.writes.length, writes, '고치는 중 저장 없음');
  await edit.press('Enter');
  await page.waitForFunction(() => document.querySelector('[data-sub-edit="s4"]')?.textContent === '공유 전 최종 검토');
  await settle();
  assert.equal(db.writes.length, ++writes);
  assert.equal(savedSubs(db, 'a1').find(sub => sub.id === 's4').t, '공유 전 최종 검토');
  // Esc = 취소(창은 열린 채), 같은 글자로 Enter = 저장 없음
  await page.locator('[data-sub-edit="s4"]').click();
  await page.locator('[data-sub-input="s4"]').fill('바꾸다 취소');
  await page.locator('[data-sub-input="s4"]').press('Escape');
  await page.waitForFunction(() => document.querySelector('[data-sub-edit="s4"]')?.textContent === '공유 전 최종 검토');
  assert.equal(await page.locator('.sl-detail').count(), 1);
  await page.locator('[data-sub-edit="s4"]').click();
  await page.locator('[data-sub-input="s4"]').press('Enter');
  await settle();
  assert.equal(db.writes.length, writes, '같은 내용은 다시 저장하지 않음');
  // 바깥 클릭 = 저장
  await page.locator('[data-sub-edit="s2"]').click();
  await page.locator('[data-sub-input="s2"]').fill('표 두 개 정리');
  await page.locator('.sl-panel-kicker').click();
  await page.waitForFunction(() => document.querySelector('[data-sub-edit="s2"]')?.textContent === '표 두 개 정리');
  await settle();
  assert.equal(db.writes.length, ++writes);
  // 다 지우고 저장 = 삭제
  await page.locator('[data-sub-edit="s2"]').click();
  await page.locator('[data-sub-input="s2"]').fill('');
  await page.locator('[data-sub-input="s2"]').press('Enter');
  await page.waitForFunction(() => !document.querySelector('[data-sub="s2"]'));
  await settle();
  assert.equal(db.writes.length, ++writes);
  assert.equal(savedSubs(db, 'a1').some(sub => sub.id === 's2'), false);
  // ✕ = 확인 없이 바로 삭제
  await page.locator('[data-sub="s1"]').hover();
  await page.locator('[data-sub-delete="s1"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-sub="s1"]'));
  await settle();
  assert.equal(db.writes.length, ++writes);
  assert.deepEqual(savedSubs(db, 'a1').map(sub => sub.id).slice(0, 2), ['s3', 's4']);
  // 8개까지: 다 차면 입력 비활성 + 안내 문구. 창 높이는 그대로
  for (const text of ['자료 1', '자료 2', '자료 3', '자료 4']) { await add.fill(text); await add.press('Enter'); }
  await page.waitForFunction(() => document.querySelectorAll('[data-subs-list] [data-sub]').length === 8);
  await settle(500);
  writes += 4;
  assert.equal(db.writes.length, writes);
  assert.equal(savedSubs(db, 'a1').length, 8);
  assert.equal(await add.isDisabled(), true);
  assert.equal(await add.getAttribute('placeholder'), '8개까지 넣을 수 있어요');
  const eight = await panelBox(page);
  assert.equal(Math.round(eight.height), Math.round(first.height), '8개여도 창 높이 그대로');
  assert.equal((await noOverflow(page)).scroll, false);
  await shot(page, 'subs-pc-1320-eight');
  // 달력: 왼쪽만 달력, 오른쪽 하위 할 일은 같은 자리
  const right = await subsBox(page);
  await page.locator('[data-open-cal]').click();
  await page.locator('.sl-detail-left .sl-cal-grid').waitFor();
  assert.deepEqual(await subsBox(page), right);
  assert.equal(await page.locator('[data-subs-list] [data-sub]').count(), 8);
  assert.equal(Math.round((await panelBox(page)).height), Math.round(first.height));
  await shot(page, 'subs-pc-1320-calendar');
  // 달력 화면에서도 하위 할 일 체크 가능
  await page.locator('[data-sub-toggle="s4"]').click();
  await settle();
  assert.equal(db.writes.length, ++writes);
  await page.locator('[data-pick-date="2026-10-20"]').click();
  await page.locator('.sl-detail-left .sl-detail-main').waitFor();
  await settle();
  assert.equal(db.writes.length, ++writes);
  // 다른 필드만 고쳐도 하위 할 일은 그대로
  const before = JSON.stringify(savedSubs(db, 'a1'));
  await page.locator('[data-field="memo"]').fill('메모만 바꿈');
  await page.locator('[data-field="memo"]').press('Enter');
  await settle();
  assert.equal(db.writes.length, ++writes);
  assert.equal(db.worklog.tasks.find(item => item.id === 'a1').due, '2026-10-20');
  assert.equal(JSON.stringify(savedSubs(db, 'a1')), before);
  assert.ok(db.writes.every(entry => entry.path === '/api/worklog/patch'), '기존 patch 경로만');
  // 새로고침·다른 기기: 서버 값 그대로
  await page.locator('[data-close-detail].sl-close').click();
  const other = await h.open('worklog', { width:1320, height:900 });
  assert.equal(await other.locator('[data-task="a1"] [data-sub-count]').textContent(), '2/8');
  await other.locator('[data-task="a1"] .sl-card-title').click();
  await other.locator('.sl-detail.is-split').waitFor();
  assert.equal(await other.locator('[data-subs-list] [data-sub]').count(), 8);
  // 하위 할 일이 없으면 카드·창에 숫자 없음, 카드 높이는 같다
  db.worklog.tasks.find(item => item.id === 'a1').subs = [];
  db.worklog.revision += 1; // 다른 기기에서 비운 뒤 공유 캐시(2분)가 지난 상황
  await other.clock.setFixedTime(new Date(NOW.getTime() + 360001));
  await other.reload();
  await other.waitForFunction(() => document.getElementById('app').dataset.status === 'ready');
  await other.waitForFunction(() => document.querySelector('[data-task="a1"]') && !document.querySelector('[data-task="a1"] [data-sub-count]'));
  assert.equal(await other.locator('[data-task="a1"] .sl-card-meta').textContent(), '문서·D-6');
  assert.equal(await other.locator('[data-task="a1"]').evaluate(node => node.getBoundingClientRect().height), cardHeight);
  await other.locator('[data-task="a1"] .sl-card-title').click();
  await other.locator('.sl-detail.is-split').waitFor();
  assert.equal(await other.locator('.sl-subs-head').textContent(), '하위 할 일');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('하위 할 일 게이지: 체크 비율만큼 진행 · 전부 체크해도 업무 완료 전에는 만점·환호 없음 · 남은 개수는 업무 수', { timeout:90000 }, async () => {
  const db = fixture();
  const four = (done = 2) => Array.from({ length:4 }, (_, index) => ({ id:`g${index}`, t:`단계 ${index + 1}`, done:index < done }));
  db.worklog.tasks = [
    task('x1', { status:'done', done:true, doneAt:TODAY, prevStatus:'doing' }), task('x2', { status:'doing', subs:four() }),
    task('x3'), task('x4'), task('x5'),
    task('z1', { date:'2026-10-15' }),
    task('y1', { date:'2026-10-16', subs:[{ id:'h1', t:'반', done:true }, { id:'h2', t:'남은 반', done:false }] }), task('y2', { date:'2026-10-16' })
  ];
  const h = await setup(browser, { dbs:{ [KEY]:db } });
  const page = await h.open('worklog', { width:1320, height:900 });
  const gauge = () => page.evaluate(() => ({
    ratio:Number(document.getElementById('gauge').style.getPropertyValue('--gauge-ratio')),
    face:document.querySelector('.sl-face-img.is-on')?.dataset.face,
    cheer:document.getElementById('face').classList.contains('is-cheer'),
    remain:document.getElementById('remain').textContent
  }));
  // 5개 중 완료 1 + 2/4 하나 → 30%
  let g = await gauge();
  assert.deepEqual([g.ratio, g.face, g.remain], [.3, 'v', '4개 남음']);
  // 완료·하위 진행 모두 0 → 손 흔들기, 완료 없이 하위 진행만 → 브이
  await page.locator('[data-day="1"]').click();
  g = await gauge();
  assert.deepEqual([g.ratio, g.face], [0, 'wave']);
  await page.locator('[data-day="1"]').click();
  g = await gauge();
  assert.deepEqual([g.ratio, g.face, g.remain], [.25, 'v', '2개 남음']);
  await page.locator('[data-go-today]').click();
  // 하위 할 일 전부 체크(업무는 미완료) → 1 바로 아래, 환호 없음. 부드럽게 이동(값이 바뀔 때만)
  await page.locator('[data-task="x2"] .sl-card-title').click();
  await page.locator('[data-sub-toggle="g2"]').click();
  await page.waitForFunction(() => !document.getElementById('gauge').classList.contains('is-instant'));
  assert.match(await page.locator('#progress').evaluate(node => getComputedStyle(node).transition), /width/);
  await page.locator('[data-sub-toggle="g3"]').click();
  await settle();
  g = await gauge();
  assert.ok(Math.abs(g.ratio - (1 + .99) / 5) < 1e-9, String(g.ratio));
  assert.deepEqual([g.face, g.cheer, g.remain], ['v', false, '4개 남음']);
  assert.equal(db.worklog.tasks.find(item => item.id === 'x2').done, false, '하위를 다 체크해도 업무는 자동 완료되지 않음');
  await page.locator('[data-close-detail].sl-close').click();
  // 업무를 모두 실제로 완료했을 때만 만점 + 웃음 + 환호
  for (const id of ['x2', 'x3', 'x4']) { await page.locator(`[data-lane] [data-toggle="${id}"]`).click(); await settle(200); }
  g = await gauge();
  assert.equal(g.face, 'v');
  await page.locator('[data-lane] [data-toggle="x5"]').click();
  await page.waitForFunction(() => document.getElementById('face').classList.contains('is-cheer'));
  g = await gauge();
  assert.deepEqual([g.ratio, g.face, g.remain], [1, 'smile', '모두 완료']);
  // 업무 완료를 풀어도 하위 체크는 그대로(서로 자동 연동 없음)
  assert.deepEqual(savedSubs(db, 'x2').map(sub => sub.done), [true, true, true, true]);
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('하위 할 일 숫자는 카드에만: 압축 줄·완료 줄·전체 목록 창에는 없음', { timeout:60000 }, async () => {
  const db = fixture();
  const subs = [{ id:'q1', t:'하나', done:true }, { id:'q2', t:'둘', done:false }];
  for (let i = 0; i < 14; i += 1) db.worklog.tasks.push(task(`w${i}`, { title:`대기 업무 ${i + 1} 길게 적은 업무명`, memo:'메모 한 줄', subs }));
  db.worklog.tasks.find(item => item.id === 'a8').subs = subs;
  const h = await setup(browser, { dbs:{ [KEY]:db } });
  const page = await h.open('worklog', { width:1320, height:900 });
  assert.equal(await page.locator('[data-lane="wait"]').getAttribute('data-stage'), '3');
  assert.ok(await page.locator('[data-lane="wait"] .sl-compact').count() > 0);
  assert.equal(await page.locator('.sl-compact [data-sub-count]').count(), 0);
  assert.equal(await page.locator('.sl-done-row [data-sub-count]').count(), 0);
  assert.equal(await page.locator('[data-lane="doing"] [data-task="a1"] [data-sub-count]').textContent(), '2/4');
  await page.locator('[data-more="wait"]').click();
  assert.equal(await page.locator('.sl-lane-panel [data-sub-count]').count(), 0);
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('하위 할 일 모바일 390: 정보/하위 할 일 전환 · 시안 줄 36px · 입력 16px · 체크 가로 44px · 8개여도 넘침 없음', { timeout:120000 }, async () => {
  const h = await setup(browser, { viewport:{ width:390, height:900 }, contextOptions:{ isMobile:true, hasTouch:true, deviceScaleFactor:2 } });
  const db = h.dbs[KEY];
  const page = await h.open('worklog');
  assert.deepEqual(await page.evaluate(() => ['is-narrow', 'is-touch'].map(name => document.getElementById('app').classList.contains(name))), [true, true]);
  await page.evaluate(() => document.fonts.ready);
  await settle(200);
  await shot(page, 'subs-mobile-390-board');
  await page.locator('[data-lane] [data-task="a1"]').tap();
  await page.locator('.sl-detail.is-tabs').waitFor();
  assert.deepEqual(await page.locator('[data-detail-tab]').allTextContents(), ['정보', '하위 할 일 2/4']);
  // 시안: 전환 버튼의 완료/전체는 글자보다 연한 회색
  const tabColors = await page.locator('[data-detail-tab="subs"]').evaluate(node => [getComputedStyle(node).color, getComputedStyle(node.querySelector('.sl-tab-count')).color]);
  assert.notEqual(tabColors[0], tabColors[1]);
  assert.equal(await page.locator('[data-detail-tab="info"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.sl-subs').isVisible(), false);
  assert.equal(await page.locator('.sl-detail-info').isVisible(), true);
  // 버튼 모양은 업무/일상 전환과 같다
  const look = selector => page.locator(selector).evaluate(node => { const s = getComputedStyle(node); return [s.fontSize, s.fontWeight, s.borderRadius, s.backgroundColor, s.padding]; });
  assert.deepEqual(await look('[data-detail-tab="info"]'), await look('#modeToggle [data-mode="work"]'));
  await settle(600);
  await shot(page, 'subs-mobile-390-info');
  const infoBox = await panelBox(page);
  const titleTop = await page.locator('[data-field="title"]').evaluate(node => node.getBoundingClientRect().top);
  await page.locator('[data-detail-tab="subs"]').tap();
  await page.waitForFunction(() => document.querySelector('.sl-detail').dataset.tab === 'subs');
  assert.equal(await page.locator('.sl-detail-info').isVisible(), false);
  assert.equal(await page.locator('.sl-subs').isVisible(), true);
  assert.equal(await page.locator('.sl-subs-head').count(), 0, '좁은 폭은 목록만');
  // 시안: 창 높이는 내용만큼(하위 할 일이 적으면 창이 낮아지고 입력칸 아래에 빈 공간이 없음). 창 안에서 업무명 자리는 같다
  const fourBox = await panelBox(page);
  assert.ok(fourBox.height < infoBox.height - 50, JSON.stringify([fourBox.height, infoBox.height]));
  assert.equal(Math.round(fourBox.y + fourBox.height), Math.round(infoBox.y + infoBox.height), '아래 끝은 그대로');
  assert.equal(await page.locator('[data-field="title"]').evaluate(node => node.getBoundingClientRect().top) - fourBox.y, titleTop - infoBox.y);
  const below = await page.evaluate(() => {
    const panel = document.querySelector('.sl-detail');
    return Math.round(panel.getBoundingClientRect().bottom - document.querySelector('[data-sub-add]').getBoundingClientRect().bottom) - parseFloat(getComputedStyle(panel).paddingBottom);
  });
  assert.ok(Math.abs(below) <= 1, `입력칸 아래 빈 공간 ${below}px`);
  await settle();
  await shot(page, 'subs-mobile-390-subs-four');
  // 시안: 줄 36px 간격 · 글자 14px · 입력칸 36px(글자 16px). 체크 누르는 영역은 가로 44px · 세로 줄 높이 전체, ✕는 항상 보임
  const metrics = await page.evaluate(() => {
    const row = document.querySelector('[data-sub="s1"]');
    const next = document.querySelector('[data-sub="s2"]');
    const add = document.querySelector('[data-sub-add]');
    const check = row.querySelector('.sl-check').getBoundingClientRect();
    const x = row.querySelector('.sl-delete');
    const xHit = getComputedStyle(x, '::after');
    return { row:row.getBoundingClientRect().height, pitch:next.getBoundingClientRect().top - row.getBoundingClientRect().top,
      text:getComputedStyle(row.querySelector('.sl-sub-text')).fontSize,
      add:[add.getBoundingClientRect().height, getComputedStyle(add).fontSize], x:getComputedStyle(x).opacity,
      xHit:[x.getBoundingClientRect().width - parseFloat(xHit.left) - parseFloat(xHit.right), x.getBoundingClientRect().height - parseFloat(xHit.top) - parseFloat(xHit.bottom)],
      check:[check.width, check.height] };
  });
  assert.deepEqual(metrics, { row:36, pitch:36, text:'14px', add:[36, '16px'], x:'1', xHit:[44, 36], check:[44, 36] });
  // 추가 → 8개, 넘침·스크롤 없음
  const add = page.locator('[data-sub-add]');
  for (const text of ['모바일 하나', '모바일 둘', '모바일 셋', '모바일 넷']) { await add.fill(text); await add.press('Enter'); }
  await page.waitForFunction(() => document.querySelectorAll('[data-subs-list] [data-sub]').length === 8);
  await settle(500);
  assert.equal(savedSubs(db, 'a1').length, 8);
  assert.equal(await add.isDisabled(), true);
  assert.equal(await page.locator('[data-detail-tab="subs"]').textContent(), '하위 할 일 2/8');
  const sheet = await page.locator('.sl-detail').evaluate(node => ({ scroll:node.scrollHeight - node.clientHeight, top:node.getBoundingClientRect().top, bottom:node.getBoundingClientRect().bottom }));
  assert.ok(sheet.scroll <= 1 && sheet.top >= 0 && sheet.bottom <= 900, JSON.stringify(sheet));
  assert.equal((await noOverflow(page)).scroll, false);
  // 터치: 체크·✕(항상 보임)
  await page.locator('[data-sub-toggle="s3"]').tap();
  await page.waitForFunction(() => document.querySelector('[data-sub="s3"]')?.classList.contains('is-done'));
  await settle();
  await shot(page, 'subs-mobile-390-subs');
  await page.locator('[data-sub-edit="s4"]').tap();
  await page.locator('[data-sub-input="s4"]').waitFor();
  assert.equal(await page.locator('[data-sub-input="s4"]').evaluate(node => getComputedStyle(node).fontSize), '16px');
  await page.locator('[data-sub-input="s4"]').press('Escape');
  await page.locator('[data-sub-delete="s4"]').tap();
  await page.waitForFunction(() => !document.querySelector('[data-sub="s4"]'));
  await settle();
  assert.equal(savedSubs(db, 'a1').length, 7);
  assert.equal(await add.isDisabled(), false);
  await page.locator('[data-detail-tab="info"]').tap();
  assert.equal(await page.locator('.sl-detail-info').isVisible(), true);
  assert.ok(Math.abs((await panelBox(page)).height - infoBox.height) <= 1, '정보로 돌아오면 원래 높이');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('보드: 글꼴을 받는 중에 맞춘 배치는 글꼴을 받은 뒤 다시 맞춘다(모바일 390 처음 열 때 불필요한 압축 없음)', { timeout:60000 }, async () => {
  const h = await setup(browser, { viewport:{ width:390, height:900 }, contextOptions:{ isMobile:true, hasTouch:true } });
  const page = await h.open('worklog');
  await page.evaluate(() => document.fonts.ready);
  await settle(200);
  const stages = () => page.evaluate(() => [...document.querySelectorAll('[data-lane]')].map(node => node.dataset.stage).join(','));
  const atLoad = await stages();
  // 크기를 바꿔 다시 그린 배치(글꼴을 다 받은 상태)와 같아야 한다
  await page.setViewportSize({ width:391, height:900 }); await settle(200);
  await page.setViewportSize({ width:390, height:900 }); await settle(200);
  assert.equal(atLoad, await stages());
  assert.equal(await page.locator('[data-task="a1"] [data-sub-count]').textContent(), '2/4', '카드에 완료/전체가 보임');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('하위 할 일 아이패드 1130(터치): 두 칸 · ✕ 항상 보임 · 8개여도 창 높이 그대로', { timeout:90000 }, async () => {
  const h = await setup(browser, { viewport:{ width:1130, height:900 }, contextOptions:{ isMobile:true, hasTouch:true, deviceScaleFactor:2 } });
  const page = await h.open('worklog');
  assert.equal(await page.evaluate(() => document.getElementById('app').classList.contains('is-touch')), true);
  await page.locator('[data-task="a1"] .sl-card-title').tap();
  await page.locator('.sl-detail.is-split').waitFor();
  const first = await panelBox(page);
  assert.equal(Math.round(first.width), 820);
  assert.equal(await page.locator('[data-sub-delete="s1"]').evaluate(node => getComputedStyle(node).opacity), '1');
  assert.equal(Math.round(await page.locator('[data-sub="s1"]').evaluate(node => node.getBoundingClientRect().height)), 40);
  const add = page.locator('[data-sub-add]');
  for (const text of ['패드 하나', '패드 둘', '패드 셋', '패드 넷']) { await add.fill(text); await add.press('Enter'); }
  await page.waitForFunction(() => document.querySelectorAll('[data-subs-list] [data-sub]').length === 8);
  await settle(500);
  assert.equal(Math.round((await panelBox(page)).height), Math.round(first.height));
  assert.equal((await noOverflow(page)).scroll, false);
  await shot(page, 'subs-ipad-1130');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('하위 할 일: subs를 모르는 현재 서버에서는 예전 창(420px)·카드 그대로', { timeout:60000 }, async () => {
  const h = await setup(browser, { legacy:true });
  const page = await h.open('worklog', { width:1320, height:900 });
  assert.equal(await page.locator('[data-sub-count]').count(), 0);
  await page.locator('[data-task="a1"] .sl-card-title').click();
  await page.locator('.sl-detail').waitFor();
  assert.equal(Math.round((await panelBox(page)).width), 420);
  assert.equal(await page.locator('.sl-subs, [data-detail-tab]').count(), 0);
  assert.equal(await page.locator('.sl-panel-kicker').textContent(), '세부 정보');
  assert.deepEqual(h.errors, []);
  await h.context.close();
});

test('하위 할 일 저장 실패: 공통 오류 안내 후 서버 값으로 되돌린다', { timeout:60000 }, async () => {
  const h = await setup(browser);
  const db = h.dbs[KEY];
  const page = await h.open('worklog', { width:1320, height:900 });
  await page.locator('[data-task="a1"] .sl-card-title').click();
  await page.locator('.sl-detail.is-split').waitFor();
  db.failWrites = true;
  await page.locator('[data-sub-toggle="s3"]').click();
  await page.waitForFunction(() => document.getElementById('live').textContent.includes('저장하지 못했어요'));
  await page.waitForFunction(() => !document.querySelector('[data-sub="s3"]').classList.contains('is-done'));
  await page.locator('[data-sub-add]').fill('실패할 항목');
  await page.locator('[data-sub-add]').press('Enter');
  await settle(600);
  assert.equal(await page.locator('[data-subs-list] [data-sub]').count(), 4, '서버 값(4개)으로 되돌림');
  assert.equal(await page.locator('[data-task="a1"] [data-sub-count]').textContent(), '2/4');
  assert.ok(db.failedWrites >= 2);
  assert.deepEqual(savedSubs(db, 'a1').map(sub => sub.done), [true, true, false, false]);
  assert.deepEqual(h.errors.filter(message => !/500|Failed to load resource/.test(message)), []);
  await h.context.close();
});
