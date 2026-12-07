// ② 업무일지: 진행중 / 검토 대기 / 예정 3열 보드 + 완료 줄 + 업무 추가.
// 저장은 기존 Store API(patchWorklogState, 있으면 updateWorklogTaskStatus)만 쓴다.
import { getMode, onModeChange, paintModeToggle, bindModeToggle, watchWorklog, createWorklogController, taskOps,
  toggleTarget, escapeHtml, canHover, staleText, failureText, makeId } from './sky-lime-common.mjs?v=20261207-subs';
import { worklogToday, addDays, daysBetween, dayLabel, tasksForDay, board, statusOf, isDone, goalNumber, goalIdFor,
  categoryOf, categoryValue, categoriesFor, dueInfo, STATUS_LABEL, LANE_ORDER, STATUS_CHOICES, OTHER_CATEGORY,
  MAX_CATEGORIES, isDate, orderedTasks, modeOf, weekdayLabel, subsOf, subCount, subsSupported, subChange, sameSubs,
  cleanSubText, SUB_LIMIT, SUB_TEXT_MAX } from './sky-lime-model.mjs?v=20261207-subs';

const WIDE_MIN = 900;
const DONE_ROWS = 2;
const TIP_DELAY = 300;
const app = document.getElementById('app');
const boardEl = document.getElementById('board');
const dayLabelEl = document.getElementById('dayLabel');
const goTodayEl = app.querySelector('[data-go-today]');
const titleEl = document.getElementById('title');
const noticeEl = document.getElementById('notice');
const remainEl = document.getElementById('remain');
const progressEl = document.getElementById('progress');
const gaugeEl = document.getElementById('gauge');
const faceEl = document.getElementById('face');
const faceImgs = [...faceEl.querySelectorAll('[data-face]')];
const toggleEl = document.getElementById('modeToggle');
const formEl = document.getElementById('addForm');
const inputEl = document.getElementById('addInput');
const laneLayer = document.getElementById('laneLayer');
const detailLayer = document.getElementById('detailLayer');
const tipEl = document.getElementById('tip');
const ghostEl = document.getElementById('ghost');
const liveEl = document.getElementById('live');

let today = worklogToday();
const ui = {
  date:today, followToday:true, wide:true, touch:!canHover(),
  lanePanel:null, detail:null, drag:null, suppressClick:false
};
const controller = createWorklogController(event => {
  if (event.type === 'save-error') announce('저장하지 못했어요. 다시 시도해 주세요.');
  if (event.type === 'blocked') announce('연결이 돌아오면 저장할 수 있어요.');
  render();
});

const announce = text => { liveEl.textContent = ''; liveEl.textContent = text; };
const esc = escapeHtml;
const currentTasks = () => controller.view()?.tasks || [];
const findTask = id => currentTasks().find(task => String(task.id) === String(id)) || null;

