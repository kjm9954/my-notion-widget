// store.js — 모든 위젯이 공유하는 저장소 계층
// 위젯은 이 파일의 함수만 부른다. 직접 fetch/localStorage 하지 않는다.

const API = "https://notion-widget.wldnjsdkk.workers.dev";
// Opt in only for the new suite; legacy widgets keep their polling policy.
const COALESCE_READS = document.currentScript?.hasAttribute('data-store-coalesce') === true;
const SHARED_READ_INTERVAL_MS = 120000;
const GOALS_READ_INTERVAL_MS = 300000;
const WIDGET_LAYOUT_CACHE_MS = 600000;
const WIDGET_LAYOUT_PATH = '/api/widget-layout';
const QUARTER_GOALS_STATE_PATH = "/api/quarter-goals/state";
const QUARTER_GOALS_PATCH_PATH = "/api/quarter-goals/patch";
const MEETING_NOTES_ALL_PATH = "/api/meeting-notes/all";
const MEETING_NOTES_REVISION_PATH = "/api/meeting-notes/revision";
// New independent sets opt in. Never inherit or publish a legacy instance key.
const ISOLATED_INSTANCE = document.currentScript?.hasAttribute('data-store-isolated') === true
  || new URLSearchParams(window.location.search || '').get('isolated') === '1';
const INSTANCE_RE = /^w_[A-Za-z0-9_-]{24,176}$/;
const INSTANCE_STORAGE_KEY = "notion-widget-instance-v1";
const INSTANCE_DISCOVERY_CHANNEL = "notion-widget-instance-discovery-v1";
const WORKLOG_INSTANCE_CACHE_PATH = "/__notion-widget-worklog-instance-v1__";

function readWidgetInstanceId() {
  try {
    const search = new URLSearchParams(window.location.search || "");
    const hash = new URLSearchParams((window.location.hash || "").replace(/^#/, ""));
    return search.get("w") || hash.get("w") || "";
  } catch (_) {
    return "";
  }
}

function readWorklogInstanceId() {
  try {
    const search = new URLSearchParams(window.location.search || "");
    const hash = new URLSearchParams((window.location.hash || "").replace(/^#/, ""));
    return search.get("worklog_w") || hash.get("worklog_w") || "";
  } catch (_) {
    return "";
  }
}

function readStoredWidgetInstanceId() {
  if (ISOLATED_INSTANCE) return "";
  try {
    const value = window.localStorage?.getItem(INSTANCE_STORAGE_KEY) || "";
    return INSTANCE_RE.test(value) ? value : "";
  } catch (_) {
    return "";
  }
}

function rememberWidgetInstanceId(value) {
  if (ISOLATED_INSTANCE) return;
  if (!INSTANCE_RE.test(String(value || ""))) return;
  try { window.localStorage?.setItem(INSTANCE_STORAGE_KEY, value); } catch (_) {}
}

const URL_INSTANCE_ID = readWidgetInstanceId();
const URL_WORKLOG_INSTANCE_ID = readWorklogInstanceId();
const RAW_INSTANCE_ID = URL_INSTANCE_ID || readStoredWidgetInstanceId();
const WIDGET_INSTANCE_ID = INSTANCE_RE.test(RAW_INSTANCE_ID) ? RAW_INSTANCE_ID : "";
const STORE_CHANNEL = `notion-widget-store-v1:${WIDGET_INSTANCE_ID || "legacy"}`;
const STORE_CACHE = "notion-widget-store-cache-v1";
const SERVER_STATUS_CHANNEL = "notion-widget-server-status-v1";
const SERVER_BACKOFF_CACHE_PATH = "/__notion-widget-server-backoff-v1__";
const CACHE_WAIT_MS = 180;
const MIN_WATCH_INTERVAL_MS = 60000;
const READING_SYNC_INTERVAL_MS = 60000;
const storeListeners = new Set();
const memoryCache = new Map();
const memoryCacheTimes = new Map();
const inFlightGets = new Map();
let storeChannel = null;
let instanceDiscoveryChannel = null;
let serverStatusChannel = null;
let serverBackoffUntil = 0;
let serverBackoffDaily = false;
let serverBackoffLoaded = false;
let errorIndicatorTimer = 0;
let lastStoreErrorAt = 0;
let lastStoreErrorText = "";

function isWorklogWidgetPath() {
  try { return /\/Worklog\//i.test(new URL(window.location.href).pathname); }
  catch (_) { return false; }
}

function worklogInstanceCacheUrl() {
  try { return new URL(WORKLOG_INSTANCE_CACHE_PATH, window.location.href).toString(); }
  catch (_) { return `${API}${WORKLOG_INSTANCE_CACHE_PATH}`; }
}

function serverBackoffCacheUrl() {
  try { return new URL(SERVER_BACKOFF_CACHE_PATH, window.location.href).toString(); }
  catch (_) { return `${API}${SERVER_BACKOFF_CACHE_PATH}`; }
}

function nextWorkerQuotaResetAt(now = Date.now()) {
  const current = new Date(now);
  return Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate() + 1, 0, 0, 5);
}

function createServerBackoffError(until, dailyLimit = false) {
  const error = new Error(dailyLimit
    ? "서버 하루 사용 한도 초과 · 오전 9시 자동 재시도"
    : "서버 요청이 많아 잠시 후 자동 재시도");
  error.serverBackoff = true;
  error.dailyLimit = dailyLimit;
  error.retryAt = until;
  return error;
}

async function readServerBackoff() {
  if (serverBackoffUntil > Date.now()) return serverBackoffUntil;
  serverBackoffUntil = 0;
  serverBackoffDaily = false;
  if (!("caches" in window)) return 0;
  serverBackoffLoaded = true;
  try {
    const response = await (await caches.open(STORE_CACHE)).match(serverBackoffCacheUrl());
    const raw = response ? await response.text() : "";
    let saved = null;
    try { saved = JSON.parse(raw); } catch (_) { saved = { until:Number(raw), dailyLimit:false }; }
    const until = Number(saved?.until) || 0;
    if (until > Date.now()) {
      serverBackoffUntil = until;
      serverBackoffDaily = saved?.dailyLimit === true;
      return until;
    }
  } catch (_) {}
  return 0;
}

function persistServerBackoff(until, dailyLimit = false) {
  if (!("caches" in window)) return;
  const url = serverBackoffCacheUrl();
  void caches.open(STORE_CACHE).then(cache => {
    if (until > Date.now()) {
      return cache.put(url, new Response(JSON.stringify({ until, dailyLimit }), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }));
    }
    return cache.delete(url);
  }).catch(() => {});
}

function rememberServerBackoff(until, options = {}) {
  const next = Number(until) || 0;
  if (next <= Date.now()) return;
  serverBackoffUntil = Math.max(serverBackoffUntil, next);
  serverBackoffDaily = serverBackoffDaily || options.dailyLimit === true;
  serverBackoffLoaded = true;
  persistServerBackoff(serverBackoffUntil, serverBackoffDaily);
  if (options.announce !== false) {
    try { serverStatusChannel?.postMessage({ type:"backoff", until:serverBackoffUntil, dailyLimit:serverBackoffDaily }); } catch (_) {}
  }
}

function clearServerBackoff(options = {}) {
  // A successful request already in flight must not cancel another tab's quota pause.
  if (serverBackoffUntil > Date.now()) return;
  if (!serverBackoffUntil && serverBackoffLoaded) return;
  serverBackoffUntil = 0;
  serverBackoffDaily = false;
  serverBackoffLoaded = true;
  persistServerBackoff(0);
  if (options.announce !== false) {
    try { serverStatusChannel?.postMessage({ type:"backoff-clear" }); } catch (_) {}
  }
}

function retryAfterAt(response) {
  const raw = response?.headers?.get?.("Retry-After") || "";
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return Date.now() + seconds * 1000;
  const absolute = Date.parse(raw);
  return Number.isFinite(absolute) ? absolute : 0;
}

async function parseApiResponse(response) {
  const raw = await response.text();
  let data = null;
  try { data = JSON.parse(raw); } catch (_) {}
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.error || raw.trim() || `요청 실패 (${response.status})`);
    error.status = response.status;
    error.responseText = raw;
    error.retryAfter = retryAfterAt(response);
    throw error;
  }
  return data;
}

function applyServerBackoff(error) {
  const detail = `${error?.message || ""} ${error?.responseText || ""}`;
  const dailyLimit = /\b1027\b/.test(detail)
    || /D1_ERROR:.*exceeded D1's free tier daily row (?:read|write) limit/i.test(detail);
  if (error?.status !== 429 && !dailyLimit) return false;
  const until = dailyLimit
    ? nextWorkerQuotaResetAt()
    : Math.max(Number(error?.retryAfter) || 0, Date.now() + MIN_WATCH_INTERVAL_MS);
  error.serverBackoff = true;
  error.dailyLimit = dailyLimit;
  error.retryAt = until;
  rememberServerBackoff(until, { dailyLimit });
  return true;
}

async function readCachedWorklogInstanceId() {
  if (ISOLATED_INSTANCE) return "";
  if (!("caches" in window)) return "";
  try {
    const response = await (await caches.open(STORE_CACHE)).match(worklogInstanceCacheUrl());
    const value = response ? await response.text() : "";
    return INSTANCE_RE.test(value) ? value : "";
  } catch (_) {
    return "";
  }
}

function rememberCachedWorklogInstanceId(value) {
  if (ISOLATED_INSTANCE) return;
  const instanceId = String(value || "");
  if (!INSTANCE_RE.test(instanceId) || !("caches" in window)) return;
  void caches.open(STORE_CACHE).then(cache => cache.put(worklogInstanceCacheUrl(), new Response(instanceId, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  }))).catch(() => {});
}

