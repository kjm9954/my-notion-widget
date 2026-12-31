import {
  NOTION_API_VERSION,
  addDateKeyDays,
  currentSkippableOccurrence,
  dueOccurrence,
  expiredSkipAction,
  normalizeScheduleInput,
  seoulDateKey,
  seoulDateTimeToMs,
  upcomingOccurrences,
  weekdayOfDateKey,
} from "./schedule-core.js";
import {
  createReadingBook,
  createReadingQuotes,
  deleteReadingQuote,
  loadReadingLibrary,
  readingDateKey,
  updateReadingBook,
  updateReadingQuote,
} from "./reading-notion.js";
import { stableJson, withKvKeyLock } from "./kv-write-policy.mjs";

const PUBLIC_WIDGET_BASE_URL = "https://kjm9954.github.io/my-notion-widget";
const OAUTH_STATE_TTL_SECONDS = 600;
const OAUTH_INSTANCE_PLACEHOLDERS = new Set([
  "NOTION_WIDGET_INSTANCE_ID",
  "__NOTION_WIDGET_INSTANCE_ID__",
  "WORKLOG_INSTANCE_ID",
  "__WORKLOG_INSTANCE_ID__",
  "INSTANCE_ID",
  "template",
  "TEMPLATE",
]);
const PUBLIC_WIDGET_PATH_RE = /^(?:index\.html|(?:game-log-diary|growth-page|reading-notes|thought-box|Worklog)\/[A-Za-z0-9._-]+\.html|public-connect\.html)$/;