// ───────── 이월 업무 (화면 계산만 한다. 업무의 date·status는 바꾸거나 저장하지 않는다) ─────────
// 보이는 기간 = 처음 만든 날 ~ 끝난 날(완료: doneAt, 없으면 date / 미완료: 오늘). 일 모드는 주말 제외.
// 처음 만든 날은 업무 id에 든 생성 시각(UUID v7, "밀리초-…" 형식)으로만 안다. 모르면 지금처럼 date에만 보인다.
const MIN_CREATED_MS = Date.UTC(2020, 0, 1);
function createdDay(task) {
  const id = String(task?.id ?? '');
  const v7 = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(id);
  const stamp = /^(\d{13})-/.exec(id);
  const ms = v7 ? parseInt(v7[1] + v7[2], 16) : stamp ? Number(stamp[1]) : NaN;
  return Number.isFinite(ms) && ms >= MIN_CREATED_MS ? worklogToday(ms) : null;
}
// date(지난 날)에 이월 업무로 보이는지. ownDay는 그 업무가 원래 보이는 날(업무일지는 task.date).
function carriedOn(task, date, ownDay) {
  if (date >= today || date === ownDay) return false;
  if (modeOf(task) === 'work' && ['토', '일'].includes(weekdayLabel(date))) return false;
  const created = createdDay(task);
  if (!created) return false;
  const end = isDone(task) ? (isDate(task.doneAt) ? task.doneAt : task.date) : today;
  const start = [created, task.rolledFrom, task.date].filter(isDate).sort()[0];
  return task.date <= end && start <= date && date <= end;
}
// 이월 업무 id. 화면을 그릴 때마다 dayModel()이 새로 계산한다.
let carryIds = new Set();
const isCarry = task => carryIds.has(String(task.id));
// 그날 업무 + (지난 날이면) 이월 업무. 남은 개수·진행 바(total·done·remaining)는 그날 업무로만 센다.
function dayModel() {
  const state = controller.view();
  const mode = getMode();
  const model = board(tasksForDay(state, mode, ui.date));
  const carry = ui.date < today
    ? orderedTasks(state).filter(task => modeOf(task) === mode && carriedOn(task, ui.date, task.date)) : [];
  carryIds = new Set(carry.map(task => String(task.id)));
  if (carry.length) {
    const extra = board(carry);
    for (const status of [...LANE_ORDER, 'done']) model.lanes[status] = [...model.lanes[status], ...extra.lanes[status]];
  }
  return model;
}
// 새 업무 id: UUID v7(앞 48비트가 생성 시각). 형식은 기존 UUID와 같아 다른 위젯·서버가 그대로 받는다.
function timeId(now = Date.now()) {
  const bytes = new Uint8Array(16);
  if (window.crypto?.getRandomValues) window.crypto.getRandomValues(bytes);
  else for (let index = 0; index < 16; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  let ms = Math.floor(now);
  for (let index = 5; index >= 0; index -= 1) { bytes[index] = ms % 256; ms = Math.floor(ms / 256); }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ───────── 마크업 ─────────
function checkHtml(task) {
  const done = isDone(task);
  return `<button class="sl-check${done ? ' is-on' : ''}" type="button" role="checkbox" aria-checked="${done}" data-toggle="${esc(task.id)}" aria-label="${done ? '완료 취소' : '완료 표시'}: ${esc(task.title)}"><span class="sl-check-box"></span></button>`;
}
function dueHtml(task) {
  const due = dueInfo(task, today);
  return due ? `<span class="sl-due is-${due.tone}">${due.text}</span>` : '';
}
const gripHtml = () => ui.touch ? '<span class="sl-grip" data-grip aria-hidden="true"><span></span><span></span><span></span><span></span><span></span><span></span></span>' : '';

// 하위 할 일이 있으면 메타 줄 끝에 "· 완료/전체"(같은 회색·크기). 없으면 아무것도 그리지 않는다.
function subCountHtml(task) {
  const count = subCount(task);
  return count ? `<span class="sl-sep">·</span><span data-sub-count>${count.done}/${count.total}</span>` : '';
}
function cardHtml(task, showMemo) {
  const number = goalNumber(task);
  const due = dueHtml(task);
  const memo = String(task.memo || '').trim();
  return `<article class="sl-card${isCarry(task) ? ' is-carry' : ''}" data-task="${esc(task.id)}" data-drag tabindex="0" aria-label="${esc(task.title)} 세부 정보">`
    + '<div class="sl-card-grid">'
    + `<div class="sl-card-check">${checkHtml(task)}</div>`
    + `<div class="sl-card-title">${esc(task.title)}</div>`
    + `<div class="sl-card-numcell">${number ? `<span class="sl-num" aria-label="${number}번">${number}</span>` : ''}</div>`
    + `<div class="sl-card-meta"><span>${esc(categoryOf(task))}</span>${due ? `<span class="sl-sep">·</span>${due}` : ''}${subCountHtml(task)}</div>`
    + (showMemo && memo ? `<span></span><div class="sl-card-memo" data-memo>${esc(memo)}</div>` : '')
    + '</div>'
    + `<button class="sl-delete sl-card-delete" type="button" data-delete="${esc(task.id)}" aria-label="업무 삭제: ${esc(task.title)}">✕</button>`
    + gripHtml()
    + '</article>';
}
function compactHtml(task) {
  return `<article class="sl-compact${isCarry(task) ? ' is-carry' : ''}" data-task="${esc(task.id)}" data-drag tabindex="0" aria-label="${esc(task.title)} 세부 정보">`
    + checkHtml(task)
    + `<span class="sl-compact-title" title="${esc(task.title)}">${esc(task.title)}</span>${dueHtml(task)}</article>`;
}
function laneHtml(status, rows, stage, limit) {
  const shown = rows.slice(0, limit);
  const head = `<div class="sl-lane-head"><span class="sl-lane-label">${STATUS_LABEL[status]}</span><span class="sl-lane-count">${rows.length}</span></div>`;
  if (!rows.length) return `${head}<div class="sl-lane-empty">비어 있음</div>`;
  const body = shown.map(task => stage >= 2 ? compactHtml(task) : cardHtml(task, stage < 1)).join('');
  const more = rows.length > shown.length ? `<button class="sl-more" type="button" data-more="${status}">외 ${rows.length - shown.length}개</button>` : '';
  return head + body + more;
}
function doneRowHtml(task) {
  const number = goalNumber(task);
  const memo = String(task.memo || '').trim();
  const parts = [];
  if (number) parts.push({ html:`<span class="sl-num sl-num-sm is-done" aria-label="${number}번">${number}</span>`, num:true });
  parts.push({ html:`<span class="sl-done-part">${esc(categoryOf(task))}</span>` });
  if (memo) parts.push({ html:`<span class="sl-done-part is-memo">${esc(memo)}</span>` });
  const body = parts.map((part, index) => (index === 0 || !parts[index - 1].num ? '<span class="sl-sep">·</span>' : '') + part.html).join('');
  return `<div class="sl-done-row${isCarry(task) ? ' is-carry' : ''}" data-task="${esc(task.id)}" tabindex="0" aria-label="${esc(task.title)} 세부 정보">${checkHtml(task)}`
    + `<div class="sl-done-body"><span class="sl-done-title">${esc(task.title)}</span>${body}</div>`
    + `<button class="sl-delete" type="button" data-delete="${esc(task.id)}" aria-label="업무 삭제: ${esc(task.title)}">✕</button></div>`;
}
function doneHtml(rows) {
  const shown = rows.slice(0, DONE_ROWS);
  const head = `<div class="sl-done-head"><span class="sl-done-label">완료</span><span class="sl-lane-count">${rows.length}</span></div>`;
  if (!rows.length) return `${head}<div class="sl-done-empty">완료하면 여기에 모여요</div>`;
  const more = rows.length > shown.length ? `<button class="sl-more" type="button" data-more="done">외 ${rows.length - shown.length}개</button>` : '';
  return head + shown.map(doneRowHtml).join('') + more;
}

// ───────── 넘칠 때 단계적 압축 (글자 크기는 그대로) ─────────
// 0 원래 모양 → 1 메모 줄 숨김 → 2 업무명 한 줄 + 마감 오른쪽 → 3 마지막 줄 "외 n개"
const overflows = element => element.scrollHeight > element.clientHeight + .5;
function paintLane(element, status, rows, stage, limit) {
  element.classList.toggle('is-tight', stage >= 2);
  element.dataset.stage = String(stage);
  element.innerHTML = laneHtml(status, rows, stage, limit);
}
function fitLane(element, status, rows) {
  let stage = 0;
  let limit = rows.length;
  paintLane(element, status, rows, stage, limit);
  while (stage < 2 && overflows(element)) paintLane(element, status, rows, ++stage, limit);
  if (!overflows(element)) return;
  stage = 3;
  limit = Math.max(0, rows.length - 1);
  paintLane(element, status, rows, stage, limit);
  while (limit > 0 && overflows(element)) paintLane(element, status, rows, stage, --limit);
}
function fitStacked(container, model) {
  const active = LANE_ORDER.filter(status => model.lanes[status].length);
  if (!active.length) { container.innerHTML = '<p class="sl-board-empty">아직 항목이 없어요</p>'; return; }
  container.innerHTML = active.map(status => `<section class="sl-lane" data-lane="${status}" data-drop="${status}" aria-label="${STATUS_LABEL[status]}"></section>`).join('');
  const limits = Object.fromEntries(active.map(status => [status, model.lanes[status].length]));
  let stage = 0;
  const paint = () => active.forEach(status => paintLane(container.querySelector(`[data-lane="${status}"]`), status, model.lanes[status], stage, limits[status]));
  paint();
  while (stage < 2 && overflows(container)) { stage += 1; paint(); }
  if (!overflows(container)) return;
  stage = 3;
  while (overflows(container)) {
    const largest = active.reduce((best, status) => limits[status] > limits[best] ? status : best, active[0]);
    if (!limits[largest]) break;
    limits[largest] -= 1;
    paint();
  }
}

// ───────── 렌더 ─────────
function renderHeader(model) {
  const mode = getMode();
  paintModeToggle(toggleEl, mode);
  dayLabelEl.textContent = dayLabel(ui.date);
  goTodayEl.hidden = ui.date === today;
  const offset = daysBetween(today, ui.date);
  titleEl.textContent = ({ 0:'오늘의 ', [-1]:'어제의 ', 1:'내일의 ' }[offset] ?? '') + (mode === 'life' ? '일상' : '업무');
  inputEl.placeholder = mode === 'life' ? '일상 추가...' : '업무 추가...';
  inputEl.setAttribute('aria-label', mode === 'life' ? '일상 추가' : '업무 추가');
  remainEl.textContent = model && model.total && !model.remaining ? '모두 완료' : `${model ? model.remaining : 0}개 남음`;
  renderGauge(model);
  const error = controller.error;
  noticeEl.textContent = controller.view() && error ? staleText(error) : '';
}

// ───────── 진행 게이지 + 캐릭터 ─────────
// 완료 비율 = model.progress / model.total(그날 업무). progress는 완료 업무 1 + 미완료 업무의 하위 할 일 체크 비율
// (하위를 전부 체크해도 업무가 미완료면 1 바로 아래). 표정: 진행 0(업무 없음 포함) = 손 흔들기,
// 완료 1개 이상 또는 하위 진행 있음 = 브이, 업무 전부 완료 = 웃음. 같은 화면(모드·날짜)에서 값이 바뀔 때만 0.3초 이동하고,
// 처음 그릴 때·화면이 바뀔 때·크기가 바뀔 때는 바로 그 자리에 둔다.
const FACE_SIZES = [[1300, 38], [900, 36], [0, 32]];
let gaugeScreen = null;
let gaugeSize = 0;
let gaugeFull = false;
let cheerTimer = 0;
function cheer() {
  faceEl.classList.remove('is-cheer');
  void faceEl.offsetWidth; // 다시 완료될 때도 처음부터 한 번 재생
  faceEl.classList.add('is-cheer');
  clearTimeout(cheerTimer);
  cheerTimer = setTimeout(() => faceEl.classList.remove('is-cheer'), 1100);
}
function renderGauge(model) {
  const total = model?.total || 0;
  const done = model?.done || 0;
  const progress = model?.progress || 0;
  const ratio = total ? Math.min(progress / total, 1) : 0;
  const full = total > 0 && done >= total;
  const size = FACE_SIZES.find(([min]) => app.clientWidth >= min)[1];
  const screen = model ? `${getMode()}|${ui.date}` : null;
  const live = screen !== null && screen === gaugeScreen && size === gaugeSize;
  gaugeEl.classList.toggle('is-instant', !live);
  gaugeEl.style.setProperty('--face-size', `${size}px`);
  gaugeEl.style.setProperty('--gauge-ratio', String(ratio));
  // 하늘색 채움은 캐릭터 가운데까지(0개면 없음, 전부 완료면 끝까지).
  progressEl.style.width = !progress ? '0px' : full ? '100%' : `calc((100% - ${size}px) * ${ratio} + ${size / 2}px)`;
  const face = full ? 'smile' : progress > 0 ? 'v' : 'wave';
  faceImgs.forEach(img => img.classList.toggle('is-on', img.dataset.face === face));
  faceEl.classList.toggle('is-ready', Boolean(model));
  if (live && full && !gaugeFull) cheer();
  if (!full && faceEl.classList.contains('is-cheer')) { clearTimeout(cheerTimer); faceEl.classList.remove('is-cheer'); }
  gaugeScreen = screen;
  gaugeSize = size;
  gaugeFull = full;
  if (!live) {
    void gaugeEl.offsetWidth; // 이동 없이 바로 적용한 뒤 모션을 다시 켠다
    gaugeEl.classList.remove('is-instant');
  }
}

function renderBoard(model) {
  hideTip();
  if (!model) {
    const message = controller.loaded ? failureText(controller.error) : '불러오는 중이에요';
    boardEl.innerHTML = `<p class="sl-message">${esc(message)}</p>`;
    return;
  }
  boardEl.innerHTML = '<div class="sl-lanes"></div><section class="sl-done" data-drop="done" aria-label="완료"></section>';
  const lanesEl = boardEl.firstElementChild;
  boardEl.lastElementChild.innerHTML = doneHtml(model.lanes.done);
  if (ui.wide) {
    lanesEl.innerHTML = LANE_ORDER.map(status => `<section class="sl-lane" data-lane="${status}" data-drop="${status}" aria-label="${STATUS_LABEL[status]}"></section>`).join('');
    LANE_ORDER.forEach(status => fitLane(lanesEl.querySelector(`[data-lane="${status}"]`), status, model.lanes[status]));
  } else fitStacked(lanesEl, model);
  refitAfterFonts();
}
// 글꼴을 받는 중에 잰 배치는 실제 글꼴과 높이가 달라 필요 이상으로 압축될 수 있다.
// 그때 맞춘 보드는 글꼴을 다 받은 뒤 한 번 다시 맞춘다(위젯 크기는 그대로라 ResizeObserver가 다시 부르지 않음).
let fontRefit = false;
function refitAfterFonts() {
  if (fontRefit || document.fonts?.status !== 'loading') return;
  fontRefit = true;
  document.fonts.ready.then(() => { fontRefit = false; boardSignature = ''; render(); });
}

// 보드에 보이는 값이 같으면 다시 그리지 않는다. 노션에서 처음 누를 때 포커스로 다시 읽기가 일어나도
// 누르는 중인 카드가 바뀌지 않아 세부 정보 창이 바로 열린다.
let boardSignature = '';
function boardKey(model) {
  if (!model) return JSON.stringify(['empty', controller.loaded, failureText(controller.error)]);
  const pick = task => [task.id, task.title, statusOf(task), task.due, task.proj, task.goalId, task.memo, task.order, isCarry(task), subCount(task)];
  return JSON.stringify([ui.wide, ui.touch, today, app.clientWidth, app.clientHeight,
    LANE_ORDER.map(status => model.lanes[status].map(pick)), model.lanes.done.map(pick)]);
}

function render() {
  const state = controller.view();
  const model = state ? dayModel() : null;
  app.dataset.status = !controller.loaded ? 'loading' : !state ? 'error' : controller.error ? 'stale' : 'ready';
  app.dataset.mode = getMode();
  app.classList.toggle('is-narrow', !ui.wide);
  app.classList.toggle('is-touch', ui.touch);
  renderHeader(model);
  if (!ui.drag) {
    const key = boardKey(model);
    if (key !== boardSignature) { renderBoard(model); boardSignature = key; }
  }
  if (ui.lanePanel) renderLanePanel();
  if (ui.detail) renderDetail(false);
}

// ───────── 그 열 전체 목록 창 ─────────
function renderLanePanel() {
  const state = controller.view();
  if (!state) { closeLanePanel(); return; }
  const status = ui.lanePanel;
  const rows = dayModel().lanes[status] || [];
  const label = STATUS_LABEL[status];
  laneLayer.innerHTML = '<div class="sl-overlay" data-close-lane></div>'
    + `<section class="sl-panel sl-lane-panel" role="dialog" aria-modal="true" aria-label="${label} 전체 목록">`
    + `<div class="sl-panel-head"><div class="sl-panel-heading"><span class="sl-panel-title">${label}</span><span class="sl-panel-count">${rows.length}</span></div><button class="sl-close" type="button" data-close-lane>닫기</button></div>`
    + rows.map(task => `<div class="sl-panel-row${isDone(task) ? ' is-done' : ''}${isCarry(task) ? ' is-carry' : ''}" data-panel-task="${esc(task.id)}">${checkHtml(task)}<span class="sl-panel-row-title">${esc(task.title)}</span>${dueHtml(task)}</div>`).join('')
    + '</section>';
}
function openLanePanel(status) { ui.lanePanel = status; renderLanePanel(); }
function closeLanePanel() { ui.lanePanel = null; laneLayer.innerHTML = ''; }

// ───────── 세부 정보 창 ─────────
const chip = (on, attrs, label) => `<button class="sl-chip${on ? ' is-on' : ''}" type="button" aria-pressed="${on}" ${attrs}>${label}</button>`;
function numberChips(task) {
  const current = goalNumber(task);
  return [1, 2, 3, 0].map(number => chip(current === number, `data-pick-number="${number}"`, number ? String(number) : '없음')).join('');
}
function categoryChips(task) {
  const detail = ui.detail;
  const cats = categoriesFor(currentTasks(), getMode());
  const current = categoryOf(task);
  const chips = [OTHER_CATEGORY, ...cats].map(label => {
    const editable = detail.catEditing && label !== OTHER_CATEGORY;
    return chip(!editable && current === label, `data-pick-cat="${esc(label)}"${editable ? ` aria-label="${esc(label)} 구분 삭제"` : ''}`,
      `${esc(label)}${editable ? '<span class="sl-chip-x" aria-hidden="true">✕</span>' : ''}`);
  }).join('');
  const adding = detail.catAdding ? `<input class="sl-cat-input" data-cat-input maxlength="8" placeholder="새 구분" aria-label="새 구분 이름" autocomplete="off" value="${esc(detail.catDraft || '')}">` : '';
  const canAdd = !detail.catAdding && !detail.catEditing && cats.length < MAX_CATEGORIES;
  const add = canAdd ? '<button class="sl-chip-add" type="button" data-cat-add>+ 추가</button>' : '';
  const count = `<span class="sl-cat-count">${cats.length >= MAX_CATEGORIES ? '최대 6개' : `${cats.length}/${MAX_CATEGORIES}`}</span>`;
  return chips + adding + add + count;
}
function categoryHead() {
  const cats = categoriesFor(currentTasks(), getMode());
  const edit = cats.length ? `<button class="sl-small-button" type="button" data-cat-edit>${ui.detail.catEditing ? '완료' : '편집'}</button>` : '';
  return `<span class="sl-field-label">구분</span>${edit}`;
}
function dueChips(task) {
  const quick = [['오늘', 0], ['내일', 1], ['모레', 2]];
  const chips = quick.map(([label, offset]) => chip(task.due === addDays(today, offset), `data-pick-due="${addDays(today, offset)}"`, label)).join('')
    + chip(!isDate(task.due), 'data-pick-due=""', '없음');
  const custom = isDate(task.due) && !quick.some(([, offset]) => task.due === addDays(today, offset));
  const title = custom ? `${Number(task.due.slice(5, 7))}월 ${Number(task.due.slice(8))}일` : '달력에서 선택';
  return chips + `<button class="sl-cal-button${custom ? ' is-on' : ''}" type="button" data-open-cal title="${title}" aria-label="${title}"><span class="sl-cal-icon" aria-hidden="true"></span></button>`;
}
function statusChips(task) {
  const current = statusOf(task);
  return STATUS_CHOICES.map(status => chip(current === status, `data-pick-status="${status}"`, STATUS_LABEL[status])).join('');
}
// 세부 정보 창 배치
//  plain: 서버가 하위 할 일(subs)을 아직 돌려주지 않을 때. 예전 창 그대로(폭 420).
//  split: 넓은 폭. 왼쪽 기존 내용 / 오른쪽 300px 하위 할 일(간격 36px, 구분선·박스 없음). 달력은 왼쪽만 바뀐다.
//  tabs : 좁은 폭(바텀시트). "세부 정보" 자리에 정보 / 하위 할 일 전환. 하위 할 일이면 업무명 아래에 목록만.
function detailLayout() {
  if (!subsSupported(controller.view())) return 'plain';
  return ui.wide ? 'split' : 'tabs';
}
function detailTabsHtml(task) {
  const tab = ui.detail.tab;
  const count = subCount(task);
  const button = (value, label) => `<button class="sl-seg-button${tab === value ? ' is-on' : ''}" type="button" data-detail-tab="${value}" aria-pressed="${tab === value}">${label}</button>`;
  return `<div class="sl-seg" role="group" aria-label="정보/하위 할 일 전환">${button('info', '정보')}${button('subs', `하위 할 일${count ? ` <span class="sl-tab-count">${count.done}/${count.total}</span>` : ''}`)}</div>`;
}
function detailHeadHtml(task, layout) {
  const close = '<button class="sl-close" type="button" data-close-detail>닫기</button>';
  if (ui.detail.view === 'calendar') return `<div class="sl-panel-head"><button class="sl-back" type="button" data-cal-back>‹ 마감일</button>${close}</div>`;
  const left = layout === 'tabs' ? `<div data-detail-tabs>${detailTabsHtml(task)}</div>` : '<span class="sl-panel-kicker">세부 정보</span>';
  return `<div class="sl-panel-head">${left}${close}</div>`;
}
function detailMainHtml(task) {
  return '<div class="sl-detail-main">'
    + `<input class="sl-detail-title" data-field="title" maxlength="240" placeholder="업무명" aria-label="업무명" autocomplete="off" value="${esc(task.title)}">`
    + '<div class="sl-detail-info">'
    + `<div class="sl-field"><span class="sl-field-label">번호</span><div class="sl-chips" data-chips="number">${numberChips(task)}</div></div>`
    + `<div class="sl-field"><div class="sl-field-head" data-chips-head="category">${categoryHead()}</div><div class="sl-chips" data-chips="category">${categoryChips(task)}</div></div>`
    + `<div class="sl-field"><span class="sl-field-label">마감일</span><div class="sl-chips" data-chips="due">${dueChips(task)}</div></div>`
    + `<div class="sl-field"><span class="sl-field-label">상태</span><div class="sl-chips" data-chips="status">${statusChips(task)}</div></div>`
    + `<div class="sl-field"><span class="sl-field-label">메모</span><input class="sl-detail-memo" data-field="memo" maxlength="4000" placeholder="한 줄 메모" aria-label="메모" autocomplete="off" value="${esc(task.memo || '')}"></div>`
    + '<div class="sl-detail-foot"><button class="sl-text-button" type="button" data-detail-delete>삭제</button></div>'
    + '</div></div>';
}
function calendarInnerHtml(task) {
  const month = ui.detail.calMonth;
  const [year, monthNumber] = month.split('-').map(Number);
  const first = `${month}-01`;
  const lead = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
  const length = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const cells = Array.from({ length:lead }, () => '<span class="sl-cal-day is-blank" aria-hidden="true"></span>');
  for (let day = 1; day <= length; day += 1) {
    const date = addDays(first, day - 1);
    const classes = ['sl-cal-day'];
    if (date < today) classes.push('is-past');
    if ((lead + day - 1) % 7 === 0) classes.push('is-sunday');
    if (date === today) classes.push('is-today');
    if (task.due === date) classes.push('is-on');
    cells.push(`<button class="${classes.join(' ')}" type="button" data-pick-date="${date}" aria-label="${dayLabel(date)}" aria-pressed="${task.due === date}">${day}</button>`);
  }
  const thisMonth = today.slice(0, 7);
  return '<div class="sl-cal-nav">'
    + (month !== thisMonth ? '<button class="sl-cal-today" type="button" data-cal-this>오늘</button>' : '')
    + `<button class="sl-cal-arrow" type="button" data-cal-shift="-1" aria-label="이전 달">‹</button><span class="sl-cal-month">${year}년 ${monthNumber}월</span><button class="sl-cal-arrow" type="button" data-cal-shift="1" aria-label="다음 달">›</button>`
    + '</div>'
    + `<div class="sl-cal-grid">${['일', '월', '화', '수', '목', '금', '토'].map(label => `<span class="sl-cal-week">${label}</span>`).join('')}${cells.join('')}</div>`;
}

// ───────── 하위 할 일 (세부 정보 창 오른쪽 칸 / 좁은 폭의 하위 할 일 보기) ─────────
const SUB_ADD_HINT = '하위 할 일 추가';
const SUB_FULL_HINT = `${SUB_LIMIT}개까지 넣을 수 있어요`;
function subsHeadHtml(task) {
  const count = subCount(task);
  return `<span class="sl-field-label">하위 할 일</span>${count ? `<span class="sl-subs-count">${count.done}/${count.total}</span>` : ''}`;
}
function subRowHtml(sub) {
  const id = esc(sub.id);
  const editing = ui.detail?.subEdit === sub.id;
  const text = editing
    ? `<input class="sl-sub-input" data-sub-input="${id}" maxlength="${SUB_TEXT_MAX}" value="${esc(sub.t)}" aria-label="하위 할 일 고치기" autocomplete="off" enterkeyhint="done">`
    : `<span class="sl-sub-text" data-sub-edit="${id}" role="button" tabindex="0" aria-label="${esc(sub.t)} 고치기">${esc(sub.t)}</span>`;
  return `<div class="sl-sub${sub.done ? ' is-done' : ''}" data-sub="${id}">`
    + `<button class="sl-check${sub.done ? ' is-on' : ''}" type="button" role="checkbox" aria-checked="${sub.done}" data-sub-toggle="${id}" aria-label="${sub.done ? '완료 취소' : '완료 표시'}: ${esc(sub.t)}"><span class="sl-check-box"></span></button>`
    + text
    + `<button class="sl-delete" type="button" data-sub-delete="${id}" aria-label="하위 할 일 삭제: ${esc(sub.t)}">✕</button>`
    + '</div>';
}
function subsHtml(task, layout) {
  const full = subsOf(task).length >= SUB_LIMIT;
  return '<div class="sl-subs" data-subs role="group" aria-label="하위 할 일">'
    + (layout === 'split' ? '<div class="sl-subs-head" data-subs-head></div>' : '')
    + '<div class="sl-subs-list" data-subs-list></div>'
    + `<input class="sl-sub-add" data-sub-add maxlength="${SUB_TEXT_MAX}" placeholder="${full ? SUB_FULL_HINT : SUB_ADD_HINT}" aria-label="하위 할 일 추가" autocomplete="off" enterkeyhint="enter"${full ? ' disabled' : ''}>`
    + '</div>';
}
// 마지막으로 그린 내용과 다를 때만 다시 그린다(누르는 중인 버튼이 바뀌어 클릭이 사라지지 않게).
function paintHtml(element, html) {
  if (!element || element.dataset.painted === html) return;
  element.innerHTML = html;
  element.dataset.painted = html;
}
// 목록은 줄 단위로 맞춘다. 바뀐 줄만 새로 그려서, 다른 줄의 ✕·체크를 누르는 중이거나 고치는 중인 줄이 사라지지 않는다.
function paintSubList(list, subs) {
  const active = document.activeElement;
  const rows = new Map([...list.children].map(row => [row.dataset.sub, row]));
  subs.forEach((sub, index) => {
    let row = rows.get(sub.id);
    rows.delete(sub.id);
    const html = subRowHtml(sub);
    // 고치고 있는 줄은 다른 곳에서 바뀌어도 그대로 둔다(입력 중인 글자를 지키기).
    const typing = row && ui.detail?.subEdit === sub.id && row.contains(active) && active.matches('[data-sub-input]');
    if (!typing && (!row || row.dataset.painted !== html)) {
      const holder = document.createElement('div');
      holder.innerHTML = html;
      const fresh = holder.firstElementChild;
      fresh.dataset.painted = html;
      if (row) {
        // 키보드로 누르던 버튼은 새 줄의 같은 버튼으로 포커스를 옮긴다.
        const focusKey = row.contains(active) ? ['subToggle', 'subDelete', 'subEdit'].find(key => key in active.dataset) : null;
        row.replaceWith(fresh);
        if (focusKey) [...fresh.querySelectorAll('button, [tabindex]')].find(element => focusKey in element.dataset)?.focus();
      }
      row = fresh;
    }
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
  });
  rows.forEach(row => row.remove());
}
function paintSubs(panel, task) {
  const root = panel?.querySelector('[data-subs]');
  if (!root) return;
  const subs = subsOf(task);
  paintHtml(root.querySelector('[data-subs-head]'), subsHeadHtml(task));
  paintSubList(root.querySelector('[data-subs-list]'), subs);
  const add = root.querySelector('[data-sub-add]');
  const full = subs.length >= SUB_LIMIT;
  add.disabled = full;
  add.placeholder = full ? SUB_FULL_HINT : SUB_ADD_HINT;
  paintHtml(panel.querySelector('[data-detail-tabs]'), detailTabsHtml(task));
}
const findSub = (taskId, subId) => subsOf(findTask(taskId)).find(sub => sub.id === subId) || null;
// 바꿀 내용이 있을 때만 저장한다(같은 내용 다시 저장 금지).
function submitSubs(change) {
  const task = findTask(ui.detail?.id);
  if (!task || sameSubs(change(subsOf(task)), subsOf(task))) return false;
  return controller.submit(taskOps.subs(task.id, change));
}
function addSub(input) {
  const task = findTask(ui.detail?.id);
  const t = cleanSubText(input.value);
  if (!task || !t || subsOf(task).length >= SUB_LIMIT) return;
  if (submitSubs(subChange.add({ id:makeId(), t }))) {
    input.value = '';
    ui.detail.subDraft = '';
    announce('하위 할 일을 추가했어요.');
  }
}
function startSubEdit(subId) {
  const detail = ui.detail;
  const panel = detailLayer.querySelector('.sl-detail');
  if (!detail || !panel || controller.readOnly() || !findSub(detail.id, subId)) return;
  const current = panel.querySelector('[data-sub-input]');
  if (current) commitSubEdit(current);
  detail.subEdit = subId;
  paintSubs(panel, findTask(detail.id));
  const input = [...panel.querySelectorAll('[data-sub-input]')].find(element => element.dataset.subInput === subId);
  if (!input) return;
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}
// Enter·바깥 클릭 = 저장(다 지우면 삭제), Esc = 취소. 글자가 같으면 저장하지 않는다.
function commitSubEdit(input, { cancel = false, refocus = false } = {}) {
  const detail = ui.detail;
  const subId = input.dataset.subInput;
  if (!detail || detail.subEdit !== subId) return;
  detail.subEdit = null;
  if (!cancel) submitSubs(subChange.text(subId, input.value));
  const panel = detailLayer.querySelector('.sl-detail');
  const task = findTask(detail.id);
  if (panel && task) paintSubs(panel, task);
  if (!refocus || !panel) return;
  const row = [...panel.querySelectorAll('[data-sub-edit]')].find(element => element.dataset.subEdit === subId);
  (row || panel.querySelector('[data-sub-add]:not(:disabled)'))?.focus();
}
function deleteSub(button) {
  const subId = button.dataset.subDelete;
  const row = button.closest('[data-sub]');
  const run = () => submitSubs(subChange.remove(subId));
  if (!controller.readOnly() && window.widgetMotion?.close && row) window.widgetMotion.close(row, run);
  else run();
}
// 좁은 폭: 정보 ↔ 하위 할 일. 창(바텀시트)이 줄어들어 덜컹거리지 않게 지금까지의 높이 아래로는 줄이지 않는다.
function switchDetailTab(tab) {
  const detail = ui.detail;
  const panel = detailLayer.querySelector('.sl-detail');
  if (!detail || !panel || detail.tab === tab) return;
  // 시안: 창 높이는 보이는 탭의 내용만큼(하위 할 일이 적으면 창이 낮아진다)
  detail.tab = tab;
  panel.dataset.tab = tab;
  paintHtml(panel.querySelector('[data-detail-tabs]'), detailTabsHtml(findTask(detail.id)));
}

function renderDetail(full) {
  const task = findTask(ui.detail?.id);
  if (!task) { closeDetail(); return; }
  const detail = ui.detail;
  const layout = detailLayout();
  let panel = detailLayer.querySelector('.sl-detail');
  if (full || !panel || detail.layout !== layout) {
    // 달력으로 바꿀 때는 지금 창 높이를 그대로 쓴다.
    const height = detail.view === 'calendar' && panel ? panel.offsetHeight : 0;
    // 창 전체를 다시 그리면 고치던 하위 할 일 입력칸이 사라지므로 고치기 상태를 푼다(보기를 바꿀 때는 먼저 저장한다).
    detail.subEdit = null;
    if (layout !== 'tabs') detail.tab = 'info';
    if (detail.view === 'calendar') detail.tab = 'info';
    detail.layout = layout;
    const calendar = detail.view === 'calendar';
    const left = calendar ? `<div class="sl-cal">${calendarInnerHtml(task)}</div>` : detailMainHtml(task);
    const body = layout === 'plain' ? left
      : `<div class="sl-detail-cols"><div class="sl-detail-left">${left}</div>${subsHtml(task, layout)}</div>`;
    const classes = ['sl-panel', 'sl-detail', layout === 'plain' ? '' : `is-${layout}`, calendar ? 'is-cal' : ''].filter(Boolean).join(' ');
    detailLayer.innerHTML = '<div class="sl-overlay is-detail" data-close-detail></div>'
      + `<section class="${classes}" role="dialog" aria-modal="true" aria-label="세부 정보" data-tab="${detail.tab}">${detailHeadHtml(task, layout)}${body}</section>`;
    panel = detailLayer.querySelector('.sl-detail');
    panel.style.height = height ? `${height}px` : '';
    const add = panel.querySelector('[data-sub-add]');
    if (add && detail.subDraft) add.value = detail.subDraft;
    paintSubs(panel, task);
    return;
  }
  if (detail.view === 'calendar') {
    const calendar = panel.querySelector('.sl-cal');
    if (calendar) calendar.innerHTML = calendarInnerHtml(task);
    paintSubs(panel, task);
    return;
  }
  // 입력 중인 칸은 건드리지 않고 선택 칸만 다시 그린다.
  const swap = (selector, html) => { const element = panel.querySelector(selector); if (element && element.innerHTML !== html) element.innerHTML = html; };
  swap('[data-chips="number"]', numberChips(task));
  // 새 구분을 입력하는 동안에는 입력칸을 다시 그리지 않는다.
  if (!(detail.catAdding && panel.querySelector('[data-cat-input]'))) swap('[data-chips="category"]', categoryChips(task));
  swap('[data-chips-head="category"]', categoryHead());
  swap('[data-chips="due"]', dueChips(task));
  swap('[data-chips="status"]', statusChips(task));
  for (const input of panel.querySelectorAll('[data-field]')) {
    if (document.activeElement !== input) input.value = task[input.dataset.field] || '';
  }
  paintSubs(panel, task);
}
function openDetail(id) {
  closeLanePanel();
  hideTip();
  ui.detail = { id:String(id), view:'main', calMonth:null, catAdding:false, catEditing:false, catDraft:'',
    layout:null, tab:'info', subEdit:null, subDraft:'' };
  renderDetail(true);
}
function closeDetail() {
  if (!ui.detail) return;
  commitDetailInputs();
  ui.detail = null;
  detailLayer.innerHTML = '';
}
function setField(id, patch) {
  const task = findTask(id);
  if (!task) return;
  const changed = Object.entries(patch).some(([key, value]) => (task[key] ?? null) !== (value ?? null));
  if (changed) controller.submit(taskOps.update(id, patch));
}
function commitDetailInputs() {
  const panel = detailLayer.querySelector('.sl-detail');
  const task = findTask(ui.detail?.id);
  if (!panel || !task) return;
  for (const input of panel.querySelectorAll('[data-field]')) commitInput(input, task);
  const editing = panel.querySelector('[data-sub-input]');
  if (editing) commitSubEdit(editing);
}
function commitInput(input, task = findTask(ui.detail?.id)) {
  if (!task) return;
  const field = input.dataset.field;
  const value = input.value.replace(/\s*\n\s*/g, ' ').trim();
  if (field === 'title' && !value) { input.value = task.title || ''; return; }
  setField(task.id, { [field]:value });
}
function commitCategory(input) {
  const detail = ui.detail;
  if (!detail || !detail.catAdding) return;
  const value = input.value.trim();
  detail.catAdding = false;
  detail.catDraft = '';
  const cats = categoriesFor(currentTasks(), getMode());
  if (value && value !== OTHER_CATEGORY && (cats.includes(value) || cats.length < MAX_CATEGORIES)) setField(detail.id, { proj:categoryValue(value) });
  renderDetail(false);
}

// ───────── 말풍선 (마우스 기기, 말줄임된 메모만) ─────────
let tipTimer = 0;
function hideTip() {
  clearTimeout(tipTimer);
  tipEl.hidden = true;
  tipEl.classList.remove('is-on');
}
function showTipFor(element) {
  if (ui.touch || ui.drag || element.scrollWidth <= element.clientWidth + 1) return;
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => {
    if (!element.isConnected) return;
    const root = app.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    const scale = root.width / (app.offsetWidth || root.width) || 1;
    const width = app.offsetWidth;
    const height = app.offsetHeight;
    const x = (rect.left - root.left) / scale;
    const top = (rect.top - root.top) / scale;
    const bottom = (rect.bottom - root.top) / scale;
    tipEl.textContent = element.textContent;
    tipEl.hidden = false;
    const tipHeight = tipEl.offsetHeight;
    // 아래 공간이 모자라면 위로 띄우고, 좌우는 위젯 안에 들어오게 맞춘다.
    const above = bottom + 6 + tipHeight > height - 8 || bottom > height - 130;
    tipEl.style.left = `${Math.max(8, Math.min(x - 4, width - tipEl.offsetWidth - 8))}px`;
    tipEl.style.top = `${above ? Math.max(8, top - 6 - tipHeight) : bottom + 6}px`;
    requestAnimationFrame(() => tipEl.classList.add('is-on'));
  }, TIP_DELAY);
}
app.addEventListener('mouseover', event => {
  const memo = event.target.closest('[data-memo]');
  if (memo && !memo.contains(event.relatedTarget)) showTipFor(memo);
});
app.addEventListener('mouseout', event => {
  const memo = event.target.closest('[data-memo]');
  if (memo && !memo.contains(event.relatedTarget)) hideTip();
});

// ───────── 끌어서 상태 바꾸기 ─────────
function placeGhost(event) {
  const root = app.getBoundingClientRect();
  const scale = root.width / (app.offsetWidth || root.width) || 1;
  ghostEl.style.left = `${(event.clientX - root.left) / scale + 14}px`;
  ghostEl.style.top = `${(event.clientY - root.top) / scale + 10}px`;
}
function startDrag(item, event) {
  const task = findTask(item.dataset.task);
  if (!task || controller.readOnly()) return;
  hideTip();
  ui.drag = { id:String(task.id), over:null };
  item.classList.add('is-dragging');
  app.classList.add('is-drag');
  ghostEl.textContent = task.title;
  ghostEl.hidden = false;
  placeGhost(event);
  const move = moveEvent => {
    placeGhost(moveEvent);
    const target = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY)?.closest('[data-drop]');
    const over = target && app.contains(target) ? target.dataset.drop : null;
    if (over === ui.drag.over) return;
    app.querySelectorAll('.is-over').forEach(element => element.classList.remove('is-over'));
    target?.classList.add('is-over');
    ui.drag.over = over;
  };
  const end = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    const { id, over } = ui.drag;
    ui.drag = null;
    boardSignature = ''; // 끌던 표시(흐린 카드·열 강조)를 지우도록 보드를 다시 그린다.
    ghostEl.hidden = true;
    app.classList.remove('is-drag');
    // 끌기를 마친 그 동작의 클릭만 막는다. 다음에 누르면(또는 잠시 뒤) 바로 풀린다.
    ui.suppressClick = true;
    setTimeout(() => { ui.suppressClick = false; }, 300);
    const latest = findTask(id);
    if (latest && over && statusOf(latest) !== over) controller.submit(taskOps.status(id, over));
    else render();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}
