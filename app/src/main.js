/*
 * main.js — 看板入口：MCP Apps SDK 接线、状态机、事件委托。
 *
 * 宿主约束（见 Antigravity MCP App 规范）：
 *   - 单文件自包含 HTML，默认 CSP 为 default-src 'none'，一切资源内联。
 *   - iframe 使用独立源，localStorage / IndexedDB / cookie 会被丢弃，
 *     所以所有状态都通过 app.callServerTool 存在 ${PLUGIN_DATA}。
 *   - 必须在 await app.connect() 之前注册 ontoolinput / ontoolresult /
 *     onhostcontextchanged，否则会漏掉宿主的第一条通知。
 */

import {
  App,
  PostMessageTransport,
  applyDocumentTheme,
  applyHostStyleVariables,
  applyHostFonts,
} from '@modelcontextprotocol/ext-apps/app-with-deps';

import { renderApp } from './render.js';
import { CATEGORIES, barChartSVG } from './charts.js';
import {
  VIEWS,
  fmtCompact,
  fmtDayLong,
  metricOf,
  toLocalInput,
  parseTimeInput,
} from './format.js';

const root = document.getElementById('root');
const ALL_CATS = CATEGORIES.map(c => c.key);

/* ------------------------------------------------------------------ */
/* 状态                                                                */
/* ------------------------------------------------------------------ */

const state = {
  data: null,
  error: null,
  refreshing: false,
  detail: null,
  detailFor: null,
  detailLoadingId: null,
  view: 'billed',
  range: 7,
  sortKey: 'metric',
  sortDir: 'desc',
  selectedId: null,
  hiddenCats: [],
  quotaOpen: false,
  quotaSaving: false,
  quotaDraft: { weeklyPct: null, weeklyReset: '', fivePct: null, fiveReset: '' },
  caps: {},
  now: Date.now(),
};

let app = null;
let prefsTimer = null;
let inflight = 0;

function render() {
  root.innerHTML = renderApp(state);
  paintChart();
  wireChartHover();
  tick(); // 倒计时立刻填上，别等下一轮 interval
}

/* ------------------------------------------------------------------ */
/* 图表：按容器真实像素宽渲染                                          */
/* ------------------------------------------------------------------ */

let resizeObserver = null;

/**
 * 图表用真实像素宽当 viewBox，1 unit = 1 css px，
 * 坐标轴文字才不会被等比缩放压成 5px。
 */
function paintChart() {
  const el = root.querySelector('#td-chart');
  if (!el || !state.data) return;
  const series = state.range === 30 ? state.data.month?.series : state.data.week?.series;
  if (!series?.length) return;

  const cs = getComputedStyle(el);
  const innerWidthPx =
    el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  const width = Math.max(240, Math.floor(innerWidthPx || 360));
  const height = Number(el.dataset.height) || 196;
  const visible =
    state.view === 'estimate' ? ALL_CATS.filter(k => !state.hiddenCats.includes(k)) : ALL_CATS;

  el.innerHTML = barChartSVG({
    series,
    view: state.view,
    visibleCats: visible,
    width,
    height,
  });

  if (typeof ResizeObserver === 'undefined') return;
  if (!resizeObserver) {
    // 在 rAF 里重绘：observer 回调里改尺寸会触发
    // “ResizeObserver loop completed with undelivered notifications”
    let queued = false;
    resizeObserver = new ResizeObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        const node = root.querySelector('#td-chart');
        if (!node) return;
        const style = getComputedStyle(node);
        const w = Math.max(
          240,
          Math.floor(
            node.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0),
          ),
        );
        if (Math.abs(w - (paintedWidth || 0)) < 2) return; // 只有宽度变了才重画
        paintChart();
        wireChartHover();
      });
    });
  }
  resizeObserver.disconnect();
  resizeObserver.observe(el);
  paintedWidth = width;
}

let paintedWidth = 0;

/* ------------------------------------------------------------------ */
/* 宿主主题                                                            */
/* ------------------------------------------------------------------ */

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

/* ------------------------------------------------------------------ */
/* 数据                                                                */
/* ------------------------------------------------------------------ */