export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    const path = url.pathname;
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });

    try {
      if (path === "/auth/notion/start" && request.method === "GET") {
        return startNotionInstall(request, env);
      }
      if (path === "/auth/notion/callback" && request.method === "GET") {
        return finishNotionInstall(request, env);
      }
      if (path === "/install/success" && request.method === "GET") {
        return notionInstallSuccess(request, env);
      }

      if (path === "/api/instance/create" && request.method === "POST") {
        const instanceId = `w_${crypto.randomUUID().replaceAll("-", "")}`;
        const meta = { id: instanceId, createdAt: new Date().toISOString() };
        await saveRawSetting(env, instanceMetaKey(instanceId), meta);
        return json({ ok: true, data: meta }, 201);
      }

      // ───────── 인수인계 Q&A (등록된 방 키로만 접근) ─────────
      if (path.startsWith("/api/qa/")) {
        return await handleQaRequest(request, env, url, json, cors);
      }

      const rawInstanceId = url.searchParams.get("w") || "";
      if (rawInstanceId && !isValidInstanceId(rawInstanceId)) {
        return json({ ok: false, error: "invalid widget instance" }, 400);
      }
      if (rawInstanceId) {
        let meta;
        try {
          meta = await loadRawSetting(env, instanceMetaKey(rawInstanceId), null);
        } catch (error) {
          const fallback = await worklogReadFallback(json, path, request.method, env, rawInstanceId, error);
          if (fallback) {
            logWorklogRead(request, path, false);
            return fallback;
          }
          throw error;
        }
        if (!meta) return json({ ok: false, error: "unknown widget instance" }, 404);
        env = instanceEnv(env, rawInstanceId);
      }

      if (path === "/api/instance" && request.method === "GET") {
        return json({ ok: true, data: rawInstanceId ? { id: rawInstanceId } : { id: null, legacy: true } });
      }

      // ───────── 일기 ─────────
      if (path === "/api/diary/save" && request.method === "POST") {
        const d = await request.json();
        if (!validDateKey(d?.date)) return json({ ok: false, error: "invalid date" }, 400);
        const now = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO diary (date, mode, mood, achievements, images, quest, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(date) DO UPDATE SET
             mode=excluded.mode, mood=excluded.mood, achievements=excluded.achievements,
             images=excluded.images, quest=excluded.quest, updatedAt=excluded.updatedAt`
        ).bind(diaryStorageDate(env, d.date), d.mode || null, d.mood || null,
               JSON.stringify(d.achievements || []), JSON.stringify(d.images || []),
               JSON.stringify(d.quest || null), d.createdAt || now, now).run();
        return json({ ok: true });
      }

      if (path === "/api/diary/get") {
        const date = url.searchParams.get("date");
        if (!validDateKey(date)) return json({ ok: false, error: "invalid date" }, 400);
        const row = await env.DB.prepare(`SELECT * FROM diary WHERE date = ?`).bind(diaryStorageDate(env, date)).first();
        return json({ ok: true, data: row ? parseDiary(row, env) : null });
      }

      if (path === "/api/diary/range") {
        const start = url.searchParams.get("start");
        const end = url.searchParams.get("end");
        if (!validDiaryRangeKey(start) || !validDiaryRangeKey(end) || start > end) {
          return json({ ok: false, error: "invalid date range" }, 400);
        }
        const { results } = await env.DB.prepare(
          `SELECT * FROM diary WHERE date >= ? AND date <= ? ORDER BY date ASC`
        ).bind(diaryStorageDate(env, start), diaryStorageDate(env, end)).all();
        return json({ ok: true, data: (results || []).map(row => parseDiary(row, env)) });
      }

      if (path === "/api/diary/dates") {
        const { results } = env.__instanceId
          ? await env.DB.prepare(`SELECT date FROM diary WHERE date >= ? AND date <= ? ORDER BY date ASC`)
              .bind(diaryStorageDate(env, "0000-01-01"), diaryStorageDate(env, "9999-12-31")).all()
          : await env.DB.prepare(`SELECT date FROM diary WHERE length(date) = 10 ORDER BY date ASC`).all();
        return json({ ok: true, data: (results || []).map(row => diaryPublicDate(env, row.date)) });
      }

      if (path === "/api/diary/delete" && request.method === "POST") {
        const { date } = await request.json();
        if (!validDateKey(date)) return json({ ok: false, error: "invalid date" }, 400);
        await env.DB.prepare(`DELETE FROM diary WHERE date = ?`).bind(diaryStorageDate(env, date)).run();
        return json({ ok: true });
      }

      // ───────── 감정 단어 ─────────
      if (path === "/api/settings/mood-words" && request.method === "GET") {
        return json({ ok: true, data: normalizeMoodWords(await loadSetting(env, "moodWords", [])) });
      }

      if (path === "/api/settings/mood-words" && request.method === "POST") {
        const body = await request.json();
        if (!Array.isArray(body?.words)) return json({ ok: false, error: "words must be an array" }, 400);
        const words = normalizeMoodWords(body?.words);
        await saveSetting(env, "moodWords", words);
        return json({ ok: true, data: words });
      }

      // ───────── 성장 스탯 ─────────
      if (path === "/api/stats/settings" && request.method === "GET") {
        const stored = await loadSetting(env, "growthStats", null);
        return json({ ok: true, data: stored ? normalizeStatsSettings(stored) : null });
      }

      if (path === "/api/stats/settings" && request.method === "POST") {
        const settings = normalizeStatsSettings(await request.json());
        await saveSetting(env, "growthStats", settings);
        return json({ ok: true, data: settings });
      }

      if (path === "/api/reading-notes/state" && request.method === "GET") {
        const state = normalizeReadingNotesState(await loadSetting(env, "readingNotes", { byDate: {} }));
        return json({ ok: true, data: state });
      }

      if (path === "/api/reading-notes/state" && request.method === "POST") {
        const state = normalizeReadingNotesState(await request.json());
        await saveSetting(env, "readingNotes", state);
        return json({ ok: true, data: state });
      }

      if (path === "/api/reading-notes/add" && request.method === "POST") {
        const body = await request.json();
        if (!validDateKey(body?.date)) return json({ ok: false, error: "invalid date" }, 400);
        const requestedCount = Math.floor(Number(body?.count));
        if (!Number.isFinite(requestedCount) || requestedCount < 1) {
          return json({ ok: false, error: "count must be a positive number" }, 400);
        }
        const count = Math.min(10000, requestedCount);
        const state = normalizeReadingNotesState(await loadSetting(env, "readingNotes", { byDate: {} }));
        state.byDate[body.date] = Math.min(1000000, (state.byDate[body.date] || 0) + count);
        await saveSetting(env, "readingNotes", state);
        return json({ ok: true, data: state });
      }

      // ───────── 노션 독서 DB ─────────
      if (path === "/api/reading/library" && request.method === "GET") {
        const fresh = url.searchParams.get("fresh") === "1";
        return json({ ok: true, data: await loadReadingLibrary(env, {
          fresh,
          waitUntil: typeof context?.waitUntil === "function" ? task => context.waitUntil(task) : undefined,
        }) });
      }

      if (path === "/api/reading/books/create" && request.method === "POST") {
        const book = await createReadingBook(env, await request.json());
        return json({ ok: true, data: book }, 201);
      }

      if (path === "/api/reading/books/update" && request.method === "POST") {
        const body = await request.json();
        const book = await updateReadingBook(env, body?.id, body?.patch || {});
        return json({ ok: true, data: book });
      }

      if (path === "/api/reading/quotes/create" && request.method === "POST") {
        const body = await request.json();
        const result = await createReadingQuotes(env, body);
        if (result.createdCount > 0) {
          const date = validDateKey(body?.date) ? body.date : readingDateKey();
          const state = normalizeReadingNotesState(await loadSetting(env, "readingNotes", { byDate: {} }));
          state.byDate[date] = Math.min(1000000, (state.byDate[date] || 0) + result.createdCount);
          await saveSetting(env, "readingNotes", state);
          result.readingNotes = state;
        }
        return json({ ok: true, data: result }, 201);
      }

      if (path === "/api/reading/quotes/update" && request.method === "POST") {
        const body = await request.json();
        const quote = await updateReadingQuote(env, body?.id, body?.patch || {}, body?.original || {});
        return json({ ok: true, data: quote });
      }

      if (path === "/api/reading/quotes/delete" && request.method === "POST") {
        const body = await request.json();
        await deleteReadingQuote(env, body?.id, body?.original || {});
        return json({ ok: true });
      }

      // ───────── 생각 ─────────
      if (path === "/api/thoughts/state" && request.method === "GET") {
        return json({ ok: true, data: await loadThoughtState(env) });
      }

      if (path === "/api/thoughts/state" && request.method === "POST") {
        const state = normalizeThoughtState(await request.json());
        const index = await loadIndexSettings(env);
        const activeThoughtIds = new Set(state.items
          .filter(item => item.cat === "방향성")
          .map(item => `thought:${item.id}`));
        const removed = Object.keys(index.items)
          .filter(id => id.startsWith("thought:") && !activeThoughtIds.has(id));
        removeIndexItems(index, removed);
        await Promise.all([saveSetting(env, "thoughtBox", state), saveSetting(env, "indexSettings", index)]);
        return json({ ok: true, data: state });
      }

      if (path === "/api/thoughts/add" && request.method === "POST") {
        const t = await request.json();
        const state = await loadThoughtState(env);
        const now = Date.now();
        const item = {
          id: crypto.randomUUID(),
          one: cleanText(t.one ?? t.content, 240),
          detail: cleanText(t.detail, 4000, false),
          cat: cleanCategory(t.cat ?? t.category, state.cats),
          created: Number(t.created) || now,
          opened: Number(t.opened) || now,
        };
        if (!item.one) return json({ ok: false, error: "content is required" }, 400);
        state.items.unshift(item);
        await saveSetting(env, "thoughtBox", state);
        return json({ ok: true, id: item.id, data: item });
      }

      if (path === "/api/thoughts/list") {
        const category = url.searchParams.get("category");
        const keyword = url.searchParams.get("keyword");
        const state = await loadThoughtState(env);
        const needle = String(keyword || "").trim().toLocaleLowerCase("ko");
        const items = state.items
          .filter(item => !category || item.cat === category)
          .filter(item => !needle || `${item.one}\n${item.detail}`.toLocaleLowerCase("ko").includes(needle))
          .sort((a, b) => b.created - a.created)
          .map(item => ({ ...item, content: item.one, category: item.cat, createdAt: new Date(item.created).toISOString(), updatedAt: new Date(item.opened).toISOString() }));
        return json({ ok: true, data: items });
      }

      if (path === "/api/thoughts/update" && request.method === "POST") {
        const t = await request.json();
        const state = await loadThoughtState(env);
        const item = state.items.find(entry => entry.id === String(t.id || ""));
        if (!item) return json({ ok: false, error: "not found" }, 404);
        const nextOne = t.one ?? t.content;
        if (nextOne !== undefined) {
          const clean = cleanText(nextOne, 240);
          if (!clean) return json({ ok: false, error: "content is required" }, 400);
          item.one = clean;
        }
        if (t.detail !== undefined) item.detail = cleanText(t.detail, 4000, false);
        const nextCat = t.cat ?? t.category;
        if (nextCat !== undefined) item.cat = cleanCategory(nextCat, state.cats);
        if (Number(t.opened) > 0) item.opened = Number(t.opened);
        const index = await loadIndexSettings(env);
        if (item.cat !== "방향성") removeIndexItems(index, [`thought:${item.id}`]);
        await Promise.all([saveSetting(env, "thoughtBox", state), saveSetting(env, "indexSettings", index)]);
        return json({ ok: true, data: item });
      }

      if (path === "/api/thoughts/delete" && request.method === "POST") {
        const { id } = await request.json();
        const state = await loadThoughtState(env);
        const sourceId = String(id || "");
        state.items = state.items.filter(item => item.id !== sourceId);
        const index = await loadIndexSettings(env);
        removeIndexItems(index, [`thought:${sourceId}`]);
        await Promise.all([saveSetting(env, "thoughtBox", state), saveSetting(env, "indexSettings", index)]);
        return json({ ok: true });
      }

      // ───────── 목표 ─────────
      if (path === "/api/goals/state" && request.method === "GET") {
        return json({ ok: true, data: await loadGoalState(env) });
      }

      if (path === "/api/goals/state" && request.method === "POST") {
        const state = normalizeGoalState(await request.json());
        const index = await loadIndexSettings(env);
        const activeGoalIds = new Set(state.goals.map(goal => `goal:${goal.id}`));
        const removed = Object.keys(index.items)
          .filter(id => id.startsWith("goal:") && !activeGoalIds.has(id));
        removeIndexItems(index, removed);
        state.goals.forEach(goal => {
          const id = `goal:${goal.id}`;
          if (!index.items[id]) index.items[id] = { scope: index.scope, q: null, st: goal.done ? "done" : "todo", p: null };
        });
        await Promise.all([saveSetting(env, "goalBox", state), saveSetting(env, "indexSettings", index)]);
        return json({ ok: true, data: state });
      }

      if (path === "/api/goals/add" && request.method === "POST") {
        const g = await request.json();
        const state = await loadGoalState(env);
        const title = cleanText(g.title ?? g.t, 240);
        if (!title) return json({ ok: false, error: "title is required" }, 400);
        const goal = {
          id: crypto.randomUUID(),
          scope: normalizeGoalScope(g.scope),
          t: title,
          done: false,
          parent: g.parentId ?? g.parent ?? null,
          createdAt: Number(g.createdAt) || Date.now(),
          completedAt: null,
        };
        state.goals.push(goal);
        const index = await loadIndexSettings(env);
        index.items[`goal:${goal.id}`] = { scope: index.scope, q: null, st: "todo", p: null };
        await Promise.all([saveSetting(env, "goalBox", state), saveSetting(env, "indexSettings", index)]);
        return json({ ok: true, id: goal.id, data: goal });
      }

      if (path === "/api/goals/list") {
        const scope = url.searchParams.get("scope");
        const state = await loadGoalState(env);
        const goals = state.goals
          .filter(goal => !scope || goal.scope === scope)
          .sort((a, b) => a.createdAt - b.createdAt)
          .map(goal => ({ ...goal, title: goal.t, parentId: goal.parent }));
        return json({ ok: true, data: goals });
      }

      if (path === "/api/goals/update" && request.method === "POST") {
        const g = await request.json();
        const state = await loadGoalState(env);
        const goal = state.goals.find(item => item.id === String(g.id || ""));
        if (!goal) return json({ ok: false, error: "not found" }, 404);
        const nextTitle = g.title ?? g.t;
        if (nextTitle !== undefined) {
          const clean = cleanText(nextTitle, 240);
          if (!clean) return json({ ok: false, error: "title is required" }, 400);
          goal.t = clean;
        }
        if (g.scope !== undefined) goal.scope = normalizeGoalScope(g.scope);
        if (g.parentId !== undefined || g.parent !== undefined) goal.parent = g.parentId ?? g.parent ?? null;
        if (g.done !== undefined) setGoalDone(goal, Boolean(g.done));
        await saveSetting(env, "goalBox", state);
        return json({ ok: true, data: goal });
      }

      if (path === "/api/goals/toggle" && request.method === "POST") {
        const { id } = await request.json();
        const state = await loadGoalState(env);
        const goal = state.goals.find(item => item.id === String(id || ""));
        if (!goal) return json({ ok: false, error: "not found" }, 404);
        setGoalDone(goal, !goal.done);
        await saveSetting(env, "goalBox", state);
        return json({ ok: true, done: goal.done, data: goal });
      }

      if (path === "/api/goals/delete" && request.method === "POST") {
        const { id, cascade } = await request.json();
        const state = await loadGoalState(env);
        const targetId = String(id || "");
        const removing = new Set([targetId]);
        if (cascade) {
          let changed = true;
          while (changed) {
            changed = false;
            state.goals.forEach(goal => {
              if (goal.parent && removing.has(goal.parent) && !removing.has(goal.id)) { removing.add(goal.id); changed = true; }
            });
          }
        } else {
          state.goals.forEach(goal => { if (goal.parent === targetId) goal.parent = null; });
        }
        state.goals = state.goals.filter(goal => !removing.has(goal.id));
        const index = await loadIndexSettings(env);
        removeIndexItems(index, [...removing].map(goalId => `goal:${goalId}`));
        await Promise.all([saveSetting(env, "goalBox", state), saveSetting(env, "indexSettings", index)]);
        return json({ ok: true });
      }

      // ───────── 에너지 나침반: 생각·목표 원본의 파생 뷰 ─────────
      if (path === "/api/index/state" && request.method === "GET") {
        return json({ ok: true, data: await buildIndexState(env) });
      }

      if (path === "/api/index/scope" && request.method === "POST") {
        const body = await request.json();
        const index = await loadIndexSettings(env);
        index.scope = body.scope === "month" ? "month" : "week";
        await saveSetting(env, "indexSettings", index);
        return json({ ok: true, data: index.scope });
      }

      if (path === "/api/index/add" && request.method === "POST") {
        const body = await request.json();
        const goals = await loadGoalState(env);
        const title = cleanText(body.title, 240);
        if (!title) return json({ ok: false, error: "title is required" }, 400);
        const goal = { id: crypto.randomUUID(), scope: "month", t: title, done: false, parent: null, createdAt: Date.now(), completedAt: null };
        goals.goals.push(goal);
        const index = await loadIndexSettings(env);
        const id = `goal:${goal.id}`;
        index.items[id] = { scope: body.scope === "month" ? "month" : "week", q: null, st: "todo", p: body.parent || null };
        await Promise.all([saveSetting(env, "goalBox", goals), saveSetting(env, "indexSettings", index)]);
        return json({ ok: true, id, data: (await buildIndexState(env)).items.find(item => item.id === id) });
      }

      if (path === "/api/index/update" && request.method === "POST") {
        const body = await request.json();
        const source = parseIndexId(body.id);
        if (!source) return json({ ok: false, error: "invalid id" }, 400);
        const patch = body.patch && typeof body.patch === "object" ? body.patch : {};
        const thoughts = await loadThoughtState(env);
        const goals = await loadGoalState(env);
        const index = await loadIndexSettings(env);
        const itemMeta = index.items[body.id] || {};
        if (source.type === "thought") {
          const thought = thoughts.items.find(item => item.id === source.id);
          if (!thought) return json({ ok: false, error: "not found" }, 404);
          if (patch.t !== undefined) {
            const clean = cleanText(patch.t, 240);
            if (!clean) return json({ ok: false, error: "title is required" }, 400);
            thought.one = clean;
          }
        } else {
          const goal = goals.goals.find(item => item.id === source.id);
          if (!goal) return json({ ok: false, error: "not found" }, 404);
          if (patch.t !== undefined) {
            const clean = cleanText(patch.t, 240);
            if (!clean) return json({ ok: false, error: "title is required" }, 400);
            goal.t = clean;
          }
          if (patch.st !== undefined) setGoalDone(goal, patch.st === "done");
        }
        if (patch.scope !== undefined) itemMeta.scope = patch.scope === "month" ? "month" : "week";
        if (patch.q !== undefined) itemMeta.q = ["S", "D", "M", "O"].includes(patch.q) ? patch.q : null;
        if (patch.st !== undefined) itemMeta.st = ["todo", "doing", "done"].includes(patch.st) ? patch.st : "todo";
        if (patch.p !== undefined) itemMeta.p = patch.p || null;
        index.items[body.id] = itemMeta;
        await Promise.all([
          saveSetting(env, "thoughtBox", thoughts),
          saveSetting(env, "goalBox", goals),
          saveSetting(env, "indexSettings", index),
        ]);
        return json({ ok: true });
      }

      if (path === "/api/index/delete" && request.method === "POST") {
        const { id } = await request.json();
        const source = parseIndexId(id);
        if (!source) return json({ ok: false, error: "invalid id" }, 400);
        const thoughts = await loadThoughtState(env);
        const goals = await loadGoalState(env);
        const index = await loadIndexSettings(env);
        if (source.type === "thought") thoughts.items = thoughts.items.filter(item => item.id !== source.id);
        else {
          goals.goals.forEach(goal => { if (goal.parent === source.id) goal.parent = null; });
          goals.goals = goals.goals.filter(goal => goal.id !== source.id);
        }
        delete index.items[id];
        Object.values(index.items).forEach(meta => { if (meta.p === id) meta.p = null; });
        await Promise.all([
          saveSetting(env, "thoughtBox", thoughts),
          saveSetting(env, "goalBox", goals),
          saveSetting(env, "indexSettings", index),
        ]);
        return json({ ok: true });
      }

      // ───────── 업무 관리 예약 ─────────
      if (path.startsWith("/api/schedules/")) {
        if (!env.__instanceId) env = instanceEnv(env, "legacy");

        if (path === "/api/schedules/list" && request.method === "GET") {
          const now = Date.now();
          await settleExpiredScheduleSkips(env, now);
          const { results } = await env.DB.prepare(
            `SELECT s.*,
              (SELECT r.status FROM schedule_runs r
               WHERE r.instance_id = s.instance_id AND r.schedule_id = s.id
               ORDER BY r.updated_at DESC LIMIT 1) AS run_status,
              (SELECT r.error FROM schedule_runs r
               WHERE r.instance_id = s.instance_id AND r.schedule_id = s.id
               ORDER BY r.updated_at DESC LIMIT 1) AS run_error
             FROM schedule_items s
             WHERE s.instance_id = ? AND s.status = 'active'`
          ).bind(env.__instanceId).all();
          const schedules = (results || []).map(row => scheduleListItem(row, now));
          schedules.sort((a, b) => (a.nextOccurrence?.createAt || "9999").localeCompare(b.nextOccurrence?.createAt || "9999") || a.createdAt.localeCompare(b.createdAt));
          return json({ ok: true, data: schedules, serverNow: new Date(now).toISOString() });
        }

        if (path === "/api/schedules/create" && request.method === "POST") {
          const now = new Date();
          const body = await request.json();
          const checked = normalizeScheduleInput({ ...body, createdAt: now.toISOString(), updatedAt: now.toISOString(), status: "active" });
          if (checked.errors.length) return json({ ok: false, error: checked.errors[0] }, 400);
          const schedule = checked.value;
          if (schedule.kind === "once" && seoulDateTimeToMs(schedule.date, schedule.scheduleTime) <= now.getTime()) {
            return json({ ok: false, error: "일회 예약은 현재보다 뒤의 시간을 선택해주세요." }, 400);
          }
          const id = crypto.randomUUID();
          await env.DB.prepare(
            `INSERT INTO schedule_items
              (id, instance_id, kind, name, date_key, weekday, schedule_time, project, lead_minutes,
               title_template, status, skipped_occurrence_key, last_occurrence_key, last_created_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?, ?)`
          ).bind(id, env.__instanceId, schedule.kind, schedule.name, schedule.date, schedule.weekday,
            schedule.scheduleTime, schedule.project, schedule.leadMinutes, JSON.stringify(schedule.titleTemplate),
            schedule.createdAt, schedule.updatedAt).run();
          const row = await loadScheduleRow(env, id);
          return json({ ok: true, data: scheduleListItem(row, now.getTime()) }, 201);
        }

        if (path === "/api/schedules/update" && request.method === "POST") {
          const body = await request.json();
          const current = await loadScheduleRow(env, body?.id);
          if (!current) return json({ ok: false, error: "예약을 찾을 수 없습니다." }, 404);
          const currentSchedule = scheduleRowToModel(current);
          const now = new Date().toISOString();
          const checked = normalizeScheduleInput({
            ...currentSchedule,
            ...body,
            id: current.id,
            createdAt: current.created_at,
            updatedAt: now,
            status: "active",
          });
          if (checked.errors.length) return json({ ok: false, error: checked.errors[0] }, 400);
          const schedule = checked.value;
          if (schedule.kind === "once" && current.last_occurrence_key !== `once:${schedule.date}`
              && seoulDateTimeToMs(schedule.date, schedule.scheduleTime) <= Date.now()) {
            return json({ ok: false, error: "일회 예약은 현재보다 뒤의 시간을 선택해주세요." }, 400);
          }
          await env.DB.prepare(
            `UPDATE schedule_items SET kind = ?, name = ?, date_key = ?, weekday = ?, schedule_time = ?,
               project = ?, lead_minutes = ?, title_template = ?, skipped_occurrence_key = NULL, updated_at = ?
             WHERE id = ? AND instance_id = ?`
          ).bind(schedule.kind, schedule.name, schedule.date, schedule.weekday, schedule.scheduleTime,
            schedule.project, schedule.leadMinutes, JSON.stringify(schedule.titleTemplate), now,
            current.id, env.__instanceId).run();
          const row = await loadScheduleRow(env, current.id);
          return json({ ok: true, data: scheduleListItem(row, Date.now()) });
        }

        if (path === "/api/schedules/skip" && request.method === "POST") {
          const body = await request.json();
          const row = await loadScheduleRow(env, body?.id);
          if (!row) return json({ ok: false, error: "예약을 찾을 수 없습니다." }, 404);
          const schedule = scheduleRowToModel(row);
          const undo = body?.skip === false;
          let occurrenceKey = null;
          if (!undo) {
            const occurrence = currentSkippableOccurrence({ ...schedule, skippedOccurrenceKey: null }, Date.now());
            if (!occurrence) return json({ ok: false, error: "건너뛸 다음 회차가 없습니다." }, 400);
            occurrenceKey = occurrence.key;
          }
          await env.DB.prepare(
            `UPDATE schedule_items SET skipped_occurrence_key = ?, updated_at = ? WHERE id = ? AND instance_id = ?`
          ).bind(occurrenceKey, new Date().toISOString(), row.id, env.__instanceId).run();
          const updated = await loadScheduleRow(env, row.id);
          return json({ ok: true, data: scheduleListItem(updated, Date.now()) });
        }

        if (path === "/api/schedules/delete" && request.method === "POST") {
          const body = await request.json();
          const id = cleanText(body?.id, 120);
          if (!id) return json({ ok: false, error: "예약을 선택해주세요." }, 400);
          const result = await env.DB.prepare(
            `DELETE FROM schedule_items WHERE id = ? AND instance_id = ?`
          ).bind(id, env.__instanceId).run();
          if (!Number(result?.meta?.changes)) return json({ ok: false, error: "예약을 찾을 수 없습니다." }, 404);
          return json({ ok: true });
        }

        return json({ ok: false, error: "schedule endpoint not found" }, 404);
      }

      // ───────── 업무일지 ─────────
      if (path === "/api/worklog/revision" && request.method === "GET") {
        try {
          return json({ ok: true, data: { revision: await loadWorklogRevision(env), day: worklogDay() } });
        } catch (error) {
          const fallback = await worklogReadFallback(json, path, request.method, env, worklogInstanceId(env), error);
          if (fallback) return fallback;
          throw error;
        } finally {
          logWorklogRead(request, path, false);
        }
      }

      if (path === "/api/worklog/state" && request.method === "GET") {
        const effects = {};
        try {
          const state = await loadWorklogState(env, effects);
          // 전체를 읽은 때만 백업을 확인한다(이월 저장, 또는 백업이 아예 없을 때 첫 저장).
          if (effects.full) {
            await backupWorklogState(env, context, state, effects.changed ? "rollover" : "bootstrap", !effects.changed);
          }
          return json({ ok: true, data: state });
        } catch (error) {
          const fallback = await worklogReadFallback(json, path, request.method, env, worklogInstanceId(env), error);
          if (fallback) return fallback;
          throw error;
        } finally {
          logWorklogRead(request, path, effects.full === true);
        }
      }

      if (path === "/api/worklog/patch" && request.method === "POST") {
        const patch = await request.json();
        const effects = {};
        const state = await patchWorklogState(env, patch, effects);
        if (effects.changed) await backupWorklogState(env, context, state, "changed-patch");
        return json({ ok: true, data: state });
      }

      if (path === "/api/worklog/state" && request.method === "POST") {
        const effects = {};
        const state = await mergeLegacyWorklogState(env, normalizeWorklogState(await request.json()), effects);
        if (effects.changed) await backupWorklogState(env, context, state, "changed-merge");
        return json({ ok: true, data: state });
      }

      if (path === "/api/worklog/view" && request.method === "POST") {
        const body = await request.json();
        const effects = {};
        const meta = worklogMeta(await loadWorklogState(env, effects));
        meta.workView = body?.view === "memo" ? "memo" : "time";
        const state = await patchWorklogState(env, { meta }, effects);
        if (effects.changed) await backupWorklogState(env, context, state, "changed-view");
        return json({ ok: true, data: state });
      }

      if (path === "/api/worklog/column-split" && request.method === "POST") {
        const body = await request.json();
        const mode = body?.mode === "life" ? "life" : "work";
        const effects = {};
        const meta = worklogMeta(await loadWorklogState(env, effects));
        const value = Number(body?.value);
        const minimum = mode === "life" ? 0.25 : 0.2;
        const maximum = mode === "life" ? 0.75 : 0.82;
        if (Number.isFinite(value)) {
          meta.columnSplit = { ...meta.columnSplit, [mode]: Math.min(maximum, Math.max(minimum, value)) };
        }
        const state = await patchWorklogState(env, { meta }, effects);
        if (effects.changed) await backupWorklogState(env, context, state, "changed-column-split");
        return json({ ok: true, data: state });
      }

      // ───────── 중요 업무 ─────────
      if (path === "/api/important-calendar/state" && request.method === "GET") {
        return json({ ok: true, data: await loadImportantCalendarState(env) });
      }

      if (path === "/api/important-calendar/state" && request.method === "POST") {
        const state = normalizeImportantCalendarState(await request.json());
        await saveSetting(env, "importantCalendar", state);
        return json({ ok: true, data: state });
      }

      // ───────── 이번 주 목표 ─────────
      if (path === "/api/weekly-goals/state" && request.method === "GET") {
        return json({ ok: true, data: await loadWeeklyGoalsState(env) });
      }

      if (path === "/api/weekly-goals/state" && request.method === "POST") {
        const state = normalizeWeeklyGoalsState(await request.json());
        await saveSetting(env, "weeklyGoals", state);
        return json({ ok: true, data: state });
      }

      // ───────── 메모장 ─────────
      if (path === "/api/notes/state" && request.method === "GET") {
        return json({ ok: true, data: await loadNotesState(env) });
      }

      if (path === "/api/notes/state" && request.method === "POST") {
        const incoming = await request.json();
        // 완료일을 보내지 않은 완료 항목은 저장된 완료일을 이어 쓴다
        const state = await changeNotesState(env, current => normalizeNotesState({
          items: (Array.isArray(incoming?.items) ? incoming.items : []).map(item => {
            const previous = current.items.find(note => note.id === item?.id);
            return item?.done && previous?.done && !Object.hasOwn(item, "doneAt") ? { ...item, doneAt: previous.doneAt } : item;
          }),
        }));
        return json({ ok: true, data: state });
      }

      if (path === "/api/notes/patch" && request.method === "POST") {
        const patch = await request.json();
        const state = await changeNotesState(env, current => applyNotesPatch(current, patch));
        return json({ ok: true, data: state });
      }

      // 기본 화면
      return new Response(
        `<html><body style="font-family:sans-serif;padding:40px;text-align:center">
          <h2>notion-widget API 서버 작동 중 ✅</h2>
        </body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    } catch (e) {
      return json({ ok: false, error: String(e) }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    const now = Number(controller?.scheduledTime) || Date.now();
    ctx.waitUntil(runDueSchedules(env, now));
  },
};

function scheduleRowToModel(row) {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    date: row.date_key,
    weekday: row.weekday,
    scheduleTime: row.schedule_time,
    project: row.project,
    leadMinutes: row.lead_minutes,
    titleTemplate: safeParse(row.title_template, []),
    status: row.status,
    skippedOccurrenceKey: row.skipped_occurrence_key,
    lastOccurrenceKey: row.last_occurrence_key,
    lastCreatedAt: row.last_created_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function scheduleListItem(row, now) {
  const schedule = scheduleRowToModel(row);
  const skipped = currentSkippableOccurrence(schedule, now);
  const next = upcomingOccurrences(schedule, now, 1)[0] || null;
  return {
    ...schedule,
    skippedOccurrence: skipped && skipped.key === schedule.skippedOccurrenceKey ? skipped : null,
    nextOccurrence: next,
    runStatus: row.run_status || null,
    runError: row.run_error || null,
  };
}

async function loadScheduleRow(env, id) {
  const scheduleId = cleanText(id, 120);
  if (!scheduleId || !env.__instanceId) return null;
  return env.DB.prepare(
    `SELECT * FROM schedule_items WHERE id = ? AND instance_id = ?`
  ).bind(scheduleId, env.__instanceId).first();
}

async function settleExpiredScheduleSkips(env, now) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM schedule_items
     WHERE instance_id = ? AND status = 'active' AND skipped_occurrence_key IS NOT NULL`
  ).bind(env.__instanceId).all();
  const statements = [];
  for (const row of results || []) {
    const schedule = scheduleRowToModel(row);
    const action = expiredSkipAction(schedule, now);
    if (!action) continue;
    if (action === "complete") {
      statements.push(env.DB.prepare(
        `UPDATE schedule_items SET status = 'completed', updated_at = ? WHERE id = ? AND instance_id = ?`
      ).bind(new Date(now).toISOString(), schedule.id, env.__instanceId));
    } else {
      statements.push(env.DB.prepare(
        `UPDATE schedule_items
         SET last_occurrence_key = skipped_occurrence_key, skipped_occurrence_key = NULL, updated_at = ?
         WHERE id = ? AND instance_id = ?`
      ).bind(new Date(now).toISOString(), schedule.id, env.__instanceId));
    }
  }
  if (statements.length) await env.DB.batch(statements);
}

async function runDueSchedules(env, now) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM schedule_items WHERE status = 'active' ORDER BY created_at ASC`
  ).all();
  const byInstance = new Map();
  for (const row of results || []) {
    if (!byInstance.has(row.instance_id)) byInstance.set(row.instance_id, []);
    byInstance.get(row.instance_id).push(row);
  }
  for (const [instanceId, rows] of byInstance) {
    const scoped = instanceEnv(env, instanceId);
    await settleExpiredScheduleSkips(scoped, now);
    for (const row of rows) {
      const occurrence = dueOccurrence(scheduleRowToModel(row), now);
      if (!occurrence) continue;
      await processScheduleOccurrence(env, row, occurrence, now);
    }
  }
}

async function processScheduleOccurrence(env, row, occurrence, now) {
  const runId = crypto.randomUUID();
  const nowIso = new Date(now).toISOString();
  const leaseUntil = new Date(now + 5 * 60_000).toISOString();
  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO schedule_runs
      (id, instance_id, schedule_id, occurrence_key, scheduled_at, status, attempt_count,
       lease_until, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'claimed', 1, ?, ?, ?)`
  ).bind(runId, row.instance_id, row.id, occurrence.key, occurrence.scheduledAt,
    leaseUntil, nowIso, nowIso).run();

  let claimed = Number(inserted?.meta?.changes) > 0;
  let run = claimed
    ? { id: runId, status: "claimed", lease_until: leaseUntil }
    : await env.DB.prepare(
      `SELECT * FROM schedule_runs WHERE instance_id = ? AND schedule_id = ? AND occurrence_key = ?`
    ).bind(row.instance_id, row.id, occurrence.key).first();
  if (!run || run.status === "succeeded") return;

  if (!claimed) {
    const lease = Date.parse(run.lease_until || "");
    if (run.status === "claimed" && Number.isFinite(lease) && lease > now) return;
    const acquired = await env.DB.prepare(
      `UPDATE schedule_runs
       SET status = 'claimed', attempt_count = attempt_count + 1, lease_until = ?, updated_at = ?
       WHERE id = ? AND status != 'succeeded' AND (lease_until IS NULL OR lease_until <= ? OR status IN ('failed', 'uncertain'))`
    ).bind(leaseUntil, nowIso, run.id, nowIso).run();
    claimed = Number(acquired?.meta?.changes) > 0;
    if (!claimed) return;
  }

  const schedule = scheduleRowToModel(row);
  const marker = `${row.instance_id}:${row.id}:${occurrence.key}`;
  let pageId = null;
  try {
    const config = notionScheduleConfig(env);
    pageId = await findNotionPageByMarker(config, marker);
    if (!pageId) pageId = await createNotionSchedulePage(config, schedule, occurrence, marker);
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE schedule_runs
         SET status = 'succeeded', notion_page_id = ?, error = NULL, lease_until = NULL, updated_at = ?
         WHERE id = ?`
      ).bind(pageId, new Date().toISOString(), run.id),
      env.DB.prepare(
        `UPDATE schedule_items
         SET last_occurrence_key = ?, last_created_at = ?, skipped_occurrence_key = NULL,
             status = CASE WHEN kind = 'once' THEN 'completed' ELSE status END, updated_at = ?
         WHERE id = ? AND instance_id = ?`
      ).bind(occurrence.key, new Date().toISOString(), new Date().toISOString(), row.id, row.instance_id),
    ]);
  } catch (error) {
    const uncertain = error?.uncertain === true;
    await env.DB.prepare(
      `UPDATE schedule_runs SET status = ?, error = ?, lease_until = NULL, updated_at = ? WHERE id = ?`
    ).bind(uncertain ? "uncertain" : "failed", safeScheduleError(error), new Date().toISOString(), run.id).run();
  }
}