if (!ISOLATED_INSTANCE && INSTANCE_RE.test(URL_INSTANCE_ID)) {
  if (isWorklogWidgetPath()) {
    rememberCachedWorklogInstanceId(URL_INSTANCE_ID);
    try {
      if (window.localStorage?.getItem(INSTANCE_STORAGE_KEY) === URL_INSTANCE_ID) {
        window.localStorage.removeItem(INSTANCE_STORAGE_KEY);
      }
    } catch (_) {}
  } else {
    rememberWidgetInstanceId(URL_INSTANCE_ID);
  }
}
if (INSTANCE_RE.test(URL_WORKLOG_INSTANCE_ID)) rememberCachedWorklogInstanceId(URL_WORKLOG_INSTANCE_ID);

function instanceContextKey() {
  try {
    if (!document.referrer) return "";
    const referrer = new URL(document.referrer);
    return `${referrer.origin}${referrer.pathname}${referrer.search}`;
  } catch (_) {
    return "";
  }
}

function adoptDiscoveredInstance(value) {
  if (ISOLATED_INSTANCE) return;
  const instanceId = String(value || "");
  if (URL_INSTANCE_ID || WIDGET_INSTANCE_ID || !INSTANCE_RE.test(instanceId)) return;
  rememberWidgetInstanceId(instanceId);
  try {
    const next = new URL(window.location.href);
    next.searchParams.set("w", instanceId);
    window.location.replace(next.toString());
  } catch (_) {
    try { window.location.reload(); } catch (_) {}
  }
}

function announceWidgetInstance(type = "instance") {
  if (ISOLATED_INSTANCE) return;
  if (!instanceDiscoveryChannel || isWorklogWidgetPath()) return;
  const context = instanceContextKey();
  if (!context) return;
  try {
    instanceDiscoveryChannel.postMessage({ type, context, instanceId: WIDGET_INSTANCE_ID || "" });
  } catch (_) {}
}

try {
  if (!ISOLATED_INSTANCE) {
    instanceDiscoveryChannel = new BroadcastChannel(INSTANCE_DISCOVERY_CHANNEL);
    instanceDiscoveryChannel.addEventListener("message", event => {
      const message = event?.data || {};
      const context = instanceContextKey();
      if (!context || message.context !== context) return;
      if (message.type === "request-instance") {
        if (WIDGET_INSTANCE_ID) announceWidgetInstance();
        return;
      }
      if (message.type === "instance") adoptDiscoveredInstance(message.instanceId);
    });
    if (WIDGET_INSTANCE_ID) announceWidgetInstance();
    else announceWidgetInstance("request-instance");
  }
} catch (_) {}

window.addEventListener("storage", event => {
  if (event.key !== INSTANCE_STORAGE_KEY) return;
  adoptDiscoveredInstance(event.newValue);
});