function absorbPrefs(prefs) {
  if (!prefs || typeof prefs !== 'object') return;
  if (VIEWS[prefs.view]) state.view = prefs.view;
  if (Number.isFinite(prefs.range)) state.range = prefs.range;
  if (typeof prefs.sortKey === 'string') {
    state.sortKey = prefs.sortKey === 'billed' || prefs.sortKey === 'estimate' || prefs.sortKey === 'chars'
      ? 'metric'
      : prefs.sortKey;
  }
  if (Array.isArray(prefs.hiddenCategories)) state.hiddenCats = prefs.hiddenCategories;
  if (typeof prefs.selectedId === 'string' && prefs.selectedId) state.selectedId = prefs.selectedId;
}

function setData(payload) {
  if (!payload || typeof payload !== 'object') return;
  state.data = payload;
  state.error = null;
  if (VIEWS[payload.view]) state.view = payload.view;
  if (Number.isFinite(payload.days)) state.range = payload.days;
  absorbPrefs(payload.prefs);

  // 选中态只跟随用户自己的偏好，不跟随服务端的「消费最高」默认值 ——
  // 否则每次打开都会展开一个用户没点过的对话。
  // 只有在拿到完整列表时才做存在性校验（入口工具的瘦身载荷只带前 12 个）。
  const fullList =
    Array.isArray(payload.conversations) &&
    payload.coverage &&
    payload.coverage.conversations === payload.conversations.length;
  if (fullList && state.selectedId && !payload.conversations.some(c => c.id === state.selectedId)) {
    state.selectedId = null;
    state.detail = null;
    state.detailFor = null;
  }

  const q = payload.quota;
  if (q) {
    state.quotaDraft = {
      weeklyPct: q.weekly?.percent ?? null,
      weeklyReset: q.weekly?.resetsAt ? toLocalInput(q.weekly.resetsAt) : '',
      fivePct: q.fiveHour?.percent ?? null,
      fiveReset: q.fiveHour?.resetsAt ? toLocalInput(q.fiveHour.resetsAt) : '',
    };
  }
  render();

  if (state.selectedId && state.detail?.conversationId !== state.selectedId && !state.detailLoadingId) {
    fetchDetail(state.selectedId);
  }
}

async function callTool(name, args) {
  if (!app) throw new Error('尚未连接宿主');
  const res = await app.callServerTool({ name, arguments: args || {} });
  return res?.structuredContent ?? null;
}

async function fetchFull({ force = false, quiet = false } = {}) {
  if (inflight > 3) return;
  inflight++;
  state.refreshing = true;
  if (!quiet) render();
  try {
    const sc = await callTool('app_get_usage_stats', {
      view: state.view,
      days: state.range,
      conversationId: state.selectedId || undefined,
      force,
    });
    if (sc) setData(sc);
    else if (!state.data) state.error = '宿主没有返回统计数据。';
  } catch (err) {
    state.error = describeError(err);
  } finally {
    inflight--;
    state.refreshing = false;
    render();
  }
}

async function fetchDetail(id) {
  if (PREVIEW) {
    // 预览模式：用 preload 注入的明细，方便离线做设计验收
    const map = window.__TD_PREVIEW_DETAIL__ || {};
    state.detail = map[id] || { ok: true, conversationId: id, steps: [], total: 0 };
    state.detailFor = id;
    state.detailLoadingId = null;
    render();
    return;
  }
  state.detailLoadingId = id;
  render();
  try {
    const sc = await callTool('app_get_conversation_detail', { conversationId: id, limit: 240 });
    if (sc?.ok === false) {
      state.detail = { ok: false, steps: [], total: 0, error: sc.error };
    } else {
      state.detail = sc;
    }
    state.detailFor = id;
  } catch (err) {
    state.detail = { ok: false, steps: [], total: 0, error: describeError(err) };
    state.detailFor = id;
  } finally {
    state.detailLoadingId = null;
    render();
  }
}

function describeError(err) {
  const msg = err?.message || String(err);
  if (/capabilit/i.test(msg)) return '宿主未授予 serverTools 能力，无法通过 app.callServerTool 取数。';
  return msg;
}

