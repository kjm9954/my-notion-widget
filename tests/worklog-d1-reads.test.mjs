// 업무일지 읽기의 D1 행 수 검증: 바뀐 게 없으면 revision 한 줄만 읽고 worklog_tasks 전체는 읽지 않는다.
// 실제 SQLite(node:sqlite)를 D1 모양으로 감싸 읽은 행을 센다. 테스트 데이터만 사용.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker.js";

const W = "w_worklog_d1_reads_test_instance_01";
const SNAPSHOT = `worklog-snapshot:${W}`;
const LIMIT = "D1_ERROR: Your account has exceeded D1's free tier daily row read limit";
const migration = readFileSync(new URL("../migrations/0004_worklog_rows.sql", import.meta.url), "utf8");
const NOON = Date.parse("2026-12-30T03:00:00Z"); // 서울 수요일 12:00

function fixture(t, { taskCount = 30 } = {}) {
  t.mock.timers.enable({ apis:["Date"], now:NOON });
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  db.exec("CREATE TABLE widget_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updatedAt TEXT)");
  db.exec(migration);
  db.prepare("INSERT INTO widget_settings VALUES (?, ?, ?)").run(`instance-meta:${W}`, JSON.stringify({ id:W }), "x");

  const logs = [];
  for (const name of ["log", "error"]) t.mock.method(console, name, line => { logs.push(String(line)); });
  const count = { full:0, taskRows:0, rows:0, kvGet:0, kvPut:0 };
  const kv = new Map();
  const hooks = { failRead:null, failBatch:null, beforeTasks:null, afterTasks:null, kvError:false };

  // 부를 때마다 새 바인딩 = 메모리가 빈 새 Worker(다른 지역·재시작)
  function isolate({ staleKv = null } = {}) {
    const run = (sql, params) => {
      if (hooks.failRead?.test(sql)) throw new Error(LIMIT);
      const rows = db.prepare(sql).all(...params);
      count.rows += rows.length;
      return rows;
    };
    const statement = (sql, params) => ({
      sql, params,
      async first() { return run(sql, params)[0] ?? null; },
      async all() {
        const tasks = /SELECT payload FROM worklog_tasks/.test(sql);
        if (tasks) { const hook = hooks.beforeTasks; hooks.beforeTasks = null; await hook?.(); }
        const results = run(sql, params);
        if (tasks) {
          count.full += 1; count.taskRows += results.length;
          const hook = hooks.afterTasks; hooks.afterTasks = null; await hook?.();
        }
        return { results };
      },
      async run() { return { meta:{ changes:Number(db.prepare(sql).run(...params).changes) } }; },
    });
    const DB = {
      prepare:sql => ({ bind:(...params) => statement(sql, params) }),
      async batch(statements) {
        if (hooks.failBatch?.()) throw new Error("D1 unavailable");
        db.exec("BEGIN");
        for (const item of statements) db.prepare(item.sql).run(...item.params);
        db.exec("COMMIT");
        return statements.map(() => ({ results:[], meta:{ changes:1 } }));
      },
    };
    const KV = {
      async get(key) { count.kvGet += 1; if (hooks.kvError) throw new Error("KV unavailable"); return staleKv ? staleKv.get(key) ?? null : kv.get(key) ?? null; },
      async put(key, value) { count.kvPut += 1; kv.set(key, value); },
    };
    const env = { DB, KV };
    const call = async (method, path, body, headers = {}) => {
      const pending = [];
      const response = await worker.fetch(new Request(`https://x.test${path}?w=${W}`, {
        method, headers, ...(body ? { body:JSON.stringify(body) } : {}),
      }), env, { waitUntil:promise => pending.push(promise) });
      await Promise.all(pending);
      return { status:response.status, ...await response.json() };
    };
    return {
      call,
      get:headers => call("GET", "/api/worklog/state", null, headers),
      revision:headers => call("GET", "/api/worklog/revision", null, headers),
      patch:body => call("POST", "/api/worklog/patch", body),
    };
  }
  // 이 동작이 읽은 양만 잰다
  async function measure(action) {
    const before = { ...count };
    const result = await action();
    return { result, ...Object.fromEntries(Object.keys(count).map(key => [key, count[key] - before[key]])) };
  }
  const snapshot = () => JSON.parse(kv.get(SNAPSHOT));
  const d1Revision = () => db.prepare("SELECT revision FROM worklog_sync WHERE instance_id = ?").get(W).revision;
  const seed = Array.from({ length:taskCount }, (_, index) => task(`t${index}`));
  return { db, kv, logs, hooks, count, isolate, measure, snapshot, d1Revision, seed, clock:t.mock.timers };
}
const task = (id, extra = {}) => ({ id, mode:"life", date:"2099-01-01", proj:"", title:`비밀 업무 ${id}`, status:"wait", done:false, ...extra });
const find = (response, id) => response.data.tasks.find(item => item.id === id);