function showStoreError(error) {
  if (typeof document === "undefined" || !document.body) return;
  const detail = String(error?.message || error || "");
  const message = error?.dailyLimit
    ? "서버 하루 사용 한도 초과 · 오전 9시 자동 재시도"
    : error?.serverBackoff
      ? "서버 요청이 많아 잠시 후 자동 재시도"
      : error?.serverUpgradeNeeded || /인스턴스/.test(detail)
        ? detail
        : "서버 연결 실패 · 다시 시도 중";
  const now = Date.now();
  if (message === lastStoreErrorText && now - lastStoreErrorAt < MIN_WATCH_INTERVAL_MS) return;
  lastStoreErrorText = message;
  lastStoreErrorAt = now;
  let indicator = document.querySelector("[data-store-error-indicator]");
  if (!indicator) {
    indicator = document.createElement("div");
    indicator.dataset.storeErrorIndicator = "";
    indicator.setAttribute("role", "status");
    indicator.setAttribute("aria-live", "polite");
    Object.assign(indicator.style, {
      position: "fixed",
      left: "50%",
      bottom: "8px",
      zIndex: "2147483647",
      maxWidth: "calc(100% - 24px)",
      transform: "translateX(-50%)",
      padding: "5px 9px",
      border: "1px solid #d9e6ec",
      borderRadius: "999px",
      background: "rgba(255,255,255,.96)",
      color: "#607984",
      boxShadow: "0 4px 14px rgba(29,56,68,.10)",
      font: "700 10px/1.35 system-ui, sans-serif",
      whiteSpace: "nowrap",
      pointerEvents: "none",
    });
    document.body.appendChild(indicator);
  }
  indicator.textContent = message;
  clearTimeout(errorIndicatorTimer);
  errorIndicatorTimer = setTimeout(() => indicator?.remove(), 5000);
}

function clearStoreError() {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
  clearTimeout(errorIndicatorTimer);
  errorIndicatorTimer = 0;
  document.querySelector("[data-store-error-indicator]")?.remove();
}

function notifyStoreListeners(change) {
  storeListeners.forEach(listener => listener(change));
}

try {
  storeChannel = new BroadcastChannel(STORE_CHANNEL);
  storeChannel.addEventListener("message", event => {
    // The shared cache was committed before this notification. Drop stale memory
    // copies, not shared data; the receiving iframe can render without a GET.
    memoryCache.clear();
    memoryCacheTimes.clear();
    notifyStoreListeners(event?.data);
  });
} catch (_) {}

try {
  serverStatusChannel = new BroadcastChannel(SERVER_STATUS_CHANNEL);
  serverStatusChannel.addEventListener("message", event => {
    const message = event?.data || {};
    if (message.type === "backoff") {
      rememberServerBackoff(message.until, { announce:false, dailyLimit:message.dailyLimit === true });
      notifyStoreListeners({ type:"backoff" });
    }
    if (message.type === "backoff-clear") clearServerBackoff({ announce:false });
  });
} catch (_) {}

function announceChange(path) {
  notifyStoreListeners({ type:"changed", path });
  try { storeChannel?.postMessage({ type: "changed", path, at: Date.now() }); } catch (_) {}
}

function watch(callback, interval = MIN_WATCH_INTERVAL_MS, options = {}) {
  const allowWhileEditing = options?.allowWhileEditing === true;
  let running = false;
  let queued = false;
  const run = change => {
    if (document.hidden) return;
    if (serverBackoffUntil > Date.now() && options.allowCached !== true) return;
    if (change?.path && options.paths && !options.paths.some(path => change.path.startsWith(path))) return;
    const active = document.activeElement;
    if (!allowWhileEditing && active && (active.matches("input, textarea, select") || active.isContentEditable)) return;
    if (running) { queued = true; return; }
    running = true;
    Promise.resolve(callback()).catch(() => {}).finally(() => {
      running = false;
      if (queued) { queued = false; run(); }
    });
  };
  storeListeners.add(run);
  const timer = setInterval(run, Math.max(MIN_WATCH_INTERVAL_MS, Number(interval) || MIN_WATCH_INTERVAL_MS,
    COALESCE_READS ? SHARED_READ_INTERVAL_MS : 0));
  const initialTimer = options?.initial === false ? null : setTimeout(run, 0);
  const onVisible = () => { if (!document.hidden) run(); };
  const onPageHide = event => { if (!event.persisted) stop(); };
  window.addEventListener("focus", run);
  window.addEventListener("online", run);
  window.addEventListener("pageshow", run);
  window.addEventListener("pagehide", onPageHide);
  document.addEventListener("visibilitychange", onVisible);
  const stop = () => {
    clearInterval(timer);
    clearTimeout(initialTimer);
    storeListeners.delete(run);
    window.removeEventListener("focus", run);
    window.removeEventListener("online", run);
    window.removeEventListener("pageshow", run);
    window.removeEventListener("pagehide", onPageHide);
    document.removeEventListener("visibilitychange", onVisible);
  };
  return stop;
}

// 공통 요청 헬퍼
function apiUrl(path, includeInstance = true, instanceId = WIDGET_INSTANCE_ID) {
  if (ISOLATED_INSTANCE && includeInstance && (!WIDGET_INSTANCE_ID || instanceId !== WIDGET_INSTANCE_ID)) {
    const error = new Error("새 위젯 세트의 인스턴스 키가 포함된 주소로 열어 주세요.");
    showStoreError(error);
    throw error;
  }
  if (RAW_INSTANCE_ID && !WIDGET_INSTANCE_ID) throw new Error("올바르지 않은 위젯 인스턴스 주소입니다.");
  if (instanceId && !INSTANCE_RE.test(instanceId)) throw new Error("올바르지 않은 위젯 인스턴스 주소입니다.");
  const url = new URL(API + path);
  if (includeInstance && instanceId) url.searchParams.set("w", instanceId);
  return url.toString();
}

function parseCached(serialized) {
  try {
    const data = JSON.parse(serialized);
    return data && data.ok ? data : null;
  } catch (_) {
    return null;
  }
}

function cloneData(data) {
  if (typeof structuredClone === "function") return structuredClone(data);
  return JSON.parse(JSON.stringify(data));
}