export function notionScheduleConfig(env) {
  const values = {
    token: String(env.NOTION_TOKEN || env.NOTION_CLIENT_SECRET || "").trim(),
    dataSourceId: String(env.NOTION_DATABASE_ID || "").trim(),
    titleProperty: String(env.NOTION_TITLE_PROPERTY || "").trim(),
    dateProperty: String(env.NOTION_DATE_PROPERTY || "").trim(),
    projectProperty: String(env.NOTION_PROJECT_PROPERTY || "").trim(),
    occurrenceProperty: String(env.NOTION_OCCURRENCE_PROPERTY || "").trim(),
    projectType: String(env.NOTION_PROJECT_PROPERTY_TYPE || "select").trim(),
  };
  const missing = Object.entries(values)
    .filter(([key, value]) => key !== "projectType" && !value)
    .map(([key]) => key);
  if (missing.length) throw new Error(`Notion 연결 설정이 필요합니다: ${missing.join(", ")}`);
  if (!['select', 'rich_text'].includes(values.projectType)) {
    throw new Error("NOTION_PROJECT_PROPERTY_TYPE은 select 또는 rich_text여야 합니다.");
  }
  return values;
}

function notionHeaders(config) {
  return {
    Authorization: `Bearer ${config.token}`,
    "Content-Type": "application/json",
    "Notion-Version": NOTION_API_VERSION,
  };
}

async function notionRequest(url, init) {
  let response;
  try {
    response = await fetch(url, init);
  } catch (_) {
    const error = new Error("Notion 네트워크 응답을 확인하지 못했습니다.");
    error.uncertain = true;
    throw error;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(`Notion API ${response.status}: ${cleanText(payload?.message, 280) || "요청 실패"}`);
    error.uncertain = response.status >= 500;
    throw error;
  }
  return payload;
}

async function findNotionPageByMarker(config, marker) {
  const payload = await notionRequest(
    `https://api.notion.com/v1/data_sources/${encodeURIComponent(config.dataSourceId)}/query`,
    {
      method: "POST",
      headers: notionHeaders(config),
      body: JSON.stringify({
        page_size: 1,
        filter: {
          property: config.occurrenceProperty,
          rich_text: { equals: marker },
        },
      }),
    }
  );
  return payload?.results?.[0]?.id || null;
}