window.addEventListener('pointerdown', () => { ui.suppressClick = false; }, true);
app.addEventListener('pointerdown', event => {
  const item = event.target.closest('[data-drag]');
  if (!item || controller.readOnly()) return;
  if (event.target.closest('[data-grip]')) { event.preventDefault(); startDrag(item, event); return; }
  if (event.pointerType !== 'mouse' || event.button !== 0 || event.target.closest('button, input')) return;
  const startX = event.clientX;
  const startY = event.clientY;
  const move = moveEvent => {
    if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) <= 8) return;
    stop();
    startDrag(item, moveEvent);
  };
  const stop = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', stop); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', stop);
});

// ───────── 클릭 ─────────
function moveDay(date) {
  ui.date = date;
  ui.followToday = date === today;
  closeLanePanel();
  closeDetail();
  render();
}
function toggleTask(id) {
  const task = findTask(id);
  if (task) controller.submit(taskOps.status(task.id, toggleTarget(task)));
}
function deleteTask(id, row) {
  const run = () => controller.submit(taskOps.remove(id));
  if (!controller.readOnly() && window.widgetMotion?.close && row) window.widgetMotion.close(row, run);
  else run();
}

app.addEventListener('click', event => {
  if (ui.suppressClick) return;
  const target = event.target;
  const day = target.closest('[data-day]');
  if (day) { moveDay(addDays(ui.date, Number(day.dataset.day))); return; }
  if (target.closest('[data-go-today]')) { moveDay(today); return; }
  const toggle = target.closest('[data-toggle]');
  if (toggle) { toggleTask(toggle.dataset.toggle); return; }
  const remove = target.closest('[data-delete]');
  if (remove) { deleteTask(remove.dataset.delete, remove.closest('[data-task]')); return; }
  const more = target.closest('[data-more]');
  if (more) { openLanePanel(more.dataset.more); return; }
  if (target.closest('[data-close-lane]')) { closeLanePanel(); return; }
  const panelRow = target.closest('[data-panel-task]');
  if (panelRow) { openDetail(panelRow.dataset.panelTask); return; }
  if (target.closest('[data-close-detail]')) { closeDetail(); return; }
  if (ui.detail) { handleDetailClick(target); return; }
  const card = target.closest('[data-task]');
  if (card && boardEl.contains(card)) openDetail(card.dataset.task);
});