async function readCached(url, shared = false) {
  const inMemory = memoryCache.get(url);
  if (inMemory && !shared) {
    const data = parseCached(inMemory);
    if (data) return { data, serialized: inMemory, validatedAt:memoryCacheTimes.get(url) || 0 };
    memoryCache.delete(url);
  }

  if (!("caches" in window)) return shared ? readCached(url) : null;
  try {
    const cache = await caches.open(STORE_CACHE);
    const response = await cache.match(url);
    if (!response) return inMemory ? { data:parseCached(inMemory), serialized:inMemory, validatedAt:memoryCacheTimes.get(url) || 0 } : null;
    const serialized = await response.text();
    const data = parseCached(serialized);
    if (!data) {
      await cache.delete(url);
      return null;
    }
    memoryCache.set(url, serialized);
    const validatedAt = Number(response.headers.get("X-Store-Validated-At")) || 0;
    memoryCacheTimes.set(url, validatedAt);
    return { data, serialized, validatedAt };
  } catch (_) {
    return inMemory ? { data:parseCached(inMemory), serialized:inMemory, validatedAt:memoryCacheTimes.get(url) || 0 } : null;
  }
}

async function writeCached(url, data, serialized = JSON.stringify(data), validatedAt = Date.now()) {
  memoryCache.set(url, serialized);
  memoryCacheTimes.set(url, validatedAt);
  if (!("caches" in window)) return;
  await caches.open(STORE_CACHE).then(cache => cache.put(url, new Response(serialized, {
    headers: { "Content-Type": "application/json; charset=utf-8", "X-Store-Validated-At":String(validatedAt) },
  }))).catch(() => {});
}

function comparablePayload(path, serialized) {
  if (!path.startsWith("/api/reading/library")) return serialized;
  try {
    const response = JSON.parse(serialized);
    return JSON.stringify([
      Array.isArray(response?.data?.books) ? response.data.books : [],
      Array.isArray(response?.data?.quotes) ? response.data.quotes : [],
    ]);
  } catch (_) {
    return serialized;
  }
}

async function deleteCachedUrl(url) {
  memoryCache.delete(url);
  memoryCacheTimes.delete(url);
  inFlightGets.delete(url);
  if (!("caches" in window)) return;
  try { await (await caches.open(STORE_CACHE)).delete(url); } catch (_) {}
}

function invalidateApiGet(path) {
  return deleteCachedUrl(apiUrl(path));
}

function sharedReadAge(path) {
  if (!COALESCE_READS) return 0;
  if (path === "/api/weekly-goals/state") return GOALS_READ_INTERVAL_MS;
  if (path.startsWith(QUARTER_GOALS_STATE_PATH + "?")) return SHARED_READ_INTERVAL_MS;
  if (path === MEETING_NOTES_ALL_PATH) return SHARED_READ_INTERVAL_MS;
  return ["/api/worklog/state", "/api/notes/state"].includes(path) ? SHARED_READ_INTERVAL_MS : 0;
}

function withReadLock(url, callback) {
  const locks = window.navigator?.locks;
  if (!locks) return callback();
  let entered = false;
  return locks.request(`notion-widget-read:${url}`, () => { entered = true; return callback(); }).catch(error => {
    // Some embedded/private contexts expose the API but deny access. Never retry
    // a failed callback (especially a POST); only fall back before it has started.
    if (!entered && ["SecurityError", "NotAllowedError", "InvalidStateError"].includes(error?.name)) return callback();
    throw error;
  });
}

function isRecentCache(path, cached) {
  const age = Date.now() - (cached?.validatedAt || 0);
  const offset = path === "/api/worklog/state" ? 6 * 60 * 60 * 1000 : 0;
  return cached?.data?.cached !== true && cached?.validatedAt > 0 && age >= 0 && age < sharedReadAge(path)
    && todayStr(new Date(cached.validatedAt - offset)) === todayStr(new Date(Date.now() - offset));
}

// 업무일지를 어느 위젯이 읽는지 서버 기록(worklog-read)에서 구분한다. 페이지 주소의 ?w= 키는 빼고
// 파일 경로만 Referer로 보낸다. 서버로 가는 요청 수와 간격은 그대로다.
function readOptions(url) {
  const options = { cache:"no-store" };
  try {
    const page = new URL(window.location.href);
    if (!/^https?:$/.test(page.protocol) || !new URL(url).pathname.startsWith("/api/worklog/")) return options;
    return { ...options, referrer:page.origin + page.pathname, referrerPolicy:"no-referrer-when-downgrade" };
  } catch (_) { return options; }
}

async function fetchSharedRead(url) {
  // A stalled read must release the lock so a later retry/write can proceed.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try { return await parseApiResponse(await fetch(url, { ...readOptions(url), signal:controller.signal })); }
  finally { clearTimeout(timer); }
}

async function assertServerAvailable() {
  const until = await readServerBackoff();
  if (until > Date.now()) {
    const error = createServerBackoffError(until, serverBackoffDaily);
    error.silent = true;
    throw error;
  }
}

function rejectQuotaSnapshot(cached) {
  if (!cached) return;
  const until = nextWorkerQuotaResetAt();
  rememberServerBackoff(until, { dailyLimit:true });
  throw createServerBackoffError(until, true);
}