function persistPrefs(patch, delay = 350) {
  clearTimeout(prefsTimer);
  prefsTimer = setTimeout(async () => {
    try {
      await callTool('app_save_prefs', {
        view: state.view,
        range: state.range,
        sortKey: state.sortKey === 'metric' ? state.view : state.sortKey,
        selectedId: state.selectedId || '',
        hiddenCategories: state.hiddenCats,
        ...patch,
      });
    } catch {
      /* 偏好保存失败不影响浏览 */
    }
  }, delay);
}

/* ------------------------------------------------------------------ */
/* 图表悬停提示                                                        */
/* ------------------------------------------------------------------ */

let tip = null;

function ensureTip() {
  if (tip) return tip;
  tip = document.createElement('div');
  tip.className = 'td-tooltip';
  document.body.appendChild(tip);
  return tip;
}

let hoverAbort = null;

function wireChartHover() {
  const chart = root.querySelector('#td-chart');
  if (!chart) return;
  const series =
    state.range === 30 ? state.data?.month?.series : state.data?.week?.series;
  if (!series?.length) return;
  const view = state.view;
  const visible =
    state.view === 'estimate'
      ? ALL_CATS.filter(k => !state.hiddenCats.includes(k))
      : ALL_CATS;

  // 同一个容器会被反复重绘（resize / 切口径），旧的监听器必须一起清掉
  hoverAbort?.abort();
  hoverAbort = new AbortController();
  const signal = hoverAbort.signal;

  chart.addEventListener(
    'pointermove',
    ev => {
      const g = ev.target.closest('.td-bar');
      const el = ensureTip();
      if (!g) {
        el.classList.remove('show');
        chart.classList.remove('dim-hover');
        return;
      }
      const i = Number(g.dataset.i);
      const day = series[i];
      if (!day) return;

      chart.classList.add('dim-hover');
      for (const node of chart.querySelectorAll('.td-bar')) {
        node.classList.toggle('is-hot', node === g);
      }

      const rows =
        view === 'estimate'
          ? visible
              .filter(k => (day.categories?.[k] || 0) > 0)
              .map(
                k =>
                  `<div class="tt-r"><i style="--c:${catVar(k)}"></i>${labelOf(
                    k,
                  )}<b>${fmtCompact(day.categories[k])}</b></div>`,
              )
              .join('')
          : `<div class="tt-r"><i style="--c:var(--td-ring)"></i>${labelOfView(view)}<b>${fmtCompact(
              metricOf(day, view),
            )}</b></div>`;

      el.innerHTML =
        `<div class="tt-h">${fmtDayLong(day.date)}</div>` +
        rows +
        `<div class="tt-r" style="margin-top:3px;border-top:1px solid var(--td-border);padding-top:3px">合计<b>${fmtCompact(
          day.records
            ? view === 'chars'
              ? day.chars
              : view === 'billed'
                ? day.billed
                : day.estimate
            : 0,
        )}</b></div>` +
        (day.turns ? `<div class="tt-r">轮次<b>${day.turns}</b></div>` : '');

      el.classList.add('show');
      const pad = 12;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      let x = ev.clientX + pad;
      let y = ev.clientY - h - pad;
      if (x + w > window.innerWidth - 8) x = ev.clientX - w - pad;
      if (y < 8) y = ev.clientY + pad;
      el.style.left = Math.max(8, x) + 'px';
      el.style.top = Math.max(8, y) + 'px';
    },
    { signal },
  );

  chart.addEventListener(
    'pointerleave',
    () => {
      ensureTip().classList.remove('show');
      chart.classList.remove('dim-hover');
    },
    { signal },
  );
}

const CAT_VAR = {
  user: 'var(--cat-user)',
  thinking: 'var(--cat-thinking)',
  reply: 'var(--cat-reply)',
  tools: 'var(--cat-tools)',
  system: 'var(--cat-system)',
};
function catVar(key) {
  return CAT_VAR[key] || 'var(--td-text-3)';
}

function labelOf(key) {
  return CATEGORIES.find(c => c.key === key)?.label ?? key;
}
function labelOfView(view) {
  return view === 'chars' ? '字数' : view === 'billed' ? '真实' : '估算';
}

/* ------------------------------------------------------------------ */
/* 事件                                                                */
/* ------------------------------------------------------------------ */