function handleDetailClick(target) {
  const detail = ui.detail;
  const id = detail.id;
  const tab = target.closest('[data-detail-tab]');
  if (tab) { switchDetailTab(tab.dataset.detailTab); return; }
  const subToggle = target.closest('[data-sub-toggle]');
  if (subToggle) {
    const sub = findSub(id, subToggle.dataset.subToggle);
    if (sub) submitSubs(subChange.done(sub.id, !sub.done));
    return;
  }
  const subDelete = target.closest('[data-sub-delete]');
  if (subDelete) { deleteSub(subDelete); return; }
  const subEdit = target.closest('[data-sub-edit]');
  if (subEdit) { startSubEdit(subEdit.dataset.subEdit); return; }
  const pickNumber = target.closest('[data-pick-number]');
  if (pickNumber) { setField(id, { goalId:goalIdFor(Number(pickNumber.dataset.pickNumber)) }); return; }
  const pickCat = target.closest('[data-pick-cat]');
  if (pickCat) {
    const label = pickCat.dataset.pickCat;
    if (detail.catEditing) {
      if (label === OTHER_CATEGORY) return;
      controller.submit(taskOps.clearCategory(getMode(), task => categoryOf(task) === label));
      if (categoriesFor(currentTasks(), getMode()).length === 0) detail.catEditing = false;
      renderDetail(false);
    } else setField(id, { proj:categoryValue(label) });
    return;
  }
  if (target.closest('[data-cat-add]')) {
    detail.catAdding = true;
    renderDetail(false);
    detailLayer.querySelector('[data-cat-input]')?.focus();
    return;
  }
  if (target.closest('[data-cat-edit]')) {
    detail.catEditing = !detail.catEditing;
    detail.catAdding = false;
    renderDetail(false);
    return;
  }
  const pickDue = target.closest('[data-pick-due]');
  if (pickDue) { setField(id, { due:pickDue.dataset.pickDue || null }); return; }
  if (target.closest('[data-open-cal]')) {
    commitDetailInputs();
    const task = findTask(id);
    detail.view = 'calendar';
    detail.calMonth = (isDate(task?.due) ? task.due : today).slice(0, 7);
    renderDetail(true);
    return;
  }
  if (target.closest('[data-cal-back]')) { detail.view = 'main'; renderDetail(true); return; }
  if (target.closest('[data-cal-this]')) { detail.calMonth = today.slice(0, 7); renderDetail(false); return; }
  const shift = target.closest('[data-cal-shift]');
  if (shift) {
    const [year, month] = detail.calMonth.split('-').map(Number);
    detail.calMonth = new Date(Date.UTC(year, month - 1 + Number(shift.dataset.calShift), 1)).toISOString().slice(0, 7);
    renderDetail(false);
    return;
  }
  const pickDate = target.closest('[data-pick-date]');
  if (pickDate) {
    setField(id, { due:pickDate.dataset.pickDate });
    detail.view = 'main';
    renderDetail(true);
    return;
  }
  const pickStatus = target.closest('[data-pick-status]');
  if (pickStatus) {
    const task = findTask(id);
    if (task && statusOf(task) !== pickStatus.dataset.pickStatus) controller.submit(taskOps.status(id, pickStatus.dataset.pickStatus));
    return;
  }
  if (target.closest('[data-detail-delete]')) {
    ui.detail = null;
    detailLayer.innerHTML = '';
    controller.submit(taskOps.remove(id));
  }
}