function requestFresh(path, url, cachedPromise, options = {}) {
  if (inFlightGets.has(url)) return inFlightGets.get(url);

  const perform = async () => {
    try {
      await assertServerAvailable();
      const shared = sharedReadAge(path) > 0;
      const read = address => shared ? fetchSharedRead(address) : fetch(address, readOptions(address)).then(parseApiResponse);
      const cached = shared ? await readCached(url, true) : await cachedPromise;
      if (shared && isRecentCache(path, cached)) return cached.data;
      let data;
      // Reuse the existing revision endpoint: unchanged tasks need no full scan.
      if (shared && path === "/api/worklog/state" && cached?.data?.cached !== true && cached?.data?.data?.lastRollDay) {
        const revisionUrl = new URL(url);
        revisionUrl.pathname = "/api/worklog/revision";
        const revision = (await read(revisionUrl.toString())).data;
        rejectQuotaSnapshot(revision?.cached === true);
        const state = cached.data.data;
        if (Number(revision?.revision) === Number(state.revision) && revision?.day === state.lastRollDay) data = cached.data;
      }
      // 면담 기록: revision이 같으면 저장해 둔 전체 목록을 그대로 쓴다(전체 목록은 바뀐 때만 읽음).
      if (shared && path === MEETING_NOTES_ALL_PATH && Number.isInteger(cached?.data?.data?.revision)) {
        const revisionUrl = new URL(url);
        revisionUrl.pathname = MEETING_NOTES_REVISION_PATH;
        const revision = (await read(revisionUrl.toString())).data;
        if (Number(revision?.revision) === cached.data.data.revision) data = cached.data;
      }
      if (!data) data = await read(url);
      if (shared && path === "/api/worklog/state" && data.cached === true) {
        // A server snapshot is usable for display, never proof of a fresh read.
        // Prefer the last locally confirmed result; retain the server fallback
        // only when this instance has no local data yet (unknown confirmation time).
        if (!cached) await writeCached(url, data, JSON.stringify(data), 0);
        rejectQuotaSnapshot(true);
      }
      const serialized = JSON.stringify(data);
      const changed = Boolean(cached && comparablePayload(path, cached.serialized) !== comparablePayload(path, serialized));
      await writeCached(url, data, serialized);
      clearServerBackoff();
      clearStoreError();
      if (changed) announceChange(path);
      return data;
    } catch (error) {
      // Publish the pause before releasing the cross-widget lock.
      if (!error?.silent) applyServerBackoff(error);
      throw error;
    }
  };
  const request = Promise.resolve().then(() => sharedReadAge(path) ? withReadLock(url, perform) : perform()).catch(async error => {
    const cached = sharedReadAge(path) ? await readCached(url, true) : await cachedPromise;
    // Opt-in screens can explicitly render a last-known result while retaining
    // the error. Never turn authentication/key failures into a cached success.
    if (sharedReadAge(path) && cached?.data?.data !== undefined
        && (!error.status || error.status >= 500 || error.status === 429 || error.serverBackoff)) {
      Object.defineProperty(error, "cachedData", { value:cloneData(cached.data.data), configurable:true });
      error.cachedAt = cached.validatedAt || 0;
    }
    if (!error?.silent || error.dailyLimit) {
      if ((!cached || error.dailyLimit) && options.reportError !== false) showStoreError(error);
    }
    throw error;
  }).finally(() => {
    inFlightGets.delete(url);
  });

  inFlightGets.set(url, request);
  return request;
}

async function apiGet(path, instanceId = WIDGET_INSTANCE_ID) {
  const url = apiUrl(path, true, instanceId);
  const cachedPromise = readCached(url);
  const freshPromise = requestFresh(path, url, cachedPromise);
  const cached = await cachedPromise;

  if (!cached) return cloneData(await freshPromise);

  const result = await Promise.race([
    freshPromise.then(data => ({ type: "fresh", data }), error => ({ type: "error", error })),
    new Promise(resolve => setTimeout(() => resolve({ type: "cached" }), CACHE_WAIT_MS)),
  ]);

  if (result.type === "fresh") return cloneData(result.data);
  return cloneData(cached.data);
}
async function apiGetFresh(path, instanceId = WIDGET_INSTANCE_ID, options = {}) {
  const url = apiUrl(path, true, instanceId);
  const cachedPromise = readCached(url);
  return cloneData(await requestFresh(path, url, cachedPromise, options));
}
async function apiPost(path, body, includeInstance = true, instanceId = WIDGET_INSTANCE_ID) {
  const url = apiUrl(path, includeInstance, instanceId);
  const statePath = path.startsWith("/api/worklog/") ? "/api/worklog/state"
    : path.startsWith("/api/notes/") ? "/api/notes/state"
      : path === "/api/weekly-goals/state" ? path
        : path === QUARTER_GOALS_PATCH_PATH ? quarterGoalsStatePath(body?.mode, body?.quarter) : null;
  const stateUrl = statePath ? apiUrl(statePath, includeInstance, instanceId) : null;
  const perform = async () => {
    try {
      const until = await readServerBackoff();
      if (until > Date.now()) {
        throw createServerBackoffError(until, serverBackoffDaily);
      }
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await parseApiResponse(res);
      clearServerBackoff();
      if (stateUrl) {
        if (data.data !== undefined) await writeCached(stateUrl, data);
        else await deleteCachedUrl(stateUrl);
      } else if (path.endsWith("/state") && data.data !== undefined) await writeCached(url, data);
      if (path.startsWith("/api/reading/") && path !== "/api/reading/library") {
        await Promise.all([
          invalidateApiGet("/api/reading/library"),
          invalidateApiGet("/api/reading/library?fresh=1"),
        ]);
      }
      clearStoreError();
      return data;
    } catch (error) {
      if (path === "/api/notes/patch" && error.status === 200 && /notion-widget API 서버/.test(error.responseText || "")) {
        error.serverUpgradeNeeded = true;
        error.message = "메모 저장 기능을 사용하려면 서버 업데이트가 필요합니다.";
      }
      applyServerBackoff(error);
      showStoreError(error);
      throw error;
    }
  };
  const data = await (stateUrl ? withReadLock(stateUrl, perform) : perform());
  announceChange(path);
  return data;
}

async function createWidgetInstance() {
  return (await apiPost("/api/instance/create", {}, false)).data;
}

function getWidgetInstanceId() {
  return WIDGET_INSTANCE_ID || null;
}

// ───────── 하루 경계 (자정 기준) ─────────
function todayStr(d = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}
function isToday(iso) {
  if (!iso) return false;
  return todayStr(new Date(iso)) === todayStr();
}

// ───────── 일기 ─────────
async function saveDiary(diary) {
  return apiPost("/api/diary/save", diary);
}
async function loadDiary(date) {
  return (await apiGet(`/api/diary/get?date=${encodeURIComponent(date)}`)).data;
}
async function loadDiaryRange(start, end) {
  return (await apiGet(`/api/diary/range?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`)).data;
}
async function getWrittenDates() {
  return (await apiGet("/api/diary/dates")).data;
}
async function deleteDiary(date) {
  return apiPost("/api/diary/delete", { date });
}

// ───────── 감정 단어 ─────────
async function loadMoodWords() {
  return (await apiGet("/api/settings/mood-words")).data;
}
async function saveMoodWords(words) {
  return apiPost("/api/settings/mood-words", { words });
}