test("수정 없이 여러 번 새로고침: 요청마다 revision 1줄(+키 확인 1줄)만 읽고 전체 읽기는 0번", async t => {
  const f = fixture(t), device = f.isolate();
  await device.patch({ upserts:f.seed });
  const first = await device.get();
  const reload = await f.measure(async () => {
    let last;
    for (let index = 0; index < 50; index += 1) last = await device.get();
    return last;
  });
  assert.equal(reload.full, 0);
  assert.equal(reload.rows, 50 * 2);
  assert.equal(reload.kvGet + reload.kvPut, 0, "메모리로 답할 때는 KV도 건드리지 않는다");
  assert.deepEqual(reload.result, first);
  const revision = await f.measure(() => device.revision());
  assert.equal(revision.rows, 2);
  assert.deepEqual(revision.result.data, { revision:f.d1Revision(), day:"2026-12-30" });

  // 메모리가 빈 새 Worker는 KV 백업으로 답한다. 내용은 D1에서 읽은 것과 같다.
  const cold = f.isolate();
  const restarted = await f.measure(() => cold.get());
  assert.equal(restarted.full, 0);
  assert.equal(restarted.rows, 2);
  assert.equal(restarted.kvPut, 0);
  assert.deepEqual(restarted.result, first);
  const warm = await f.measure(() => cold.get());
  assert.equal(warm.kvGet, 0);
});

test("업무 1개 수정: 다음 읽기의 전체 읽기는 최대 1번, 그 뒤로는 다시 0번", async t => {
  const f = fixture(t), a = f.isolate();
  await a.patch({ upserts:f.seed }); await a.get();
  const oldKv = new Map(f.kv);
  const save = await f.measure(() => a.patch({ upserts:[task("t0", { title:"고친 제목" })] }));
  assert.equal(save.full, 1, "저장 결과를 돌려주는 읽기 1번");
  assert.equal(save.kvPut, 1);
  assert.equal((await f.measure(() => a.get())).full, 0);
  // 다른 지역: KV가 아직 예전 것이면 전체를 한 번 읽고 그 뒤로 건너뛴다. 예전 내용은 돌려주지 않는다.
  const far = f.isolate({ staleKv:oldKv });
  const next = await f.measure(() => far.get());
  assert.equal(next.full, 1);
  assert.equal(next.kvPut, 0, "읽기만으로 KV를 다시 쓰지 않는다");
  assert.equal(find(next.result, "t0").title, "고친 제목");
  assert.equal((await f.measure(() => far.get())).full, 0);
});

test("다른 기기에서 바꾼 내용은 바로 다음 읽기에 보인다", async t => {
  const f = fixture(t), pc = f.isolate(), phone = f.isolate();
  await pc.patch({ upserts:f.seed }); await pc.get(); await phone.get();
  const before = (await pc.revision()).data.revision;
  await phone.patch({ upserts:[task("t1", { status:"doing" })], deleteIds:["t2"] });
  assert.notEqual((await pc.revision()).data.revision, before);
  const seen = await f.measure(() => pc.get());
  assert.equal(find(seen.result, "t1").status, "doing");
  assert.equal(find(seen.result, "t2"), undefined);
  assert.ok(seen.full <= 1);
});