// ───────── 입력 ─────────
app.addEventListener('change', event => {
  if (event.target.matches('[data-field]')) commitInput(event.target);
});
app.addEventListener('focusout', event => {
  if (event.target.matches('[data-cat-input]')) commitCategory(event.target);
  if (event.target.matches('[data-sub-input]')) commitSubEdit(event.target);
});
app.addEventListener('input', event => {
  if (event.target.matches('[data-cat-input]') && ui.detail) ui.detail.catDraft = event.target.value;
  if (event.target.matches('[data-sub-add]') && ui.detail) ui.detail.subDraft = event.target.value;
});
app.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  const target = event.target;
  if (target.matches('[data-cat-input]')) {
    if (event.key === 'Enter') { event.preventDefault(); commitCategory(target); }
    if (event.key === 'Escape') { event.preventDefault(); ui.detail.catAdding = false; ui.detail.catDraft = ''; renderDetail(false); }
    return;
  }
  if (target.matches('[data-sub-input]')) {
    if (event.key === 'Enter') { event.preventDefault(); commitSubEdit(target, { refocus:true }); }
    if (event.key === 'Escape') { event.preventDefault(); commitSubEdit(target, { cancel:true, refocus:true }); }
    return;
  }
  // 하위 할 일 추가: Enter로 추가하고 커서는 그대로 둔다. Esc는 다른 칸처럼 창을 닫는다(입력 중인 글자는 저장하지 않음).
  if (target.matches('[data-sub-add]') && event.key === 'Enter') { event.preventDefault(); addSub(target); return; }
  if (target.matches('[data-sub-edit]') && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); startSubEdit(target.dataset.subEdit); return; }
  if (target.matches('[data-field]') && event.key === 'Enter') { event.preventDefault(); target.blur(); return; }
  if (event.key === 'Escape') {
    if (ui.detail) { closeDetail(); return; }
    if (ui.lanePanel) { closeLanePanel(); return; }
  }
  if ((event.key === 'Enter' || event.key === ' ') && target.matches('[data-task]') && !ui.detail) {
    event.preventDefault();
    openDetail(target.dataset.task);
  }
});