// ───────── 성장 스탯 · 독서 기록 ─────────
async function loadStatsSettings() {
  return (await apiGet("/api/stats/settings")).data;
}
async function saveStatsSettings(settings) {
  return (await apiPost("/api/stats/settings", settings)).data;
}
async function loadReadingNotesState() {
  return (await apiGet("/api/reading-notes/state")).data;
}
async function saveReadingNotesState(state) {
  return (await apiPost("/api/reading-notes/state", state)).data;
}
async function addReadingNotes(date, count) {
  return (await apiPost("/api/reading-notes/add", { date, count })).data;
}
async function loadReadingLibrary(options = {}) {
  const path = options?.fresh === true ? "/api/reading/library?fresh=1" : "/api/reading/library";
  return (await apiGet(path)).data;
}
function readingLibrarySignature(state) {
  return JSON.stringify([
    Array.isArray(state?.books) ? state.books : [],
    Array.isArray(state?.quotes) ? state.quotes : [],
  ]);
}
function watchReadingLibrary(callback, options = {}) {
  let renderedSignature = null;
  const onError = typeof options?.onError === "function" ? options.onError : null;
  return watch(async () => {
    try {
      const state = await loadReadingLibrary();
      const nextSignature = readingLibrarySignature(state);
      if (nextSignature === renderedSignature) return;
      await callback(state);
      renderedSignature = nextSignature;
    } catch (error) {
      if (onError) onError(error);
      else throw error;
    }
  }, options?.interval ?? READING_SYNC_INTERVAL_MS, {
    allowWhileEditing: options?.allowWhileEditing === true,
  });
}
async function createReadingBook(book) {
  return (await apiPost("/api/reading/books/create", book)).data;
}
async function updateReadingBook(id, patch) {
  return (await apiPost("/api/reading/books/update", { id, patch })).data;
}
async function createReadingQuotes(bookId, quotes, options = {}) {
  return (await apiPost("/api/reading/quotes/create", {
    bookId,
    quotes,
    date: options?.date,
    pageRead: options?.pageRead,
  })).data;
}
async function updateReadingQuote(id, patch, original = {}) {
  return (await apiPost("/api/reading/quotes/update", { id, patch, original })).data;
}
async function deleteReadingQuote(id, original = {}) {
  return apiPost("/api/reading/quotes/delete", { id, original });
}

// ───────── 생각 ─────────
async function loadThoughtState() {
  return (await apiGet("/api/thoughts/state")).data;
}
async function saveThoughtState(state) {
  return (await apiPost("/api/thoughts/state", state)).data;
}
async function addThought(content, category) {
  const body = content && typeof content === "object" ? content : { content, category };
  return apiPost("/api/thoughts/add", body);
}
async function loadThoughts(filter = {}) {
  const q = new URLSearchParams();
  if (filter.category) q.set("category", filter.category);
  if (filter.keyword) q.set("keyword", filter.keyword);
  const qs = q.toString();
  return (await apiGet(`/api/thoughts/list${qs ? "?" + qs : ""}`)).data;
}
async function updateThought(id, patch) {
  return apiPost("/api/thoughts/update", { id, ...patch });
}
async function deleteThought(id) {
  return apiPost("/api/thoughts/delete", { id });
}

// ───────── 목표 ─────────
async function loadGoalState() {
  return (await apiGet("/api/goals/state")).data;
}
async function saveGoalState(state) {
  return (await apiPost("/api/goals/state", state)).data;
}
async function addGoal(title, scope, parentId) {
  return apiPost("/api/goals/add", { title, scope, parentId });
}
async function loadGoals(scope) {
  const qs = scope ? `?scope=${encodeURIComponent(scope)}` : "";
  return (await apiGet(`/api/goals/list${qs}`)).data;
}
async function toggleGoalDone(id) {
  return apiPost("/api/goals/toggle", { id });
}
async function updateGoal(id, patch) {
  return apiPost("/api/goals/update", { id, ...patch });
}
async function deleteGoal(id, cascade = false) {
  return apiPost("/api/goals/delete", { id, cascade });
}

// ───────── 에너지 나침반 ─────────
async function loadIndexState() {
  return (await apiGet("/api/index/state")).data;
}
async function saveIndexScope(scope) {
  return apiPost("/api/index/scope", { scope });
}
async function addIndexItem(title, scope, parent = null) {
  return apiPost("/api/index/add", { title, scope, parent });
}
async function updateIndexItem(id, patch) {
  return apiPost("/api/index/update", { id, patch });
}
async function deleteIndexItem(id) {
  return apiPost("/api/index/delete", { id });
}

// ───────── 업무일지 ─────────
async function resolveWorklogInstanceId() {
  if (ISOLATED_INSTANCE) return WIDGET_INSTANCE_ID;
  if (URL_WORKLOG_INSTANCE_ID) {
    if (!INSTANCE_RE.test(URL_WORKLOG_INSTANCE_ID)) throw new Error("올바르지 않은 업무일지 연결 주소입니다.");
    return URL_WORKLOG_INSTANCE_ID;
  }
  return await readCachedWorklogInstanceId();
}
async function loadWorklogState(options = {}) {
  const instanceId = WIDGET_INSTANCE_ID || await resolveWorklogInstanceId();
  const statePath = "/api/worklog/state";
  if (options?.fresh === true || COALESCE_READS) return (await apiGetFresh(statePath, instanceId)).data;

  const stateUrl = apiUrl(statePath, true, instanceId);
  const cached = await readCached(stateUrl);
  if (!cached) return (await apiGet(statePath, instanceId)).data;

  void refreshWorklogStateIfChanged(instanceId, cached.data?.data).catch(() => {});
  return cloneData(cached.data?.data);
}