async function createNotionSchedulePage(config, schedule, occurrence, marker) {
  const projectValue = config.projectType === "select"
    ? { type: "select", select: { name: schedule.project } }
    : { type: "rich_text", rich_text: [{ type: "text", text: { content: schedule.project } }] };
  const payload = await notionRequest("https://api.notion.com/v1/pages", {
    method: "POST",
    headers: notionHeaders(config),
    body: JSON.stringify({
      parent: { type: "data_source_id", data_source_id: config.dataSourceId },
      properties: {
        [config.titleProperty]: {
          type: "title",
          title: [{ type: "text", text: { content: occurrence.title || schedule.name } }],
        },
        [config.dateProperty]: {
          type: "date",
          date: { start: occurrence.scheduledAtSeoul },
        },
        [config.projectProperty]: projectValue,
        [config.occurrenceProperty]: {
          type: "rich_text",
          rich_text: [{ type: "text", text: { content: marker } }],
        },
      },
    }),
  });
  if (!payload?.id) throw new Error("Notion 페이지 ID가 응답에 없습니다.");
  return payload.id;
}

function safeScheduleError(error) {
  return cleanText(error?.message || error || "예약 실행 실패", 360, false);
}

async function startNotionInstall(request, env) {
  requireNotionInstallEnv(env, ["KV", "NOTION_CLIENT_ID", "NOTION_REDIRECT_URI"]);
  const state = randomUrlSafeId(32);
  const requestUrl = new URL(request.url);
  console.log("kv-write oauth-state: login-start");
  await env.KV.put(`oauth-state:${state}`, JSON.stringify({
    createdAt: Date.now(),
    returnTo: requestUrl.searchParams.get("return_to") || "",
  }), { expirationTtl: OAUTH_STATE_TTL_SECONDS });

  const authUrl = new URL(env.NOTION_AUTH_URL || "https://api.notion.com/v1/oauth/authorize");
  authUrl.searchParams.set("owner", "user");
  authUrl.searchParams.set("client_id", env.NOTION_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", env.NOTION_REDIRECT_URI);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("state", state);
  return Response.redirect(authUrl.toString(), 302);
}

async function finishNotionInstall(request, env) {
  requireNotionInstallEnv(env, ["KV", "DB", "NOTION_CLIENT_ID", "NOTION_CLIENT_SECRET", "NOTION_REDIRECT_URI"]);
  const url = new URL(request.url);
  if (url.searchParams.get("error")) {
    return notionInstallPage("설치가 취소됐어요", "<p>Notion 권한 허용이 완료되지 않았습니다.</p>");
  }

  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  if (!code || !state) {
    return notionInstallPage("설치 실패", "<p>OAuth 인증 정보가 없습니다. 연결을 다시 시작해주세요.</p>", 400);
  }

  const stateKey = `oauth-state:${state}`;
  const stateRaw = await env.KV.get(stateKey);
  if (!stateRaw) {
    return notionInstallPage("설치 실패", "<p>연결 요청이 만료됐습니다. 위젯에서 다시 시작해주세요.</p>", 400);
  }
  console.log("kv-write oauth-state: login-consumed-delete");
  await env.KV.delete(stateKey);

  const token = await exchangeNotionInstallCode(env, code);
  const instanceId = `w_${randomUrlSafeId(40)}`;
  const patchResult = token.duplicated_template_id
    ? await patchNotionTemplateEmbeds(env, token.access_token, token.duplicated_template_id, instanceId)
    : { scanned: 0, updated: 0, errors: 0, skipped: true, reason: "duplicated_template_id 없음" };

  await saveRawSetting(env, instanceMetaKey(instanceId), {
    id: instanceId,
    createdAt: new Date().toISOString(),
    workspaceId: cleanText(token.workspace_id, 160),
    workspaceName: cleanText(token.workspace_name, 240),
    duplicatedTemplateId: cleanText(token.duplicated_template_id, 160),
    botId: cleanText(token.bot_id, 160),
    patchResult,
  });

  return Response.redirect(new URL(`/install/success?w=${encodeURIComponent(instanceId)}`, url.origin).toString(), 302);
}

async function notionInstallSuccess(request, env) {
  const url = new URL(request.url);
  const instanceId = url.searchParams.get("w") || "";
  if (!isValidInstanceId(instanceId)) {
    return notionInstallPage("설치 확인 실패", "<p>위젯 인스턴스 주소가 올바르지 않습니다.</p>", 400);
  }
  const meta = await loadRawSetting(env, instanceMetaKey(instanceId), null);
  if (!meta) {
    return notionInstallPage("설치 확인 실패", "<p>생성된 위젯 인스턴스를 찾을 수 없습니다.</p>", 404);
  }

  const patch = meta.patchResult || {};
  const connected = Number(patch.updated) > 0;
  const detail = connected
    ? `<p>템플릿 안의 위젯 ${Number(patch.updated)}개가 개인 서버 저장소에 자동 연결됐습니다. 이 창은 닫아도 됩니다.</p>`
    : "<p>개인 서버 저장소는 생성됐지만 자동으로 바뀐 임베드가 없습니다. Notion 연결 설정에서 템플릿 복제를 활성화했는지 확인해주세요.</p>";
  const warning = Number(patch.errors) > 0
    ? `<p>확인하지 못한 블록이 ${Number(patch.errors)}개 있습니다. 복제된 페이지에서 위젯 표시를 확인해주세요.</p>`
    : "";
  return notionInstallPage(connected ? "위젯 연결 완료" : "위젯 저장소 생성 완료", detail + warning);
}

async function exchangeNotionInstallCode(env, code) {
  const auth = btoa(`${env.NOTION_CLIENT_ID}:${env.NOTION_CLIENT_SECRET}`);
  const response = await fetch("https://api.notion.com/v1/oauth/token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Basic ${auth}`,
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code,
      redirect_uri: env.NOTION_REDIRECT_URI,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload?.access_token) {
    throw new Error(`Notion token exchange failed: ${response.status} ${cleanText(payload?.error || payload?.message, 280)}`);
  }
  return payload;
}

async function notionInstallFetch(accessToken, path, init = {}, retry = 0) {
  const response = await fetch(`https://api.notion.com/v1${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Notion-Version": NOTION_API_VERSION,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  if (response.status === 429 && retry < 3) {
    const retryAfter = Math.max(1, Math.min(5, Number(response.headers.get("Retry-After")) || 1));
    await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
    return notionInstallFetch(accessToken, path, init, retry + 1);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Notion API ${response.status}: ${cleanText(payload?.message, 280) || "요청 실패"}`);
  }
  return payload;
}

async function loadNotionBlockChildren(accessToken, blockId) {
  const results = [];
  let cursor = "";
  do {
    const query = new URLSearchParams({ page_size: "100" });
    if (cursor) query.set("start_cursor", cursor);
    const payload = await notionInstallFetch(accessToken, `/blocks/${encodeURIComponent(blockId)}/children?${query}`);
    results.push(...(Array.isArray(payload?.results) ? payload.results : []));
    cursor = payload?.has_more && payload?.next_cursor ? payload.next_cursor : "";
  } while (cursor);
  return results;
}

async function patchNotionTemplateEmbeds(env, accessToken, pageId, instanceId) {
  const result = { scanned: 0, updated: 0, errors: 0, skipped: false };
  const queue = [{ id: pageId, depth: 0 }];
  const appBase = env.APP_BASE_URL || PUBLIC_WIDGET_BASE_URL;
  const maxDepth = 10;
  const maxBlocks = 2500;

  while (queue.length && result.scanned < maxBlocks) {
    const current = queue.shift();
    let blocks = [];
    try {
      blocks = await loadNotionBlockChildren(accessToken, current.id);
    } catch (_) {
      result.errors++;
      continue;
    }
    for (const block of blocks) {
      if (result.scanned >= maxBlocks) break;
      result.scanned++;
      if (block?.type === "embed" && block.embed?.url) {
        const nextUrl = publicWidgetInstanceUrl(block.embed.url, instanceId, appBase);
        if (nextUrl !== block.embed.url) {
          try {
            await notionInstallFetch(accessToken, `/blocks/${encodeURIComponent(block.id)}`, {
              method: "PATCH",
              body: JSON.stringify({ embed: { url: nextUrl } }),
            });
            result.updated++;
          } catch (_) {
            result.errors++;
          }
        }
      }
      if (block?.has_children && current.depth < maxDepth) {
        queue.push({ id: block.id, depth: current.depth + 1 });
      }
    }
  }
  return result;
}

