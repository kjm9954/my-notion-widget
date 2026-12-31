// 업무일지 하위 할 일(subs) 서버 검증. 실제 SQLite(node:sqlite)를 D1 모양으로 감싸 worker.js를 그대로 돌린다. 테스트 데이터만 사용.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker, { normalizeWorklogState, rollWorklogState } from "../worker.js";

const W = "w_worklog_subs_test_instance_0001";
const migration = await readFile(new URL("../migrations/0004_worklog_rows.sql", import.meta.url), "utf8");

function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE widget_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updatedAt TEXT)");
  db.exec(migration);
  db.prepare("INSERT INTO widget_settings VALUES (?, ?, ?)").run(`instance-meta:${W}`, JSON.stringify({ id:W }), "x");
  const exec = (sql, params) => {
    if (/^\s*SELECT/i.test(sql)) return { results:db.prepare(sql).all(...params), meta:{ changes:0 } };
    const result = db.prepare(sql).run(...params);
    return { results:[], meta:{ changes:result.changes } };
  };
  const statement = (sql, params) => ({
    sql, params,
    async all() { return { results:db.prepare(sql).all(...params) }; },
    async first() { return db.prepare(sql).get(...params) ?? null; },
    async run() { return exec(sql, params); },
  });
  const DB = {
    prepare(sql) { return { bind(...params) { return statement(sql, params); } }; },
    async batch(statements) {
      db.exec("BEGIN");
      try { const out = statements.map(s => exec(s.sql, s.params)); db.exec("COMMIT"); return out; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
  return { env:{ DB }, db };
}
async function call(env, method, path, body) {
  const request = new Request(`https://x.test${path}?w=${W}`, { method, ...(body ? { body:JSON.stringify(body), headers:{ "Content-Type":"application/json" } } : {}) });
  const response = await worker.fetch(request, env, {});
  const json = await response.json();
  assert.equal(json.ok, true, JSON.stringify(json));
  return json.data;
}
const task = (id, extra = {}) => ({ id, mode:"life", date:"2099-01-01", proj:"", title:`테스트 업무 ${id}`, status:"wait", done:false, ...extra });
const find = (state, id) => state.tasks.find(item => item.id === id);

test("subs 정규화: 없으면 빈 배열, 120자·빈 값·중복 id·8개 제한, done은 true만", () => {
  assert.deepEqual(normalizeWorklogState({ tasks:[task("a")] }).tasks[0].subs, []);
  const long = "가".repeat(130);
  const subs = normalizeWorklogState({ tasks:[task("a", { subs:[
    { id:"s1", t:"  앞뒤 공백  ", done:true },
    { id:"s2", t:"   " },
    { id:"", t:"id 없음" },
    { id:"s1", t:"중복 id" },
    { id:"s3", t:long, done:"yes" },
    ...Array.from({ length:10 }, (_, index) => ({ id:`n${index}`, t:`항목 ${index}` })),
  ] })] }).tasks[0].subs;
  assert.equal(subs.length, 8);
  assert.deepEqual(subs[0], { id:"s1", t:"앞뒤 공백", done:true });
  assert.equal(subs[1].id, "s3");
  assert.equal(subs[1].t.length, 120);
  assert.equal(subs[1].done, false);
  assert.deepEqual(subs.slice(2).map(sub => sub.id), ["n0", "n1", "n2", "n3", "n4", "n5"]);
  assert.deepEqual(normalizeWorklogState({ tasks:[task("a", { subs:"x" })] }).tasks[0].subs, []);
});

test("날짜 이월 때 하위 할 일도 함께 옮겨진다", () => {
  const subs = [{ id:"s1", t:"하위", done:true }, { id:"s2", t:"둘째", done:false }];
  const rolled = rollWorklogState({ tasks:[task("a", { mode:"life", date:"2026-08-08", subs })] }, new Date("2026-08-08T21:00:00.000Z"));
  assert.equal(rolled.moved, 1);
  assert.equal(rolled.state.tasks[0].date, "2026-08-09");
  assert.deepEqual(rolled.state.tasks[0].subs, subs);
});

test("patch 저장: subs 저장·유지(subs 없는 upsert)·비우기·삭제, 이월 후에도 유지", async () => {
  const { env, db } = d1();
  const subs = [{ id:"s1", t:"첫째", done:true }, { id:"s2", t:"둘째", done:false }];
  let state = await call(env, "POST", "/api/worklog/patch", { upserts:[task("a", { subs }), task("b")] });
  assert.deepEqual(find(state, "a").subs, subs);
  assert.deepEqual(find(state, "b").subs, []);
  // 새로 읽어도 같다(새로고침·다른 기기)
  state = await call(env, "GET", "/api/worklog/state");
  assert.deepEqual(find(state, "a").subs, subs);

  // subs를 모르는 위젯(기존 업무일지 등)이 다른 필드만 바꿔 저장해도 subs는 유지
  const { subs:_omit, ...withoutSubs } = find(state, "a");
  state = await call(env, "POST", "/api/worklog/patch", { upserts:[{ ...withoutSubs, title:"제목만 바꿈", done:true, status:"done" }] });
  assert.equal(find(state, "a").title, "제목만 바꿈");
  assert.equal(find(state, "a").done, true);
  assert.deepEqual(find(state, "a").subs, subs);
  // 부모 완료와 하위 체크는 서로 바꾸지 않는다
  assert.deepEqual(find(state, "a").subs.map(sub => sub.done), [true, false]);

  // subs를 보낸 저장은 그 값으로(비우기 포함)
  state = await call(env, "POST", "/api/worklog/patch", { upserts:[{ ...find(state, "a"), subs:[{ id:"s2", t:"둘째 수정", done:true }] }] });
  assert.deepEqual(find(state, "a").subs, [{ id:"s2", t:"둘째 수정", done:true }]);
  state = await call(env, "POST", "/api/worklog/patch", { upserts:[{ ...find(state, "a"), subs:[] }] });
  assert.deepEqual(find(state, "a").subs, []);

  // 예전에 저장된 행(payload에 subs 없음)도 읽으면 빈 배열, subs 없는 저장 후에도 빈 배열
  const legacy = { ...task("old"), date:"2099-01-02" };
  db.prepare("INSERT INTO worklog_tasks (instance_id, task_id, payload, position, updated_at) VALUES (?, ?, ?, 99, 0)").run(W, "old", JSON.stringify(legacy));
  db.prepare("UPDATE worklog_sync SET revision = revision + 1 WHERE instance_id = ?").run(W); // 실제 저장처럼 변경 번호도 올린다
  state = await call(env, "GET", "/api/worklog/state");
  assert.deepEqual(find(state, "old").subs, []);
  state = await call(env, "POST", "/api/worklog/patch", { upserts:[{ ...legacy, title:"예전 행 수정" }] });
  assert.deepEqual(find(state, "old").subs, []);
  assert.equal(JSON.parse(db.prepare("SELECT payload FROM worklog_tasks WHERE task_id = 'old'").get().payload).subs.length, 0);

  // 지난 날짜의 미완료 업무: 읽을 때 오늘로 이월되고 subs는 그대로
  const pastSubs = [{ id:"p1", t:"이월 하위", done:true }];
  await call(env, "POST", "/api/worklog/patch", { upserts:[task("past", { date:"2026-01-05", subs:pastSubs })] });
  state = await call(env, "GET", "/api/worklog/state");
  assert.notEqual(find(state, "past").date, "2026-01-05");
  assert.equal(find(state, "past").rolledFrom, "2026-01-05");
  assert.deepEqual(find(state, "past").subs, pastSubs);

  // 업무 삭제 → 그 업무의 하위 할 일도 함께 사라진다
  state = await call(env, "POST", "/api/worklog/patch", { deleteIds:["past"] });
  assert.equal(find(state, "past"), undefined);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM worklog_tasks WHERE task_id = 'past'").get().n, 0);
});