test("날짜가 바뀐 뒤 첫 읽기: 전체를 읽어 이월·저장하고, 그 뒤로는 건너뛴다", async t => {
  const f = fixture(t), device = f.isolate();
  await device.patch({ upserts:[...f.seed, task("open", { date:"2026-12-30" }), task("done", { date:"2026-12-30", done:true, status:"done" })] });
  await device.get();
  f.clock.setTime(Date.parse("2026-12-30T20:59:00Z")); // 서울 목요일 05:59 → 아직 수요일 업무일
  assert.equal((await f.measure(() => device.get())).full, 0);
  f.clock.setTime(Date.parse("2026-12-30T21:00:00Z")); // 서울 목요일 06:00
  const first = await f.measure(() => device.get());
  assert.ok(first.full >= 1);
  assert.equal(first.kvPut, 1);
  assert.equal(first.result.data.lastRollDay, "2026-12-31");
  assert.equal(find(first.result, "open").date, "2026-12-31");
  assert.equal(find(first.result, "open").rolledFrom, "2026-12-30");
  assert.equal(find(first.result, "done").date, "2026-12-30");
  assert.equal(JSON.parse(f.db.prepare("SELECT payload FROM worklog_tasks WHERE task_id = 'open'").get().payload).date, "2026-12-31");
  for (const reader of [device, f.isolate()]) {
    const next = await f.measure(() => reader.get());
    assert.equal(next.full, 0);
    assert.deepEqual(next.result, first.result);
  }
  // 옮길 업무가 없는 날도 첫 읽기 한 번으로 끝난다
  f.clock.setTime(Date.parse("2027-01-01T03:00:00Z"));
  await device.patch({ upserts:[task("open", { done:true, status:"done" })] });
  await device.get();
  f.clock.setTime(Date.parse("2027-01-02T03:00:00Z"));
  assert.ok((await f.measure(() => device.get())).full >= 1);
  assert.equal((await f.measure(() => device.get())).full, 0);
});

test("오늘 이월 뒤에 생긴 지난 날짜 미완료 업무도 다음 읽기에서 이월된다(기억한 결과로 넘기지 않음)", async t => {
  const f = fixture(t), device = f.isolate();
  await device.patch({ upserts:f.seed }); await device.get();
  await device.patch({ upserts:[task("past", { date:"2026-12-01" })] });
  assert.equal(f.snapshot().revision, f.d1Revision());
  const next = await f.measure(() => f.isolate().get());
  assert.equal(find(next.result, "past").date, "2026-12-30");
  assert.equal((await f.measure(() => device.get())).full, 0);
});

test("모든 저장 경로가 메모리와 KV 백업을 갱신하고, 바뀐 게 없으면 KV를 쓰지 않는다", async t => {
  const f = fixture(t), device = f.isolate();
  await device.patch({ upserts:f.seed }); await device.get();
  const writes = [
    ["/api/worklog/patch", { upserts:[task("new")] }, data => data.tasks.some(item => item.id === "new")],
    ["/api/worklog/view", { view:"memo" }, data => data.workView === "memo"],
    ["/api/worklog/column-split", { mode:"life", value:0.4 }, data => data.columnSplit.life === 0.4 && data.workView === "memo"],
    ["/api/worklog/state", { tasks:[task("merged")], lastRollDay:"2026-12-30", workView:"memo", columnSplit:{ life:0.4 } }, data => data.tasks.some(item => item.id === "merged")],
  ];
  for (const [path, body, applied] of writes) {
    const saved = await f.measure(() => device.call("POST", path, body));
    assert.equal(saved.result.status, 200, path);
    assert.ok(applied(saved.result.data), path);
    assert.equal(saved.kvPut, 1, path);
    assert.ok(saved.full <= 1, `${path}: 저장 결과 읽기 1번`);
    assert.deepEqual(f.snapshot(), saved.result.data, path);
    assert.equal(f.snapshot().revision, f.d1Revision(), path);
    for (const reader of [device, f.isolate()]) {
      const next = await f.measure(() => reader.get());
      assert.equal(next.full, 0, path);
      assert.deepEqual(next.result.data, saved.result.data, path);
    }
  }
  for (const [path, body] of [writes[1], writes[2], ["/api/worklog/patch", { upserts:[task("new")] }]]) {
    assert.equal((await f.measure(() => device.call("POST", path, body))).kvPut, 0, `${path} 같은 내용 다시 저장`);
    assert.equal((await f.measure(() => device.get())).full, 0);
  }
});