function onRootClick(ev) {
  const backdrop = ev.target.closest('[data-action="close-quota"]');
  if (backdrop) {
    if (ev.target.closest('[data-stop]') && ev.target === backdrop) return;
    if (ev.target.closest('[data-action="save-quota"]')) return;
    if (!ev.target.closest('[data-stop]')) {
      state.quotaOpen = false;
      render();
      return;
    }
    return;
  }

  const el = ev.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;

  switch (action) {
    case 'refresh':
      if (!state.refreshing) fetchFull({ force: true });
      break;

    case 'set-view': {
      const v = el.dataset.view;
      if (!VIEWS[v] || v === state.view) break;
      state.view = v;
      render();
      persistPrefs();
      break;
    }

    case 'set-range': {
      const r = Number(el.dataset.range);
      if (!r || r === state.range) break;
      state.range = r;
      render();
      persistPrefs();
      break;
    }

    case 'toggle-cat': {
      const k = el.dataset.cat;
      if (!ALL_CATS.includes(k)) break;
      const has = state.hiddenCats.includes(k);
      if (has) state.hiddenCats = state.hiddenCats.filter(x => x !== k);
      else state.hiddenCats = [...state.hiddenCats, k];
      if (state.hiddenCats.length === ALL_CATS.length) state.hiddenCats = [];
      state.range = state.range;
      persistPrefs();
      root.innerHTML = renderApp(state);
      wireChartHover();
      break;
    }

    case 'sort': {
      const key = el.dataset.key;
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
      } else {
        state.sortKey = key;
        state.sortDir = 'desc';
      }
      persistPrefs();
      root.innerHTML = renderApp(state);
      wireChartHover();
      break;
    }

    case 'select-conv': {
      const id = el.dataset.id;
      if (!id) break;
      if (state.selectedId === id) {
        state.selectedId = null;
        state.detail = null;
        state.detailFor = null;
        render();
        persistPrefs();
        break;
      }
      state.selectedId = id;
      render();
      persistPrefs();
      fetchDetail(id);
      break;
    }

    case 'clear-selection':
      state.selectedId = null;
      state.detail = null;
      state.detailFor = null;
      render();
      persistPrefs();
      break;

    case 'open-quota':
      state.quotaOpen = true;
      render();
      break;

    case 'close-quota':
      state.quotaOpen = false;
      render();
      break;

    case 'save-quota':
      saveQuota();
      break;

    default:
      break;
  }
}

async function saveQuota() {
  state.quotaSaving = true;
  render();
  try {
    const weeklyReset = parseTimeInput(state.quotaDraft.weeklyReset);
    const fiveReset = parseTimeInput(state.quotaDraft.fiveReset);
    const sc = await callTool('app_save_quota_snapshot', {
      weekly: {
        percent: state.quotaDraft.weeklyPct,
        resetsAt: weeklyReset ? new Date(weeklyReset).toISOString() : state.quotaDraft.weeklyReset === '' ? '' : undefined,
      },
      fiveHour: {
        percent: state.quotaDraft.fivePct,
        resetsAt: fiveReset ? new Date(fiveReset).toISOString() : state.quotaDraft.fiveReset === '' ? '' : undefined,
      },
    });
    if (sc?.quota && state.data) {
      state.data = { ...state.data, quota: sc.quota };
    }
    state.quotaOpen = false;
  } catch (err) {
    state.error = describeError(err);
  } finally {
    state.quotaSaving = false;
    render();
  }
}

function onRootInput(ev) {
  const field = ev.target.dataset?.field;
  if (!field) return;
  const value = ev.target.type === 'range' ? Number(ev.target.value) : ev.target.value;
  state.quotaDraft[field] = ev.target.type === 'range' ? value : value;

  // 只更新旁边的读数，不整体重绘，避免拖动 range 时丢失焦点
  if (ev.target.type === 'range') {
    const label = ev.target.closest('.td-field')?.querySelector('label b');
    if (label) label.textContent = `${value}%`;
  }
}