async function refreshWorklogStateIfChanged(instanceId, cachedState) {
  const revisionResponse = await apiGetFresh("/api/worklog/revision", instanceId, { reportError:false });
  const serverRevision = Number(revisionResponse?.data?.revision) || 0;
  const serverDay = String(revisionResponse?.data?.day || "");
  const cachedRevision = Number(cachedState?.revision) || 0;
  const cachedDay = String(cachedState?.lastRollDay || "");
  if (serverRevision === cachedRevision && serverDay && serverDay === cachedDay) return;
  await apiGetFresh("/api/worklog/state", instanceId, { reportError:false });
}
async function saveWorklogState(state) {
  const instanceId = WIDGET_INSTANCE_ID || await resolveWorklogInstanceId();
  return (await apiPost("/api/worklog/state", state, true, instanceId)).data;
}
async function patchWorklogState(patch) {
  const instanceId = WIDGET_INSTANCE_ID || await resolveWorklogInstanceId();
  const data = (await apiPost("/api/worklog/patch", patch, true, instanceId)).data;
  return data;
}
async function saveWorklogView(view) {
  const instanceId = WIDGET_INSTANCE_ID || await resolveWorklogInstanceId();
  return (await apiPost("/api/worklog/view", { view }, true, instanceId)).data;
}
async function saveWorklogColumnSplit(mode, value) {
  const instanceId = WIDGET_INSTANCE_ID || await resolveWorklogInstanceId();
  return (await apiPost("/api/worklog/column-split", { mode, value }, true, instanceId)).data;
}

// ───────── 중요 업무 ─────────
async function loadImportantCalendarState() {
  return (await apiGet("/api/important-calendar/state")).data;
}
async function saveImportantCalendarState(state) {
  return (await apiPost("/api/important-calendar/state", state)).data;
}

// ───────── 이번 주 목표 ─────────
async function loadWeeklyGoalsState(options = {}) {
  // Read views need a confirmed response: a cached empty list must not hide an outage.
  // opt-in only; existing goal editors retain their cache/instance behavior.
  if (options?.fresh === true || COALESCE_READS) {
    const instanceId = options.worklogInstance === true
      ? WIDGET_INSTANCE_ID || await resolveWorklogInstanceId() : WIDGET_INSTANCE_ID;
    return (await apiGetFresh("/api/weekly-goals/state", instanceId)).data;
  }
  return (await apiGet("/api/weekly-goals/state")).data;
}
async function saveWeeklyGoalsState(state) {
  return (await apiPost("/api/weekly-goals/state", state)).data;
}

// ───────── 분기 목표 · 습관 점검 ─────────
// 인스턴스 + 업무/일상 + 분기("2026-Q4")마다 한 덩어리. 저장 응답(전체 상태)이 같은 분기 조회 캐시를 바로 갱신한다.
function quarterGoalsStatePath(mode, quarter) {
  return `${QUARTER_GOALS_STATE_PATH}?mode=${encodeURIComponent(mode)}&quarter=${encodeURIComponent(quarter)}`;
}
async function loadQuarterGoals(mode, quarter) {
  return (await apiGetFresh(quarterGoalsStatePath(mode, quarter))).data;
}
async function patchQuarterGoals(mode, quarter, ops) {
  return (await apiPost(QUARTER_GOALS_PATCH_PATH, { mode, quarter, ops })).data;
}

// ───────── 면담 기록 ─────────
// 전체 목록 한 번(바뀐 때만) + 면담 1개 단위 저장. 저장 응답을 공유 캐시에 바로 합쳐 다른 위젯은 다시 읽지 않는다.
async function loadMeetingNotes() {
  return (await apiGetFresh(MEETING_NOTES_ALL_PATH)).data;
}
async function mergeMeetingNotes(revision, change) {
  const url = apiUrl(MEETING_NOTES_ALL_PATH);
  await withReadLock(url, async () => {
    const cached = await readCached(url, true);
    const state = cached?.data?.data;
    if (!state || !Array.isArray(state.notes)) return;
    const notes = change(state.notes.filter(Boolean));
    // 다른 기기 변경이 사이에 있었으면 revision을 올리지 않아 다음 확인 때 전체를 다시 읽는다.
    const next = { revision:Number(revision) === state.revision + 1 ? Number(revision) : state.revision, notes };
    await writeCached(url, { ...cached.data, data:next }, undefined, cached.validatedAt);
  });
  announceChange(MEETING_NOTES_ALL_PATH);
}
async function saveMeetingNote(note, baseRev) {
  const data = (await apiPost("/api/meeting-notes/save", { note, baseRev })).data;
  await mergeMeetingNotes(data.revision, notes => [data.note, ...notes.filter(item => item.id !== data.note.id)]
    .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)));
  return data;
}
async function deleteMeetingNote(id, baseRev) {
  const data = (await apiPost("/api/meeting-notes/delete", { id, baseRev })).data;
  if (data.removed) await mergeMeetingNotes(data.revision, notes => notes.filter(item => item.id !== id));
  return data;
}

// ───────── 메모장 ─────────
async function loadNotesState() {
  if (COALESCE_READS) return (await apiGetFresh("/api/notes/state")).data;
  return (await apiGet("/api/notes/state")).data;
}
async function saveNotesState(state) {
  return (await apiPost("/api/notes/state", state)).data;
}
async function patchNotesState(patch) {
  const data = (await apiPost("/api/notes/patch", patch)).data;
  return data;
}