test("읽는 도중에 다른 저장이 끼어들어도 예전 내용이 새 번호로 남지 않는다", async t => {
  for (const moment of ["beforeTasks", "afterTasks"]) {
    await t.test(moment, async t => {
      const f = fixture(t), writer = f.isolate();
      await writer.patch({ upserts:f.seed }); await writer.get();
      f.kv.clear();
      const reader = f.isolate();
      f.hooks[moment] = () => writer.patch({ upserts:[task("t0", { title:"끼어든 저장" })], meta:{ workView:"memo" } });
      await reader.get();
      for (const device of [reader, writer, f.isolate()]) {
        const { data } = await device.get();
        assert.equal(data.tasks.find(item => item.id === "t0").title, "끼어든 저장");
        assert.equal(data.workView, "memo");
        assert.equal(data.revision, f.d1Revision());
      }
    });
  }
});

test("큰 저장이 중간에 실패해도 다음 읽기는 D1의 지금 내용을 돌려준다", async t => {
  const f = fixture(t), device = f.isolate();
  await device.patch({ upserts:f.seed }); await device.get();
  let batches = 0;
  f.hooks.failBatch = () => (batches += 1) === 2;
  const many = Array.from({ length:60 }, (_, index) => task(`many${index}`));
  assert.equal((await device.patch({ upserts:many })).status, 500);
  f.hooks.failBatch = null;
  const stored = f.db.prepare("SELECT COUNT(*) AS n FROM worklog_tasks").get().n;
  assert.ok(stored > f.seed.length && stored < f.seed.length + many.length);
  assert.equal((await device.get()).data.tasks.length, stored);
});

test("D1 한도 초과 대체 동작 유지: 키 확인·revision·전체 읽기 어디서 막혀도 KV 백업으로 답한다", async t => {
  const f = fixture(t), device = f.isolate();
  await device.patch({ upserts:f.seed });
  const saved = (await device.get()).data;
  f.db.prepare("UPDATE worklog_sync SET revision = revision + 1").run(); // 전체 읽기까지 가게 만든다
  for (const blocked of [/widget_settings/, /worklog_sync/, /SELECT payload FROM worklog_tasks/]) {
    f.hooks.failRead = blocked;
    const state = await f.measure(() => f.isolate().get());
    assert.equal(state.result.status, 200); assert.equal(state.result.cached, true);
    assert.deepEqual(state.result.data, saved);
    assert.equal(state.kvPut, 0);
  }
  f.hooks.failRead = /worklog_sync/;
  assert.equal((await device.revision()).data.cached, true);
  f.hooks.failRead = null; f.hooks.kvError = true;
  assert.equal((await f.isolate().get()).data.tasks.length, f.seed.length, "KV를 못 읽으면 D1에서 읽는다");
});

test("읽기 기록: 요청마다 한 줄, 파일 이름·클라이언트·full/skip만 남고 키와 업무 내용은 없다", async t => {
  const f = fixture(t), device = f.isolate();
  await device.patch({ upserts:f.seed });
  f.logs.length = 0;
  const Chrome = { "User-Agent":"Mozilla/5.0 (Windows NT 10.0) Chrome/140" };
  await f.isolate({ staleKv:new Map() }).get({ ...Chrome, Referer:`https://kjm9954.github.io/my-notion-widget/sky-lime/Worklog/worklog-sky-lime.html?w=${W}` });
  await device.get();
  await device.revision({ ...Chrome, Referer:"https://kjm9954.github.io/" });
  await device.revision({ Referer:`https://example.test/${W}` });
  f.hooks.failRead = /./;
  await device.revision();
  assert.deepEqual(f.logs.filter(line => line.startsWith("worklog-read")), [
    "worklog-read /api/worklog/state worklog-sky-lime.html 브라우저 full",
    "worklog-read /api/worklog/state no-referer 기타 skip",
    "worklog-read /api/worklog/revision origin-only 브라우저 skip",
    "worklog-read /api/worklog/revision other 기타 skip",
    "worklog-read /api/worklog/revision no-referer 기타 skip",
  ]);
  assert.ok(f.logs.every(line => !line.includes(W) && !line.includes("비밀 업무")));
});