function addTask() {
  const title = inputEl.value.trim();
  if (!title || !controller.view()) return;
  const task = {
    id:timeId(), mode:getMode(), date:ui.date, proj:'', q:null, title, due:null, start:null, end:null,
    progress:null, est:null, status:'wait', done:false, doneAt:null, goalId:null, memo:'', rolledFrom:null, progressTouched:false, subs:[]
  };
  if (controller.submit(taskOps.add(task))) {
    inputEl.value = '';
    announce('추가했어요.');
  }
}
formEl.addEventListener('submit', event => { event.preventDefault(); addTask(); });
inputEl.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter') { event.preventDefault(); addTask(); }
});

// ───────── 시작 ─────────
bindModeToggle(app);
onModeChange(() => { closeLanePanel(); closeDetail(); render(); });
let lastSize = '';
new ResizeObserver(() => {
  const size = `${app.clientWidth}x${app.clientHeight}`;
  if (size === lastSize) return;
  lastSize = size;
  ui.wide = app.clientWidth >= WIDE_MIN;
  render();
}).observe(app);
window.matchMedia?.('(hover: hover)').addEventListener?.('change', () => { ui.touch = !canHover(); render(); });
ui.wide = app.clientWidth >= WIDE_MIN;
render();
controller.load();
watchWorklog(() => controller.load());
// 오전 6시가 지나면 오늘·D-n을 새로 계산한다. 오늘을 보고 있었다면 다음 날로 따라간다.
setInterval(() => {
  const next = worklogToday();
  if (next === today) return;
  today = next;
  if (ui.followToday) ui.date = today;
  render();
}, 60000);