// Sizes share one bounded read across the six embeds. No polling/watch timer.
function subscribeWidgetLayouts(callback) {
  const listener = change => { if (change?.path === WIDGET_LAYOUT_PATH) callback(); };
  storeListeners.add(listener);
  return () => storeListeners.delete(listener);
}
function widgetLayoutUrl() {
  if (!WIDGET_INSTANCE_ID) throw new Error('크기를 공유하려면 인스턴스 키가 필요합니다.');
  return apiUrl(WIDGET_LAYOUT_PATH);
}
function validateWidgetLayouts(data) {
  if (!data?.layouts || typeof data.layouts !== 'object' || Array.isArray(data.layouts)) throw new Error('크기 설정 서버 응답을 확인하지 못했습니다.');
  return data;
}
async function cachedWidgetLayouts() {
  return cloneData((await readCached(widgetLayoutUrl(), true))?.data?.data || {layouts:{}});
}
async function loadWidgetLayouts() {
  const url = widgetLayoutUrl();
  return withReadLock(url, async () => {
    const cached = await readCached(url, true);
    const age = Date.now() - (cached?.validatedAt || 0);
    if (cached?.validatedAt > 0 && age >= 0 && age < WIDGET_LAYOUT_CACHE_MS) return cloneData(cached.data.data);
    try {
      await assertServerAvailable();
      const retry = await readCached(url + '&local-retry=1', true);
      if (retry?.data?.data?.until > Date.now()) {
        const error = new Error('크기 설정 연결을 잠시 기다리는 중입니다.');
        error.status = retry.data.data.status || 0;
        throw error;
      }
      const result = await fetchSharedRead(url);
      validateWidgetLayouts(result.data);
      await writeCached(url, result);
      await deleteCachedUrl(url + '&local-retry=1');
      announceChange(WIDGET_LAYOUT_PATH);
      return cloneData(result.data);
    } catch (error) {
      applyServerBackoff(error);
      if (!error.serverBackoff) {
        const retry = await readCached(url + '&local-retry=1', true);
        if (!(retry?.data?.data?.until > Date.now())) await writeCached(url + '&local-retry=1', {ok:true,data:{until:Date.now()+60000,status:error.status || 0}});
      }
      if (cached && (!error.status || error.status >= 500 || error.status === 429)) error.cachedData = cloneData(cached.data.data);
      throw error;
    }
  });
}
async function saveWidgetLayout(widget, size, options = {}) {
  const url = widgetLayoutUrl();
  return withReadLock(url, async () => {
    try {
      await assertServerAvailable();
      const cached = await readCached(url, true);
      const previous = cached?.data?.data?.layouts?.[widget];
      if (previous && JSON.stringify(previous.size) === JSON.stringify(size)) return cloneData(previous);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      let result;
      try {
        result = await parseApiResponse(await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({widget,size}), signal:controller.signal, keepalive:options.keepalive === true}));
      } finally { clearTimeout(timeout); }
      if (result.data?.widget !== widget || !result.data?.size || !result.data?.updatedAt) throw new Error('크기 저장 결과를 확인하지 못했습니다.');
      const entry = {size:result.data.size, updatedAt:result.data.updatedAt};
      const layouts = {...(cached?.data?.data?.layouts || {}), [widget]:entry};
      // Saving one widget must not refresh the freshness of the other five.
      await writeCached(url, {ok:true,data:{layouts}}, undefined, cached?.validatedAt || 0);
      announceChange(WIDGET_LAYOUT_PATH);
      return cloneData(entry);
    } catch (error) { applyServerBackoff(error); throw error; }
  });
}

// ───────── 업무 관리 예약 ─────────
async function loadSchedules() {
  return (await apiGet("/api/schedules/list")).data;
}
async function createSchedule(schedule) {
  return (await apiPost("/api/schedules/create", schedule)).data;
}
async function updateSchedule(id, patch) {
  return (await apiPost("/api/schedules/update", { id, ...patch })).data;
}
async function skipScheduleOccurrence(id, skip = true) {
  return (await apiPost("/api/schedules/skip", { id, skip })).data;
}
async function deleteSchedule(id) {
  return apiPost("/api/schedules/delete", { id });
}

// ───────── 계산 (저장 안 함, 호출 시 계산) ─────────
async function getHP() {
  const dates = await getWrittenDates();
  const set = new Set(dates);
  let count = 0;
  for (let i = 0; i < 7; i++) {
    const d = new Date(Date.now() - i * 86400000);
    if (set.has(todayStr(d))) count++;
  }
  return Math.max(20, Math.round((count / 7) * 100));
}
async function getTodayAchievements() {
  const today = todayStr();
  const diary = await loadDiary(today);
  const fromDiary = diary?.achievements || [];
  const goals = await loadGoals();
  const fromGoals = goals
    .filter(g => g.done && isToday(g.completedAt))
    .map(g => g.title);
  return [...fromDiary, ...fromGoals];
}
async function getAchievements() {
  const [diaries, goals] = await Promise.all([
    loadDiaryRange("0000-01-01", "9999-12-31"),
    loadGoals(),
  ]);
  const fromDiary = diaries.flatMap(diary => (Array.isArray(diary.achievements) ? diary.achievements : [])
    .map((text, index) => ({ id: `diary:${diary.date}:${index}:${text}`, date: diary.date, text: String(text || "").trim(), source: "diary" }))
    .filter(item => item.text));
  const fromGoals = goals.filter(goal => goal.done && goal.completedAt).map(goal => ({
    id: `goal:${goal.id}`,
    date: todayStr(new Date(goal.completedAt)),
    text: goal.title,
    source: "goal",
  }));
  return [...fromDiary, ...fromGoals].sort((a, b) => b.date.localeCompare(a.date));
}
async function getMaterials() {
  const all = await loadThoughts();
  return all.filter(t => isToday(t.createdAt));
}
async function getMoodOfDate(date) {
  const diary = await loadDiary(date);
  return diary?.mood || null;
}

// 위젯에서 window.Store.saveDiary(...)처럼 씀
window.Store = {
  loadWidgetLayouts, cachedWidgetLayouts, saveWidgetLayout, subscribeWidgetLayouts,
  READING_SYNC_INTERVAL_MS, MIN_WATCH_INTERVAL_MS,
  createWidgetInstance, getWidgetInstanceId,
  saveDiary, loadDiary, loadDiaryRange, getWrittenDates, deleteDiary,
  loadMoodWords, saveMoodWords,
  loadStatsSettings, saveStatsSettings,
  loadReadingNotesState, saveReadingNotesState, addReadingNotes,
  loadReadingLibrary, watchReadingLibrary, createReadingBook, updateReadingBook,
  createReadingQuotes, updateReadingQuote, deleteReadingQuote,
  loadThoughtState, saveThoughtState, addThought, loadThoughts, updateThought, deleteThought,
  loadGoalState, saveGoalState, addGoal, loadGoals, updateGoal, toggleGoalDone, deleteGoal,
  loadIndexState, saveIndexScope, addIndexItem, updateIndexItem, deleteIndexItem,
  loadWorklogState, saveWorklogState, patchWorklogState, saveWorklogView, saveWorklogColumnSplit,
  loadImportantCalendarState, saveImportantCalendarState,
  loadWeeklyGoalsState, saveWeeklyGoalsState,
  loadNotesState, saveNotesState, patchNotesState,
  loadQuarterGoals, patchQuarterGoals,
  loadMeetingNotes, saveMeetingNote, deleteMeetingNote,
  loadSchedules, createSchedule, updateSchedule, skipScheduleOccurrence, deleteSchedule,
  getHP, getTodayAchievements, getAchievements, getMaterials, getMoodOfDate,
  watch,
};