function onRootKeydown(ev) {
  const row = ev.target.closest('tr[role="button"]');
  if (row && (ev.key === 'Enter' || ev.key === ' ')) {
    ev.preventDefault();
    row.click();
    return;
  }
  if (ev.key === 'Escape' && state.quotaOpen) {
    state.quotaOpen = false;
    render();
  }
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

function tick() {
  state.now = Date.now();
  for (const el of document.querySelectorAll('[data-countdown]')) {
    const raw = el.dataset.countdown;
    if (!raw) continue;
    // 服务端给的是毫秒时间戳，个别来源给 ISO 字符串，两种都要吃
    const target = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
    if (!Number.isFinite(target)) continue;
    const prefix = el.dataset.prefix ?? '';
    const text =
      target <= state.now ? '已重置' : prefix + relCountdown(target - state.now);
    if (el.textContent !== text) el.textContent = text;
  }
}

function relCountdown(ms) {
  let rest = Math.max(0, ms);
  const d = Math.floor(rest / 86400000);
  rest -= d * 86400000;
  const h = Math.floor(rest / 3600000);
  rest -= h * 3600000;
  const m = Math.floor(rest / 60000);
  const pad = v => String(v).padStart(2, '0');
  if (d > 0) return `${d} 天 ${pad(h)}:${pad(m)}`;
  if (h > 0) return `${pad(h)}:${pad(m)}:${pad(Math.floor((rest - m * 60000) / 1000))}`;
  return `${pad(m)}:${pad(Math.floor((rest - m * 60000) / 1000))}`;
}

/* ------------------------------------------------------------------ */
/* 预览模式：无宿主时的本地渲染（用于设计验收，不影响生产路径）        */
/* ------------------------------------------------------------------ */

const PREVIEW = typeof window !== 'undefined' ? window.__TD_PREVIEW__ : null;

async function boot() {
  document.addEventListener('click', onRootClick);
  document.addEventListener('input', onRootInput);
  document.addEventListener('keydown', onRootKeydown);
  setInterval(tick, 1000);

  if (PREVIEW) {
    const theme =
      (typeof window !== 'undefined' && window.__TD_PREVIEW_THEME__) ||
      (new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'light');
    applyDocumentTheme(theme);
    if (window.__TD_PREVIEW_VIEW__) state.view = window.__TD_PREVIEW_VIEW__;
    if (Number.isFinite(window.__TD_PREVIEW_RANGE__)) state.range = window.__TD_PREVIEW_RANGE__;
    if (window.__TD_PREVIEW_QUOTA__) state.quotaOpen = true;
    const select = window.__TD_PREVIEW_SELECT__;
    if (typeof select === 'string' && select) state.selectedId = select;
    setData(PREVIEW);
    // setData 会用载荷里的 view/days 覆盖，所以预览口径要在它之后设
    if (window.__TD_PREVIEW_VIEW__) state.view = window.__TD_PREVIEW_VIEW__;
    if (Number.isFinite(window.__TD_PREVIEW_RANGE__)) state.range = window.__TD_PREVIEW_RANGE__;
    if (state.selectedId) fetchDetail(state.selectedId);
    else render();
    if (state.quotaOpen) render();
    return;
  }

  render(); // 骨架

  app = new App({ name: 'Token 统计', version: '1.0.0' }, {});

  // —— 先注册，再连接 ——
  app.ontoolinput = () => {
    if (!state.data) render();
  };

  app.ontoolresult = result => {
    const sc = result?.structuredContent;
    if (!sc) return;

    if (sc.fallback) {
      // 入口工具返回的瘦身载荷：先画出来，再补全量数据
      setData({ ...sc, conversations: sc.conversations || [] });
      fetchFull({ quiet: true });
      return;
    }
    if (sc.conversations && sc.coverage && sc.totals) {
      setData(sc);
      return;
    }
    if (sc.ok === true && sc.quota) {
      if (state.data) state.data = { ...state.data, quota: sc.quota };
      render();
    }
  };

  app.ontoolcancelled = () => {
    state.refreshing = false;
    render();
  };

  app.onhostcontextchanged = ctx => applyHostContext(ctx);

  try {
    await app.connect(new PostMessageTransport(window.parent, window.parent));
  } catch (err) {
    state.error = `无法与宿主建立 MCP App 连接：${err?.message || err}`;
    render();
    return;
  }

  applyHostContext(app.getHostContext());
  state.caps = app.getHostCapabilities() || {};

  // 宿主通常会在连接后立刻投递 ontoolresult；若没有（例如从侧边栏冷启动），
  // 主动拉一次，避免空白屏。
  setTimeout(() => {
    if (!state.data) fetchFull({ quiet: true });
  }, 900);
}

boot();