export function publicWidgetInstanceUrl(rawUrl, instanceId, appBase = PUBLIC_WIDGET_BASE_URL) {
  if (!isValidInstanceId(instanceId)) return rawUrl;
  let source;
  let base;
  try {
    source = new URL(String(rawUrl || ""));
    base = new URL(String(appBase || PUBLIC_WIDGET_BASE_URL));
  } catch (_) {
    return rawUrl;
  }
  const basePath = `${base.pathname.replace(/\/+$/, "")}/`;
  if (source.origin !== base.origin || !source.pathname.startsWith(basePath)) return rawUrl;
  const relativePath = decodeURIComponent(source.pathname.slice(basePath.length)) || "index.html";
  if (!PUBLIC_WIDGET_PATH_RE.test(relativePath)) return rawUrl;

  const queryValue = source.searchParams.get("w");
  const hashParams = new URLSearchParams((source.hash || "").replace(/^#/, ""));
  const hashValue = hashParams.get("w");
  if (hashValue && (OAUTH_INSTANCE_PLACEHOLDERS.has(hashValue) || isValidInstanceId(hashValue))) {
    hashParams.set("w", instanceId);
    source.hash = hashParams.toString();
  } else {
    if (queryValue && !OAUTH_INSTANCE_PLACEHOLDERS.has(queryValue) && !isValidInstanceId(queryValue)) return rawUrl;
    source.searchParams.set("w", instanceId);
  }
  return source.toString();
}

function randomUrlSafeId(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let value = "";
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function requireNotionInstallEnv(env, names) {
  for (const name of names) {
    if (!env?.[name]) throw new Error(`missing env binding: ${name}`);
  }
}

function notionInstallPage(title, body, status = 200) {
  const safeTitle = escapeInstallHtml(title);
  return new Response(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title><style>*{box-sizing:border-box}html,body{margin:0;min-height:100%;background:#FAFCFD;color:#12303C;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}body{display:grid;place-items:center;padding:24px}main{width:min(100%,520px);padding:22px;border:1px solid #E1EAEE;border-radius:18px;background:#fff;box-shadow:0 1px 2px rgba(18,48,60,.04),0 6px 18px rgba(18,48,60,.06)}h1{margin:0 0 10px;font-size:18px}p{margin:8px 0;color:#6B8794;font-size:13px;line-height:1.65}</style></head><body><main><h1>${safeTitle}</h1>${body}</main></body></html>`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function escapeInstallHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const INSTANCE_RE = /^w_[A-Za-z0-9_-]{24,176}$/;

function isValidInstanceId(value) {
  return INSTANCE_RE.test(String(value || ""));
}

function instanceMetaKey(instanceId) {
  return `instance-meta:${instanceId}`;
}

function instanceEnv(env, instanceId) {
  const scoped = Object.create(env);
  Object.defineProperty(scoped, "__instanceId", { value: instanceId, enumerable: false });
  return scoped;
}

function diaryStorageDate(env, date) {
  return env.__instanceId ? `instance:${env.__instanceId}:${date}` : date;
}

function diaryPublicDate(env, date) {
  return env.__instanceId ? String(date || "").slice(`instance:${env.__instanceId}:`.length) : date;
}

function validDiaryRangeKey(value) {
  return value === "0000-01-01" || value === "9999-12-31" || validDateKey(value);
}

function parseDiary(row, env) {
  const numericMood = row.mood === null || row.mood === "" ? null : Number(row.mood);
  return {
    date: diaryPublicDate(env, row.date),
    mode: row.mode,
    mood: Number.isFinite(numericMood) ? numericMood : row.mood,
    achievements: safeParse(row.achievements, []),
    images: safeParse(row.images, []),
    quest: safeParse(row.quest, null),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
function safeParse(s, fallback) {
  try { return JSON.parse(s); } catch { return fallback; }
}
function normalizeMoodWords(value) {
  return [...new Set((Array.isArray(value) ? value : [])
    .map(word => String(word).trim().slice(0, 20))
    .filter(Boolean))].slice(0, 16);
}

export function normalizeStatsSettings(value) {
  const source = value && typeof value === "object" ? value : {};
  const urls = Array.isArray(source.urls)
    ? source.urls.slice(0, 3).map(url => String(url ?? "").trim().slice(0, 2048))
    : [];
  while (urls.length < 3) urls.push("");
  return {
    start: validDateKey(source.start) ? source.start : seoulDateKey(),
    urls,
  };
}

export function normalizeReadingNotesState(value) {
  const source = value && typeof value === "object" && value.byDate && typeof value.byDate === "object"
    ? value.byDate
    : {};
  const byDate = {};
  Object.entries(source).forEach(([date, rawCount]) => {
    if (!validDateKey(date)) return;
    const count = Math.max(0, Math.min(1000000, Math.floor(Number(rawCount) || 0)));
    if (count > 0) byDate[date] = count;
  });
  return { byDate };
}

async function loadSetting(env, key, fallback) {
  return loadRawSetting(env, settingStorageKey(env, key), fallback);
}

async function loadRawSetting(env, key, fallback) {
  const row = await env.DB.prepare(`SELECT value FROM widget_settings WHERE key = ?`).bind(key).first();
  return safeParse(row?.value, fallback);
}

async function saveSetting(env, key, value) {
  return saveRawSetting(env, settingStorageKey(env, key), value);
}

function settingStorageKey(env, key) {
  return env.__instanceId ? `instance:${env.__instanceId}:${key}` : key;
}

async function saveRawSetting(env, key, value) {
  await saveRawSettingStatement(env, key, value).run();
}

function saveRawSettingStatement(env, key, value) {
  return env.DB.prepare(
    `INSERT INTO widget_settings (key, value, updatedAt) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt`
  ).bind(key, JSON.stringify(value), new Date().toISOString());
}

function cleanText(value, max, trim = true) {
  const text = String(value ?? "");
  return (trim ? text.trim() : text).slice(0, max);
}

function defaultThoughtState() {
  return { items: [], cats: ["아이디어", "방향성"], catOpened: {} };
}

function cleanCategory(value, cats) {
  const category = cleanText(value, 30);
  return cats.includes(category) ? category : cats[0];
}

function normalizeThoughtState(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const cats = [];
  (Array.isArray(source.cats) ? source.cats : ["아이디어", "방향성"]).forEach(value => {
    const category = cleanText(value, 30);
    if (category && !cats.includes(category) && cats.length < 10) cats.push(category);
  });
  if (!cats.length) cats.push("아이디어", "방향성");
  const items = (Array.isArray(source.items) ? source.items : []).map(value => {
    const one = cleanText(value?.one ?? value?.content, 240);
    if (!one) return null;
    const created = Number(value?.created) || Date.parse(value?.createdAt) || Date.now();
    const opened = Number(value?.opened) || Date.parse(value?.updatedAt) || created;
    return {
      id: String(value?.id || crypto.randomUUID()),
      one,
      detail: cleanText(value?.detail, 4000, false),
      cat: cleanCategory(value?.cat ?? value?.category, cats),
      created,
      opened,
    };
  }).filter(Boolean);
  const catOpened = {};
  cats.forEach(category => {
    const value = Number(source.catOpened?.[category]);
    if (value > 0) catOpened[category] = value;
  });
  return { items, cats, catOpened };
}

async function loadThoughtState(env) {
  return normalizeThoughtState(await loadSetting(env, "thoughtBox", defaultThoughtState()));
}

function normalizeGoalScope(value) {
  return ["year", "h1", "h2", "month"].includes(value) ? value : "month";
}

function normalizeGoalState(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    goals: (Array.isArray(source.goals) ? source.goals : []).map(value => {
      const title = cleanText(value?.t ?? value?.title, 240);
      if (!title) return null;
      return {
        id: String(value?.id || crypto.randomUUID()),
        scope: normalizeGoalScope(value?.scope),
        t: title,
        done: Boolean(value?.done),
        parent: value?.parent ?? value?.parentId ?? null,
        createdAt: Number(value?.createdAt) || Date.now(),
        completedAt: value?.done && value?.completedAt ? String(value.completedAt) : null,
      };
    }).filter(Boolean),
  };
}

async function loadGoalState(env) {
  return normalizeGoalState(await loadSetting(env, "goalBox", { goals: [] }));
}

function setGoalDone(goal, done) {
  if (done && !goal.done) goal.completedAt = new Date().toISOString();
  if (!done) goal.completedAt = null;
  goal.done = done;
}

function normalizeIndexSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const items = {};
  Object.entries(source.items && typeof source.items === "object" ? source.items : {}).forEach(([id, value]) => {
    if (!parseIndexId(id)) return;
    items[id] = {
      scope: value?.scope === "month" ? "month" : "week",
      q: ["S", "D", "M", "O"].includes(value?.q) ? value.q : null,
      st: ["todo", "doing", "done"].includes(value?.st) ? value.st : "todo",
      p: value?.p ? String(value.p) : null,
    };
  });
  return { scope: source.scope === "month" ? "month" : "week", items };
}

async function loadIndexSettings(env) {
  return normalizeIndexSettings(await loadSetting(env, "indexSettings", { scope: "week", items: {} }));
}

function removeIndexItems(index, ids) {
  const removed = new Set((Array.isArray(ids) ? ids : []).map(id => String(id || "")).filter(Boolean));
  removed.forEach(id => delete index.items[id]);
  Object.values(index.items).forEach(meta => {
    if (meta.p && removed.has(meta.p)) meta.p = null;
  });
}

function parseIndexId(value) {
  const match = /^(thought|goal):(.+)$/.exec(String(value || ""));
  return match ? { type: match[1], id: match[2] } : null;
}

async function buildIndexState(env) {
  const [thoughts, goals, index] = await Promise.all([
    loadThoughtState(env),
    loadGoalState(env),
    loadIndexSettings(env),
  ]);
  const thoughtItems = thoughts.items.filter(item => item.cat === "방향성").map(item => {
    const id = `thought:${item.id}`;
    const meta = index.items[id] || {};
    return { id, source: "thought", sourceId: item.id, scope: meta.scope === "month" ? "month" : "week", q: meta.q || null, st: meta.st || "todo", t: item.one, p: meta.p || null };
  });
  const goalItems = goals.goals.map(goal => {
    const id = `goal:${goal.id}`;
    const meta = index.items[id] || {};
    const parent = goal.parent ? `goal:${goal.parent}` : null;
    return { id, source: "goal", sourceId: goal.id, scope: meta.scope || index.scope, q: meta.q || null, st: goal.done ? "done" : (meta.st === "doing" ? "doing" : "todo"), t: goal.t, p: meta.p || parent };
  });
  return { items: [...thoughtItems, ...goalItems], scope: index.scope };
}

function validDateKey(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) return false;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  return date.getFullYear() === Number(match[1])
    && date.getMonth() === Number(match[2]) - 1
    && date.getDate() === Number(match[3]);
}

function normalizeClockTime(value) {
  if (value === null || value === undefined || value === "") return null;
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(String(value).trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function normalizeWorklogLastUsed(raw) {
  const q = Number(raw?.q);
  return {
    proj: cleanText(raw?.proj, 80) || "미분류",
    q: Number.isInteger(q) && q >= 1 && q <= 4 ? q : null,
  };
}

function defaultWorklogState() {
  return {
    revision: 0,
    mode: "work",
    workView: "time",
    tasks: [],
    projects: [],
    lastRollWeek: "",
    bannerDismissedWeek: "",
    lastRollDay: "",
    bannerDismissedDay: "",
    lastRollCount: 0,
    lastUsed: {
      work: { proj: "미분류", q: null },
      life: { proj: "미분류", q: null },
    },
    columnSplit: { work: 0.73, life: 6 / 11 },
    manualOrder: {},
  };
}

// 하위 할 일: [{ id, t, done }] · 글자 120자(앞뒤 공백 제거, 빈 값 제외) · 업무당 8개 · 배열 순서 유지
const WORKLOG_SUB_LIMIT = 8;
const WORKLOG_SUB_TEXT_MAX = 120;
function normalizeWorklogSubs(raw) {
  const ids = new Set();
  const subs = [];
  for (const value of Array.isArray(raw) ? raw : []) {
    const id = cleanText(value?.id, 120);
    const t = cleanText(value?.t, WORKLOG_SUB_TEXT_MAX).trim();
    if (!id || !t || ids.has(id)) continue;
    ids.add(id);
    subs.push({ id, t, done: value?.done === true });
    if (subs.length >= WORKLOG_SUB_LIMIT) break;
  }
  return subs;
}

export function normalizeWorklogState(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const revision = Number(source.revision);
  const ids = new Set();
  const tasks = (Array.isArray(source.tasks) ? source.tasks : []).map(value => {
    const id = cleanText(value?.id, 120);
    if (!id || ids.has(id) || !validDateKey(value?.date)) return null;
    ids.add(id);
    const q = Number(value?.q);
    const progress = Number(value?.progress);
    const estimate = Number(value?.est);
    const status = ["doing", "done", "wait", "review"].includes(value?.status) ? value.status : "wait";
    const done = value?.done === true || status === "done";
    return {
      id,
      mode: value?.mode === "life" ? "life" : "work",
      date: value.date,
      proj: cleanText(value?.proj, 80),
      q: Number.isInteger(q) && q >= 1 && q <= 4 ? q : null,
      title: cleanText(value?.title, 240),
      due: validDateKey(value?.due) ? value.due : null,
      start: normalizeClockTime(value?.start),
      end: normalizeClockTime(value?.end),
      progress: value?.progress !== null && value?.progress !== undefined && value?.progress !== "" && Number.isFinite(progress) && progress >= 0 ? progress : null,
      est: value?.est !== null && value?.est !== undefined && value?.est !== "" && Number.isFinite(estimate) && estimate >= 0 ? estimate : null,
      status: done ? "done" : status,
      done,
      // 완료 전 상태(완료 해제 때 되돌릴 값)
      ...["doing", "wait", "review"].includes(value?.prevStatus) ? { prevStatus: value.prevStatus } : {},
      doneAt: done ? validDateKey(value?.doneAt) ? value.doneAt : value.date : null,
      goalId: cleanText(value?.goalId, 120) || null,
      memo: cleanText(value?.memo, 4000),
      rolledFrom: validDateKey(value?.rolledFrom) ? value.rolledFrom : null,
      progressTouched: value?.progressTouched === true,
      subs: normalizeWorklogSubs(value?.subs),
    };
  }).filter(Boolean);
  const weekKey = value => /^\d{4}-W\d{2}$/.test(String(value || "")) ? String(value) : "";
  const dayKey = value => validDateKey(value) ? String(value) : "";
  const lastUsed = {
    work: normalizeWorklogLastUsed(source.lastUsed?.work),
    life: normalizeWorklogLastUsed(source.lastUsed?.life),
  };
  const projects = [];
  [
    ...(Array.isArray(source.projects) ? source.projects : []),
    lastUsed.work.proj,
    lastUsed.life.proj,
    ...tasks.map(task => task.proj),
  ].forEach(value => {
    const project = cleanText(value, 30);
    if (!project || project === "미분류" || projects.includes(project) || projects.length >= 3) return;
    projects.push(project);
  });
  const split = (value, fallback, minimum, maximum) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, number)) : fallback;
  };
  const taskById = new Map(tasks.map(task => [task.id,task]));
  const manualOrder = {};
  if (source.manualOrder && typeof source.manualOrder === "object") {
    Object.entries(source.manualOrder).slice(0, 180).forEach(([key,value]) => {
      const match = /^(work|life):(\d{4}-\d{2}-\d{2})$/.exec(key);
      if (!match || !Array.isArray(value)) return;
      const ids = [];
      value.forEach(id => {
        const task = taskById.get(String(id || ""));
        if (!task || task.mode !== match[1] || task.date !== match[2] || ids.includes(task.id)) return;
        ids.push(task.id);
      });
      if (ids.length) manualOrder[key] = ids;
    });
  }
  return {
    revision: Number.isFinite(revision) ? Math.max(0, Math.floor(revision)) : 0,
    mode: source.mode === "life" ? "life" : "work",
    workView: source.workView === "memo" ? "memo" : "time",
    tasks,
    projects,
    lastRollWeek: weekKey(source.lastRollWeek),
    bannerDismissedWeek: weekKey(source.bannerDismissedWeek),
    lastRollDay: dayKey(source.lastRollDay),
    bannerDismissedDay: dayKey(source.bannerDismissedDay),
    lastRollCount: Number.isFinite(Number(source.lastRollCount)) ? Math.max(0, Math.floor(Number(source.lastRollCount))) : 0,
    lastUsed,
    columnSplit: {
      work: split(source.columnSplit?.work, 0.73, 0.2, 0.82),
      life: split(source.columnSplit?.life, 6 / 11, 0.25, 0.75),
    },
    manualOrder,
  };
}

export function rollWorklogState(raw, now = Date.now()) {
  const state = normalizeWorklogState(raw);
  const currentDay = seoulDateKey(Number(now instanceof Date ? now.getTime() : now) - 6 * 60 * 60 * 1000);
  const weekday = weekdayOfDateKey(currentDay);
  const currentWorkDay = weekday === 6 ? addDateKeyDays(currentDay,-1)
    : weekday === 7 ? addDateKeyDays(currentDay,-2)
      : currentDay;
  const dayChanged = state.lastRollDay !== currentDay;
  let moved = 0;
  state.tasks = state.tasks.map(task => {
    const targetDay = task.mode === "work" ? currentWorkDay : currentDay;
    if (task.done || task.date >= targetDay) return task;
    moved += 1;
    return { ...task, date:targetDay, rolledFrom:task.date };
  });
  if (!dayChanged && !moved) return { state, changed:false, moved:0 };
  state.lastRollDay = currentDay;
  state.lastRollCount = dayChanged ? moved : state.lastRollCount + moved;
  state.bannerDismissedDay = "";
  return { state, changed:true, moved };
}

function worklogInstanceId(env) {
  return env.__instanceId || "legacy";
}

function worklogSnapshotCacheKey(instanceId) {
  return `worklog-snapshot:${instanceId || "legacy"}`;
}

// 업무일지의 하루는 서울 오전 6시에 바뀐다.
function worklogDay(now = Date.now()) {
  return seoulDateKey(now - 6 * 60 * 60 * 1000);
}

// 누가 얼마나 자주 읽는지 보는 기록. 주소의 키(?w=)와 업무 내용은 남기지 않는다.
function logWorklogRead(request, path, full) {
  const client = /Mozilla\//.test(request.headers.get("User-Agent") || "") ? "브라우저" : "기타";
  console.log(`worklog-read ${path} ${refererFileName(request)} ${client} ${full ? "full" : "skip"}`);
}

function refererFileName(request) {
  const referer = request.headers.get("Referer");
  if (!referer) return "no-referer";
  try {
    const name = new URL(referer).pathname.split("/").pop();
    if (!name) return "origin-only"; // 브라우저가 파일 경로를 빼고 도메인만 보낸 경우
    return /^[\w-]{1,80}(\.[\w-]{1,20}){1,3}$/.test(name) ? name : "other";
  } catch {
    return "other";
  }
}

// 바뀐 게 없으면 업무 행을 읽지 않기 위한 마지막 결과. DB 바인딩별 → 인스턴스별 { revision, lastRollDay, state }.
// 여기 담긴 state는 여러 요청이 함께 쓰므로 고치지 않는다.
const WORKLOG_MEMORY_LIMIT = 20;
const worklogMemories = new WeakMap();

function worklogMemory(env) {
  let memory = worklogMemories.get(env.DB);
  if (!memory) worklogMemories.set(env.DB, memory = new Map());
  return memory;
}

// 오늘 이월이 끝난 상태만 기억한다. 옮길 업무가 남아 있으면 기억하지 않고 false → 다음 읽기가 전체를 읽고 이월한다.
function rememberWorklogState(env, state) {
  const memory = worklogMemory(env);
  const instanceId = worklogInstanceId(env);
  memory.delete(instanceId);
  if (rollWorklogState(state).changed) return false;
  memory.set(instanceId, { revision: state.revision, lastRollDay: state.lastRollDay, state });
  if (memory.size > WORKLOG_MEMORY_LIMIT) memory.delete(memory.keys().next().value);
  return true;
}

// D1의 지금 revision과 오늘 날짜가 모두 같은 결과만 돌려준다: 메모리 → KV 백업. 없으면 null(= 전체 읽기).
// KV는 지역마다 최대 1분쯤 늦을 수 있지만, 그때는 revision이 달라 쓰이지 않는다.
async function unchangedWorklogState(env, revision) {
  const instanceId = worklogInstanceId(env);
  const day = worklogDay();
  const recent = worklogMemory(env).get(instanceId);
  if (recent && recent.revision === revision && recent.lastRollDay === day) return recent.state;
  if (!env.KV) return null;
  try {
    const raw = await env.KV.get(worklogSnapshotCacheKey(instanceId));
    if (!raw) return null;
    const snapshot = normalizeWorklogState(safeParse(raw, null));
    if (snapshot.revision !== revision || snapshot.lastRollDay !== day) return null;
    return rememberWorklogState(env, snapshot) ? snapshot : null;
  } catch {
    return null; // KV를 못 읽어도 D1에서 읽으면 된다
  }
}

function isD1DailyReadLimit(error) {
  return /exceeded D1's free tier daily row read limit/i.test(String(error?.message || error || ""));
}

async function backupWorklogState(env, context, state, reason, onlyIfMissing = false) {
  const backup = cacheWorklogSnapshot(env, state, reason, onlyIfMissing);
  if (typeof context?.waitUntil === "function") context.waitUntil(backup);
  else await backup;
}

async function cacheWorklogSnapshot(env, state, reason, onlyIfMissing = false) {
  if (!env.KV) return;
  const key = worklogSnapshotCacheKey(worklogInstanceId(env));
  return withKvKeyLock(env.KV, key, async () => {
    try {
      const raw = await env.KV.get(key);
      if (onlyIfMissing && raw) return;
      const previous = typeof raw === "string" ? safeParse(raw, null) : raw;
      // A slower GET/patch must not overwrite a newer completed backup.
      if (previous && Number(previous.revision) >= Number(state.revision)) return;
      if (previous && worklogContent(previous) === worklogContent(state)) return;
      console.log(`kv-write worklog-snapshot: ${reason}`);
      await env.KV.put(key, JSON.stringify(normalizeWorklogState(state)));
    } catch {
      // D1 is authoritative. Never turn a successful D1 operation into a failed
      // save, and never retry this best-effort backup in the same operation.
      console.error("worklog-backup-write-failed");
    }
  });
}

function worklogContent(state) {
  const { revision, ...content } = normalizeWorklogState(state);
  return stableJson(content);
}

async function loadCachedWorklogSnapshot(env, instanceId) {
  if (!env.KV) return null;
  const raw = await env.KV.get(worklogSnapshotCacheKey(instanceId || "legacy"));
  if (!raw) return null;
  const state = normalizeWorklogState(safeParse(raw, null));
  return rollWorklogState(state).state;
}

async function worklogReadFallback(json, path, method, env, instanceId, error) {
  if (method !== "GET" || !isD1DailyReadLimit(error)) return null;
  if (path !== "/api/worklog/state" && path !== "/api/worklog/revision") return null;
  const state = await loadCachedWorklogSnapshot(env, instanceId);
  if (!state) return null;
  if (path === "/api/worklog/revision") {
    return json({ ok: true, data: {
      revision: Number(state.revision) || 0,
      day: worklogDay(),
      cached: true,
    } });
  }
  return json({ ok: true, data: state, cached: true });
}

function worklogMeta(raw) {
  const state = normalizeWorklogState(raw);
  // 수동 정렬은 "work|life:YYYY-MM-DD" 키에 작업 id 목록만 받는다
  const manualOrder = {};
  for (const [key, value] of Object.entries(raw?.manualOrder || {}).slice(0, 180)) {
    const match = /^(work|life):(\d{4}-\d{2}-\d{2})$/.exec(key);
    if (!match || !validDateKey(match[2]) || !Array.isArray(value)) continue;
    const ids = [...new Set(value.map(id => cleanText(id, 120)).filter(Boolean))];
    if (ids.length) manualOrder[key] = ids;
  }
  return {
    mode: state.mode,
    workView: state.workView,
    projects: state.projects,
    lastRollWeek: state.lastRollWeek,
    bannerDismissedWeek: state.bannerDismissedWeek,
    lastRollDay: state.lastRollDay,
    bannerDismissedDay: state.bannerDismissedDay,
    lastRollCount: state.lastRollCount,
    lastUsed: state.lastUsed,
    columnSplit: state.columnSplit,
    manualOrder,
  };
}

function normalizeWorklogTask(value) {
  return normalizeWorklogState({ tasks: [value] }).tasks[0] || null;
}

// bump(revision 올리기)는 묶음마다 함께 저장한다. 내용이 바뀌면 revision도 반드시 같이 바뀌어야
// "revision이 같으면 전체를 읽지 않는다"가 안전하다(여러 묶음 중간에 실패해도 마찬가지).
async function runWorklogStatements(env, statements, bump = null) {
  const size = bump ? 79 : 80;
  for (let index = 0; index === 0 || index < statements.length; index += size) {
    const batch = statements.slice(index, index + size);
    if (bump) batch.push(bump);
    if (batch.length) await env.DB.batch(batch);
  }
}

async function migrateWorklogRows(env) {
  const instanceId = worklogInstanceId(env);
  const legacy = normalizeWorklogState(await loadSetting(env, "worklog", defaultWorklogState()));
  const now = Date.now();
  const inserts = legacy.tasks.map((task, position) => env.DB.prepare(
    `INSERT OR IGNORE INTO worklog_tasks
       (instance_id, task_id, payload, position, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(instanceId, task.id, JSON.stringify(task), position, now));
  await runWorklogStatements(env, inserts);
  await saveSetting(env, "worklogMeta", worklogMeta(legacy));
  await env.DB.prepare(
    `INSERT INTO worklog_sync (instance_id, revision, migrated, updated_at)
     VALUES (?, 1, 1, ?)
     ON CONFLICT(instance_id) DO UPDATE SET
       migrated = 1,
       revision = CASE WHEN worklog_sync.revision < 1 THEN 1 ELSE worklog_sync.revision END,
       updated_at = excluded.updated_at`
  ).bind(instanceId, now).run();
}

// revision 한 줄만 읽는다. 예전 저장 방식이면 행으로 옮긴 뒤 다시 읽는다.
async function loadWorklogRevision(env) {
  const read = () => env.DB.prepare(
    `SELECT revision, migrated FROM worklog_sync WHERE instance_id = ?`
  ).bind(worklogInstanceId(env)).first();
  let row = await read();
  if (Number(row?.migrated) !== 1) {
    await migrateWorklogRows(env);
    row = await read();
  }
  return Number(row?.revision) || 0;
}

// 업무 행 전체 읽기. revision은 꼭 이 함수보다 먼저 읽은 값을 넘긴다: 읽는 사이에 저장이 끼어들면
// 번호가 낮게 남아 다음에 다시 읽게 되고, 새 번호에 예전 내용이 붙는 일은 생기지 않는다.
async function readWorklogRows(env, revision) {
  const [meta, rowsResult] = await Promise.all([
    loadSetting(env, "worklogMeta", worklogMeta(defaultWorklogState())),
    env.DB.prepare(
      `SELECT payload FROM worklog_tasks
       WHERE instance_id = ?
       ORDER BY position ASC, updated_at ASC, task_id ASC`
    ).bind(worklogInstanceId(env)).all(),
  ]);
  const tasks = (rowsResult?.results || [])
    .map(row => normalizeWorklogTask(safeParse(row.payload, null)))
    .filter(Boolean);
  return normalizeWorklogState({
    ...(meta && typeof meta === "object" ? meta : {}),
    tasks,
    revision,
  });
}

// 지금 상태: revision → 메모리 → KV → (바뀌었을 때만) D1 전체. 전체를 읽었으면 effects.full = true.
async function readWorklogState(env, effects) {
  const revision = await loadWorklogRevision(env);
  const unchanged = await unchangedWorklogState(env, revision);
  if (unchanged) return unchanged;
  const state = await readWorklogRows(env, revision);
  effects.full = true;
  return state;
}

// 저장 직후의 상태를 읽어 메모리에 담고, 실제로 바뀌었는지 effects.changed에 남긴다.
async function readSavedWorklogState(env, before, effects) {
  const state = await readWorklogRows(env, await loadWorklogRevision(env));
  rememberWorklogState(env, state);
  effects.changed = effects.changed === true || worklogContent(before) !== worklogContent(state);
  return state;
}

function bumpWorklogRevisionStatement(env, instanceId, now) {
  return env.DB.prepare(
    `INSERT INTO worklog_sync (instance_id, revision, migrated, updated_at)
     VALUES (?, 1, 1, ?)
     ON CONFLICT(instance_id) DO UPDATE SET
       revision = worklog_sync.revision + 1,
       migrated = 1,
       updated_at = excluded.updated_at`
  ).bind(instanceId, now);
}

async function patchWorklogState(env, rawPatch, effects = {}, known = null) {
  const before = known || await readWorklogState(env, effects);
  const patch = rawPatch && typeof rawPatch === "object" ? rawPatch : {};
  const instanceId = worklogInstanceId(env);
  const now = Date.now();
  const deleteIds = [...new Set((Array.isArray(patch.deleteIds) ? patch.deleteIds : [])
    .map(value => cleanText(value, 120))
    .filter(Boolean))];
  const deleted = new Set(deleteIds);
  const upserts = [];
  const seen = new Set();
  (Array.isArray(patch.upserts) ? patch.upserts : []).forEach(value => {
    const task = normalizeWorklogTask(value);
    if (!task || deleted.has(task.id) || seen.has(task.id)) return;
    seen.add(task.id);
    upserts.push(task);
  });

  const statements = [];
  upserts.forEach(task => {
    const source = patch.upserts.find(value => cleanText(value?.id, 120) === task.id) || {};
    statements.push(env.DB.prepare(
      `DELETE FROM worklog_tombstones WHERE instance_id = ? AND task_id = ?`
    ).bind(instanceId, task.id));
    // 이미 있는 작업을 덮어쓸 때:
    // - prevStatus: 막 완료되면 직전 상태(doing/wait/review)를 남기고, 그 밖에는 저장된 값을 유지한다
    // - goalId·doneAt: 패치에 그 필드가 없으면 저장된 값을 유지한다(doneAt 은 완료 해제 시 비운다)
    // - subs(하위 할 일): 패치에 그 필드가 없으면 저장된 값을 유지한다(subs를 모르는 위젯·앱이 덮어써도 지워지지 않게)
    statements.push(env.DB.prepare(
      `INSERT INTO worklog_tasks (instance_id, task_id, payload, position, updated_at)
       VALUES (
         ?, ?, ?,
         COALESCE((SELECT MAX(position) + 1 FROM worklog_tasks WHERE instance_id = ?), 0),
         ?
       )
       ON CONFLICT(instance_id, task_id) DO UPDATE SET
         payload = json_set(excluded.payload,
           '$.prevStatus', CASE
             WHEN json_extract(excluded.payload, '$.done')
               AND NOT COALESCE(json_extract(worklog_tasks.payload, '$.done'), 0)
               AND COALESCE(json_extract(worklog_tasks.payload, '$.status'), '') != 'done'
             THEN CASE WHEN json_extract(worklog_tasks.payload, '$.status') IN ('doing', 'wait', 'review')
               THEN json_extract(worklog_tasks.payload, '$.status') ELSE 'wait' END
             ELSE CASE WHEN json_extract(worklog_tasks.payload, '$.prevStatus') IN ('doing', 'wait', 'review')
               THEN json_extract(worklog_tasks.payload, '$.prevStatus') ELSE NULL END
           END,
           '$.goalId', CASE WHEN ? THEN json_extract(excluded.payload, '$.goalId')
             ELSE json_extract(worklog_tasks.payload, '$.goalId') END,
           '$.doneAt', CASE WHEN NOT json_extract(excluded.payload, '$.done') THEN NULL
             WHEN ? THEN json_extract(excluded.payload, '$.doneAt')
             WHEN json_extract(worklog_tasks.payload, '$.done') THEN
               COALESCE(json_extract(worklog_tasks.payload, '$.doneAt'), json_extract(worklog_tasks.payload, '$.date'))
             ELSE ? END,
           '$.subs', json(CASE WHEN ? THEN json_extract(excluded.payload, '$.subs')
             ELSE COALESCE(json_extract(worklog_tasks.payload, '$.subs'), '[]') END)),
         updated_at = excluded.updated_at`
    ).bind(
      instanceId,
      task.id,
      JSON.stringify(task),
      instanceId,
      now,
      Number(Object.hasOwn(source, "goalId")),
      Number(Object.hasOwn(source, "doneAt")),
      seoulDateKey(now),
      Number(Object.hasOwn(source, "subs")),
    ));
  });
  deleteIds.forEach(id => {
    statements.push(env.DB.prepare(
      `DELETE FROM worklog_tasks WHERE instance_id = ? AND task_id = ?`
    ).bind(instanceId, id));
    statements.push(env.DB.prepare(
      `INSERT INTO worklog_tombstones (instance_id, task_id, deleted_at)
       VALUES (?, ?, ?)
       ON CONFLICT(instance_id, task_id) DO UPDATE SET deleted_at = excluded.deleted_at`
    ).bind(instanceId, id, now));
  });
  if (patch.meta && typeof patch.meta === "object") {
    const current = await loadSetting(env, "worklogMeta", worklogMeta(defaultWorklogState()));
    statements.push(saveRawSettingStatement(env, settingStorageKey(env, "worklogMeta"),
      worklogMeta({ ...current, ...patch.meta, tasks: [] })));
  }
  await runWorklogStatements(env, statements, bumpWorklogRevisionStatement(env, instanceId, now));
  return readSavedWorklogState(env, before, effects);
}

async function mergeLegacyWorklogState(env, rawState, effects = {}) {
  const before = await readWorklogState(env, effects);
  const state = normalizeWorklogState(rawState);
  const instanceId = worklogInstanceId(env);
  const now = Date.now();
  const statements = state.tasks.map(task => env.DB.prepare(
    `INSERT INTO worklog_tasks (instance_id, task_id, payload, position, updated_at)
     SELECT ?, ?, ?,
       COALESCE((SELECT MAX(position) + 1 FROM worklog_tasks WHERE instance_id = ?), 0),
       ?
     WHERE NOT EXISTS (
       SELECT 1 FROM worklog_tombstones WHERE instance_id = ? AND task_id = ?
     )
     ON CONFLICT(instance_id, task_id) DO NOTHING`
  ).bind(instanceId, task.id, JSON.stringify(task), instanceId, now, instanceId, task.id));
  statements.push(saveRawSettingStatement(env, settingStorageKey(env, "worklogMeta"), worklogMeta(state)));
  await runWorklogStatements(env, statements, bumpWorklogRevisionStatement(env, instanceId, now));
  return readSavedWorklogState(env, before, effects);
}

async function loadWorklogState(env, effects = {}) {
  const state = await readWorklogState(env, effects);
  if (!effects.full || rememberWorklogState(env, state)) return state;
  const rolled = rollWorklogState(state);
  const before = new Map(state.tasks.map(task => [task.id, task]));
  const moved = rolled.state.tasks.filter(task => {
    const previous = before.get(task.id);
    return previous && (previous.date !== task.date || previous.rolledFrom !== task.rolledFrom);
  });
  return patchWorklogState(env, { upserts: moved, meta: worklogMeta(rolled.state) }, effects, state);
}

function normalizeImportantCalendarState(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const ids = new Set();
  const tasks = (Array.isArray(source.tasks) ? source.tasks : []).map(value => {
    const id = cleanText(value?.id, 120);
    const title = cleanText(value?.title, 240);
    if (!id || ids.has(id) || !title || !validDateKey(value?.due)) return null;
    ids.add(id);
    const createdAt = Number(value?.createdAt);
    const updatedAt = Number(value?.updatedAt);
    return {
      id,
      title,
      proj: cleanText(value?.proj, 80),
      status: ["wait", "doing", "done"].includes(value?.status) ? value.status : "wait",
      due: value.due,
      memo: cleanText(value?.memo, 4000),
      createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
    };
  }).filter(Boolean);
  return { tasks };
}

async function loadImportantCalendarState(env) {
  return normalizeImportantCalendarState(await loadSetting(env, "importantCalendar", { tasks: [] }));
}

export function normalizeWeeklyGoalsState(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  let seq = Number.isFinite(Number(source.seq)) ? Math.max(0, Math.floor(Number(source.seq))) : 0;
  const ids = new Set();
  const items = (Array.isArray(source.items) ? source.items : []).map(value => {
    let id = Number(value?.id);
    if (!Number.isInteger(id) || id <= 0 || ids.has(id)) id = ++seq;
    ids.add(id);
    seq = Math.max(seq, id);
    const text = cleanText(value?.text, 240);
    if (!text || !["work", "life"].includes(value?.m)) return null;
    return { id, m: value.m, done: value?.done === true, text };
  }).filter(Boolean).slice(0, 5);
  return {
    week: cleanText(source.week, 24),
    items,
    seq,
    carryHandledWeek: cleanText(source.carryHandledWeek, 24),
  };
}

async function loadWeeklyGoalsState(env) {
  return normalizeWeeklyGoalsState(await loadSetting(env, "weeklyGoals", {
    week: "", items: [], seq: 0, carryHandledWeek: "",
  }));
}

export function normalizeNotesState(raw, today = seoulDateKey(Date.now())) {
  const source = raw && typeof raw === "object" ? raw : {};
  const ids = new Set();
  const items = (Array.isArray(source.items) ? source.items : []).map(value => {
    const id = cleanText(value?.id, 120);
    const text = cleanText(value?.text, 1000);
    if (!id || ids.has(id) || !text) return null;
    ids.add(id);
    const done = value?.done === true;
    return { id, text, done, doneAt: done ? validDateKey(value?.doneAt) ? value.doneAt : today : null };
  }).filter(Boolean);
  return { items };
}

async function loadNotesState(env) {
  return changeNotesState(env, current => current);
}

// 메모 부분 변경: deleteIds 삭제, updates(create/changes) 반영, cleanupCompleted 면 오늘 이전에 끝낸 항목을 지운다
export function applyNotesPatch(current, raw, today = seoulDateKey(Date.now())) {
  const patch = raw && typeof raw === "object" ? raw : {};
  const deleted = new Set((Array.isArray(patch.deleteIds) ? patch.deleteIds : []).map(id => cleanText(id, 120)));
  const items = normalizeNotesState(current, today).items.filter(item => !deleted.has(item.id));
  for (const operation of Array.isArray(patch.updates) ? patch.updates : []) {
    const id = cleanText(operation?.id, 120);
    if (!id || deleted.has(id)) continue;
    const index = items.findIndex(item => item.id === id);
    if (index < 0 && operation.create !== true || index >= 0 && operation.create === true) continue;
    const changes = operation.changes && typeof operation.changes === "object" ? operation.changes : {};
    const item = index < 0 ? { id, text: "", done: false, doneAt: null } : { ...items[index] };
    if (Object.hasOwn(changes, "text")) item.text = cleanText(changes.text, 1000);
    if (Object.hasOwn(changes, "done")) {
      const done = changes.done === true;
      item.doneAt = done ? item.done ? item.doneAt : today : null;
      item.done = done;
    }
    if (!item.text) continue;
    if (index < 0) items.push(item);
    else items[index] = item;
  }
  return { items: items.filter(item => !(patch.cleanupCompleted === true && item.done && item.doneAt < today)) };
}

// 메모 상태를 읽고 change 결과로 바꾼다. 다른 화면이 동시에 고쳤으면 다시 읽어 최대 12번 재시도한다.
async function changeNotesState(env, change) {
  const key = settingStorageKey(env, "notes");
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const row = await env.DB.prepare("SELECT value FROM widget_settings WHERE key = ?").bind(key).first();
    const next = change(normalizeNotesState(safeParse(row?.value, { items: [] })));
    const value = JSON.stringify(next);
    if (row?.value === value || !row && !next.items.length) return next;
    const now = new Date().toISOString();
    const result = row
      ? await env.DB.prepare("UPDATE widget_settings SET value = ?, updatedAt = ? WHERE key = ? AND value = ?").bind(value, now, key, row.value).run()
      : await env.DB.prepare("INSERT OR IGNORE INTO widget_settings (key, value, updatedAt) VALUES (?, ?, ?)").bind(key, value, now).run();
    if (Number(result.meta?.changes) > 0) return next;
  }
  throw new Error("메모가 다른 화면에서 변경 중입니다. 잠시 후 다시 시도해 주세요.");
}

// ───────── 인수인계 Q&A ─────────
// 접근 키(방 키)는 Authorization: Bearer 로 받는다. 이전 임베드 주소 호환으로 ?room= 도 받는다.
// qa_rooms 에 등록된 키만 유효하다. status: active(읽기·쓰기) | readonly(읽기만) | revoked(차단)
// 사람 이름·카테고리는 코드에 두지 않는다. 방마다 qa_rooms.config 에 저장하고 접근 키로만 내려준다.
const QA_ROOM_RE = /^qa_[A-Za-z0-9_-]{32,80}$/;
const QA_IMAGE_ID_RE = /^img:[A-Za-z0-9_-]{8,40}$/;
const QA_THREAD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const QA_STATUSES = ["대기", "답변됨", "확인완료"];
const QA_LIMITS = {
  threads: 3000,
  messages: 500,
  title: 60,
  text: 8000,
  images: 5,
  imageBytes: 4 * 1024 * 1024,
  who: 20,
  category: 30,
  guide: 120,
  readers: 8,
  config: 32 * 1024,
  configUsers: 8,
  configCategories: 30,
  configMinors: 30,
};
const QA_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const QA_IMAGE_CHUNK = 500000; // base64 글자 수. D1 한 행 한도(2MB)보다 충분히 작게 나눈다
const QA_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const QA_DAYS = ["일요일", "월요일", "화요일", "수요일", "목요일", "금요일", "토요일"];

function qaRoomKey(request, url) {
  const auth = String(request.headers.get("Authorization") || "").trim();
  const bearer = /^Bearer\s+(\S+)$/i.exec(auth);
  return bearer ? bearer[1] : (url.searchParams.get("room") || "");
}

async function handleQaRequest(request, env, url, json, cors) {
  const room = qaRoomKey(request, url);
  if (!QA_ROOM_RE.test(room)) return json({ ok: false, error: room ? "invalid key" : "missing key" }, 401);
  const roomRow = await env.DB.prepare(`SELECT revision, status FROM qa_rooms WHERE room = ?`).bind(room).first();
  if (!roomRow || roomRow.status === "revoked") return json({ ok: false, error: "unknown or revoked key" }, 401);
  const access = roomRow.status === "readonly" ? "read" : "write";
  const revision = Number(roomRow.revision) || 0;
  const path = url.pathname;
  const method = request.method;
  if (method === "POST" && access !== "write") return json({ ok: false, error: "read-only key" }, 403);

  if (path === "/api/qa/revision" && method === "GET") {
    return json({ ok: true, data: { revision, access } });
  }

  if (path === "/api/qa/config" && method === "GET") {
    const row = await env.DB.prepare(`SELECT config FROM qa_rooms WHERE room = ?`).bind(room).first();
    const config = safeParse(row?.config, {});
    return json({ ok: true, data: { access, config: config && typeof config === "object" && !Array.isArray(config) ? config : {} } });
  }

  if (path === "/api/qa/config" && method === "POST") {
    const text = await request.text();
    if (text.length > QA_LIMITS.config) return json({ ok: false, error: "config too large" }, 413);
    const config = safeParse(text, null);
    const problem = qaConfigProblem(config);
    if (problem) return json({ ok: false, error: problem }, 400);
    await env.DB.prepare(`UPDATE qa_rooms SET config = ? WHERE room = ?`).bind(JSON.stringify(config), room).run();
    return json({ ok: true, data: { config } });
  }

  if (path === "/api/qa/state" && method === "GET") {
    let since = Math.max(0, Number(url.searchParams.get("since")) || 0);
    if (since > 1e12) since = 0; // 이전 클라이언트가 보낸 시각 값 → 전체 동기화로 전환
    const { results } = await env.DB.prepare(
      `SELECT payload, rev FROM qa_threads WHERE room = ? AND rev > ? ORDER BY rev ASC`
    ).bind(room, since > 0 ? since : -1).all();
    const rows = results || [];
    const threads = rows.map(row => safeParse(row.payload, null)).filter(Boolean);
    const maxRev = rows.reduce((max, row) => Math.max(max, Number(row.rev) || 0), 0);
    return json({ ok: true, data: { revision, access, threads, since: Math.max(revision, maxRev, since), full: since === 0 } });
  }

  if (path === "/api/qa/index" && method === "GET") {
    const { results } = await env.DB.prepare(`SELECT payload FROM qa_threads WHERE room = ?`).bind(room).all();
    const items = (results || [])
      .map(row => safeParse(row.payload, null))
      .filter(Boolean)
      .map(qaSummary)
      .sort((a, b) => b.lastAt - a.lastAt);
    return json({ ok: true, data: { revision, access, items } });
  }

  if (path === "/api/qa/thread" && method === "GET") {
    const id = url.searchParams.get("id") || "";
    if (!QA_THREAD_ID_RE.test(id)) return json({ ok: false, error: "invalid thread id" }, 400);
    const loaded = await qaLoadThread(env, room, id);
    if (!loaded) return json({ ok: false, error: "thread not found" }, 404);
    return json({ ok: true, data: { revision, thread: loaded.thread } });
  }

  if (path === "/api/qa/op" && method === "POST") {
    const op = await request.json().catch(() => null);
    const result = await qaApplyOp(env, room, op);
    if (result.error) return json({ ok: false, error: result.error }, result.status || 400);
    return json({ ok: true, data: result });
  }

  // 이미지는 D1에 base64 조각으로 저장한다. 인코딩·디코딩은 브라우저가 맡아 Worker CPU를 아낀다.
  if (path === "/api/qa/image" && method === "POST") {
    const contentType = String(request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    let type;
    let base64;
    if (contentType === "application/json") {
      const body = await request.json().catch(() => null);
      type = String(body?.type || "").toLowerCase();
      base64 = typeof body?.data === "string" ? body.data : "";
    } else {
      // 이전 클라이언트는 이미지 바이트를 그대로 보낸다
      type = contentType;
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength > QA_LIMITS.imageBytes) return json({ ok: false, error: "image too large" }, 413);
      base64 = qaBytesToBase64(bytes);
    }
    if (!QA_IMAGE_TYPES.has(type)) return json({ ok: false, error: "unsupported image type" }, 415);
    const size = qaBase64Size(base64);
    if (size < 0) return json({ ok: false, error: "invalid image data" }, 400);
    if (size === 0) return json({ ok: false, error: "empty image" }, 400);
    if (size > QA_LIMITS.imageBytes) return json({ ok: false, error: "image too large" }, 413);
    const id = `img:${randomUrlSafeId(12)}`;
    const parts = Math.ceil(base64.length / QA_IMAGE_CHUNK);
    const now = Date.now();
    const statements = [];
    for (let part = 0; part < parts; part++) {
      statements.push(env.DB.prepare(
        `INSERT INTO qa_images (room, id, part, parts, type, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(room, id, part, parts, type, size, base64.slice(part * QA_IMAGE_CHUNK, (part + 1) * QA_IMAGE_CHUNK), now));
    }
    await env.DB.batch(statements);
    return json({ ok: true, data: { id, size } }, 201);
  }

  if (path === "/api/qa/image" && method === "GET") {
    const id = url.searchParams.get("id") || "";
    const image = QA_IMAGE_ID_RE.test(id) ? await qaLoadImage(env, room, id) : null;
    if (!image) return json({ ok: false, error: "image not found" }, 404);
    return json({ ok: true, data: image });
  }

  return json({ ok: false, error: "qa endpoint not found" }, 404);
}

function qaIsName(value, max) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

// 방 설정의 모양만 확인한다. 값은 위젯이 글자로만 그린다.
function qaConfigProblem(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return "config must be an object";
  const users = config.users;
  if (!Array.isArray(users) || !users.length || users.length > QA_LIMITS.configUsers) return "users required";
  for (const user of users) {
    if (!user || !qaIsName(user.name, QA_LIMITS.who)) return "invalid user name";
    if (user.role !== "answerer" && user.role !== "asker") return "invalid user role";
    if (user.desc !== undefined && typeof user.desc !== "string") return "invalid user desc";
  }
  if (new Set(users.map(user => user.name)).size !== users.length) return "duplicate user name";
  const categories = config.categories;
  if (!Array.isArray(categories) || !categories.length || categories.length > QA_LIMITS.configCategories) return "categories required";
  for (const category of categories) {
    if (!category || !qaIsName(category.major, QA_LIMITS.category)) return "invalid category";
    const minors = category.minors === undefined ? [] : category.minors;
    if (!Array.isArray(minors) || minors.length > QA_LIMITS.configMinors) return "invalid minors";
    if (minors.some(minor => !qaIsName(minor, QA_LIMITS.category))) return "invalid minors";
  }
  if (new Set(categories.map(category => category.major)).size !== categories.length) return "duplicate category";
  if (config.text !== undefined && (!config.text || typeof config.text !== "object" || Array.isArray(config.text))) return "invalid text";
  return "";
}

function qaImageKey(room, id) {
  return `qa-img:${room}:${id}`;
}

function qaBytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function qaBase64Size(text) {
  if (typeof text !== "string" || text.length % 4 !== 0 || !QA_BASE64_RE.test(text)) return -1;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  return (text.length / 4) * 3 - padding;
}

async function qaLoadImage(env, room, id) {
  const { results } = await env.DB.prepare(
    `SELECT part, parts, type, size, data FROM qa_images WHERE room = ? AND id = ? ORDER BY part ASC`
  ).bind(room, id).all();
  const rows = results || [];
  if (rows.length && rows.length === Number(rows[0].parts)) {
    return { type: rows[0].type, size: Number(rows[0].size) || 0, data: rows.map(row => row.data).join("") };
  }
  // 예전에 KV에 저장한 이미지는 읽기만 한다
  if (!env.KV) return null;
  const { value, metadata } = await env.KV.getWithMetadata(qaImageKey(room, id), "arrayBuffer");
  if (!value) return null;
  return { type: metadata?.type || "image/jpeg", size: value.byteLength, data: qaBytesToBase64(new Uint8Array(value)) };
}

function qaBumpRoom(env, room, now) {
  return env.DB.prepare(
    `UPDATE qa_rooms SET revision = revision + 1, updated_at = ? WHERE room = ?`
  ).bind(now, room);
}

function qaBatchim(word) {
  const code = String(word || "").trim().slice(-1).charCodeAt(0);
  if (!(code >= 0xac00 && code <= 0xd7a3)) return 0;
  return (code - 0xac00) % 28;
}

function qaJosaRo(word) {
  const b = qaBatchim(word);
  return b === 0 || b === 8 ? "로" : "으로";
}

function qaKst(at) {
  return new Date(at + 9 * 60 * 60 * 1000);
}

function qaDateLabel(at) {
  const d = qaKst(at);
  return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 ${QA_DAYS[d.getUTCDay()]}`;
}

function qaTimeLabel(at) {
  const d = qaKst(at);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

function qaFormatSysDate(at) {
  const d = qaKst(at);
  return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 ${qaTimeLabel(at)}`;
}

function qaWho(value) {
  return cleanText(value, QA_LIMITS.who);
}

function qaNormalizeRead(raw) {
  const read = {};
  if (!raw || typeof raw !== "object") return read;
  for (const [name, value] of Object.entries(raw).slice(0, QA_LIMITS.readers)) {
    const who = qaWho(name);
    if (who) read[who] = value === true;
  }
  return read;
}

function qaNormalizeMessage(raw, now) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.system) {
    return { system: true, at: Math.min(Number(raw.at) || now, now), text: cleanText(raw.text, 200) };
  }
  const who = qaWho(raw.who);
  if (!who) return null;
  const images = (Array.isArray(raw.images) ? raw.images : [])
    .map(v => String(v || ""))
    .filter(v => QA_IMAGE_ID_RE.test(v))
    .slice(0, QA_LIMITS.images);
  const text = cleanText(raw.text, QA_LIMITS.text);
  if (!text && !images.length) return null;
  const at = Math.min(Number(raw.at) || now, now);
  const message = {
    who,
    at,
    date: cleanText(raw.date, 24) || qaDateLabel(at),
    time: cleanText(raw.time, 8) || qaTimeLabel(at),
    images,
    text,
  };
  const clientId = cleanText(raw.clientId, 64);
  if (clientId) message.clientId = clientId;
  const editedAt = Number(raw.editedAt) || 0;
  if (editedAt > 0) message.editedAt = Math.min(editedAt, now);
  return message;
}

function qaNormalizeThread(raw, now) {
  if (!raw || typeof raw !== "object") return null;
  const title = cleanText(raw.title, QA_LIMITS.title);
  if (!title) return null;
  const messages = (Array.isArray(raw.messages) ? raw.messages : [])
    .map(m => qaNormalizeMessage(m, now))
    .filter(Boolean)
    .slice(0, QA_LIMITS.messages);
  const id = QA_THREAD_ID_RE.test(String(raw.id || "")) ? String(raw.id) : `t_${now}_${randomUrlSafeId(6)}`;
  const createdAt = Number(raw.createdAt) || now;
  const thread = {
    id,
    cat1: cleanText(raw.cat1, QA_LIMITS.category),
    cat2: cleanText(raw.cat2, QA_LIMITS.category),
    guide: cleanText(raw.guide, QA_LIMITS.guide),
    title,
    status: QA_STATUSES.includes(raw.status) ? raw.status : "대기",
    read: qaNormalizeRead(raw.read),
    messages,
    createdAt,
    updatedAt: Number(raw.updatedAt) || createdAt,
  };
  // 질문을 고친 시각. 목록형이 (수정됨)을 붙이는 기준이다
  const editedAt = Number(raw.editedAt) || 0;
  if (editedAt > 0) thread.editedAt = Math.min(editedAt, now);
  return thread;
}

function qaSummary(thread) {
  const messages = Array.isArray(thread.messages) ? thread.messages : [];
  const real = messages.filter(m => m && !m.system);
  const first = real[0] || null;
  const last = real[real.length - 1] || null;
  return {
    id: thread.id,
    title: thread.title,
    cat1: thread.cat1 || "",
    cat2: thread.cat2 || "",
    guide: thread.guide || "",
    status: thread.status,
    author: first ? first.who : "",
    lastWho: last ? last.who : "",
    read: thread.read || {},
    replies: Math.max(0, real.length - 1),
    createdAt: Number(thread.createdAt) || 0,
    updatedAt: Number(thread.updatedAt) || Number(thread.createdAt) || 0,
    editedAt: Number(thread.editedAt) || 0,
    lastAt: messages.reduce((max, m) => Math.max(max, Number(m?.at) || 0), 0),
  };
}

async function qaLoadThread(env, room, id) {
  const row = await env.DB.prepare(`SELECT payload, rev FROM qa_threads WHERE room = ? AND id = ?`).bind(room, id).first();
  if (!row) return null;
  const thread = safeParse(row.payload, null);
  return thread ? { thread, rev: Number(row.rev) || 0 } : null;
}

async function qaApplyOp(env, room, op) {
  const type = String(op?.type || "");
  const now = Date.now();

  if (type === "create") {
    const thread = qaNormalizeThread(op.thread, now);
    if (!thread) return { error: "invalid thread" };
    if (!thread.messages.length || thread.messages[0].system) return { error: "thread needs a first message" };
    // 수정 표시는 edit 로만 붙는다
    delete thread.editedAt;
    thread.messages.forEach(m => { delete m.editedAt; });
    thread.createdAt = now;
    thread.updatedAt = now;
    if (!Object.keys(thread.read).length) thread.read = { [thread.messages[0].who]: true };
    const countRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM qa_threads WHERE room = ?`).bind(room).first();
    if (Number(countRow?.n) >= QA_LIMITS.threads) return { error: "room is full", status: 507 };
    const results = await env.DB.batch([
      qaBumpRoom(env, room, now),
      env.DB.prepare(
        `INSERT OR IGNORE INTO qa_threads (room, id, payload, updated_at, rev)
         VALUES (?, ?, ?, ?, (SELECT revision FROM qa_rooms WHERE room = ?))`
      ).bind(room, thread.id, JSON.stringify(thread), now, room),
    ]);
    const saved = await qaLoadThread(env, room, thread.id);
    if (!saved) return { error: "conflict, retry", status: 409 };
    // 같은 id 로 다시 보낸 등록은 새로 만들지 않고 이미 저장된 것을 돌려준다
    return { thread: saved.thread, revision: saved.rev, duplicate: !results[1]?.meta?.changes };
  }

  const threadId = String(op?.threadId || "");
  if (!QA_THREAD_ID_RE.test(threadId)) return { error: "invalid thread id" };
  if (!["message", "status", "read", "edit"].includes(type)) return { error: "unknown op" };

  for (let attempt = 0; attempt < 4; attempt++) {
    const loaded = await qaLoadThread(env, room, threadId);
    if (!loaded) return { error: "thread not found", status: 404 };
    const thread = qaNormalizeThread(loaded.thread, now);
    let changed = false;

    if (type === "message") {
      const message = qaNormalizeMessage({ ...op.message, at: now }, now);
      if (!message) return { error: "invalid message" };
      const duplicate = message.clientId && thread.messages.some(m => !m.system && m.clientId === message.clientId);
      if (!duplicate) {
        if (thread.messages.length >= QA_LIMITS.messages) return { error: "thread is full", status: 507 };
        thread.messages.push(message);
        if (QA_STATUSES.includes(op.status)) thread.status = op.status;
        const read = qaNormalizeRead(op.read);
        if (!Object.keys(read).length) {
          for (const name of Object.keys(thread.read)) read[name] = false;
        }
        read[message.who] = true;
        thread.read = read;
        changed = true;
      }
    } else if (type === "status") {
      const who = qaWho(op.who);
      const status = QA_STATUSES.includes(op.status) ? op.status : null;
      if (!who || !status) return { error: "invalid status" };
      if (thread.status !== status) {
        thread.status = status;
        thread.messages.push({ system: true, at: now, text: `— ${who}님이 ${status}${qaJosaRo(status)} 변경 · ${qaFormatSysDate(now)}` });
        changed = true;
      }
    } else if (type === "edit") {
      // 질문(첫 메시지)을 쓴 사람만 제목·카테고리·본문·이미지를 고친다. 답변이 달린 뒤에도 고칠 수 있고,
      // 고치면 수정 시각과 시스템 메시지를 남기고 다른 사람은 안 읽음으로 돌린다. 상태는 그대로 둔다.
      const who = qaWho(op.who);
      const index = thread.messages.findIndex(m => !m.system);
      const first = thread.messages[index];
      if (!who || !first) return { error: "invalid edit" };
      if (first.who !== who) return { error: "only the author can edit" };
      const title = cleanText(op.title, QA_LIMITS.title);
      const cat1 = cleanText(op.cat1, QA_LIMITS.category);
      const edited = qaNormalizeMessage({ who, text: op.text, images: op.images, at: first.at }, now);
      if (!title || !cat1 || !edited) return { error: "invalid edit" };
      const same = title === thread.title
        && cat1 === thread.cat1
        && edited.text === first.text
        && edited.images.join("\n") === first.images.join("\n");
      if (!same) {
        if (thread.messages.length >= QA_LIMITS.messages) return { error: "thread is full", status: 507 };
        if (cat1 !== thread.cat1) thread.cat2 = "";
        thread.title = title;
        thread.cat1 = cat1;
        thread.messages[index] = { ...first, text: edited.text, images: edited.images, editedAt: now };
        thread.editedAt = now;
        thread.messages.push({ system: true, at: now, text: `— ${who}님이 질문을 수정 · ${qaFormatSysDate(now)}` });
        const read = {};
        for (const name of Object.keys(thread.read)) read[name] = false;
        read[who] = true;
        thread.read = read;
        changed = true;
      }
    } else {
      const who = qaWho(op.who);
      if (!who) return { error: "invalid user" };
      if (thread.read[who] !== true) {
        thread.read[who] = true;
        changed = true;
      }
    }

    if (!changed) return { thread, revision: loaded.rev, unchanged: true };
    thread.updatedAt = now;
    const results = await env.DB.batch([
      qaBumpRoom(env, room, now),
      env.DB.prepare(
        `UPDATE qa_threads
         SET payload = ?, updated_at = ?, rev = (SELECT revision FROM qa_rooms WHERE room = ?)
         WHERE room = ? AND id = ? AND rev = ?`
      ).bind(JSON.stringify(thread), now, room, room, threadId, loaded.rev),
    ]);
    if (results[1]?.meta?.changes) {
      const saved = await qaLoadThread(env, room, threadId);
      return { thread: saved?.thread || thread, revision: saved?.rev || 0 };
    }
    // 다른 사람이 같은 질문을 동시에 고쳤다 → 다시 읽어서 재적용
  }
  return { error: "conflict, retry", status: 409 };
}
