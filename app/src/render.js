/* render.js — 纯函数式 HTML 构造：状态进，字符串出 */

import {
  VIEWS,
  countdown,
  escapeHtml as esc,
  fmtCompact,
  fmtDateTime,
  fmtDayLabel,
  fmtDayLong,
  fmtNum,
  fmtPct,
  fmtRelative,
  metricOf,
  pct,
  toLocalInput,
} from './format.js';
import { icons } from './icons.js';
import {
  CATEGORIES,
  categoryBarSVG,
  categoryColor,
  categoryLabel,
  lineChartSVG,
  ringSVG,
  sparklineSVG,
} from './charts.js';

const ALL_CATS = CATEGORIES.map(c => c.key);

/**
 * 「当前对话」KPI 跟随用户选中的对话；没选中时回落到服务端给的消费最高对话。
 */
export function currentOf(state) {
  const d = state.data;
  const list = d?.conversations;
  const sel = state.selectedId && Array.isArray(list)
    ? list.find(c => c.id === state.selectedId)
    : null;
  if (!sel) return d?.kpis?.current || null;
  const first = sel.contextPoints?.[0]?.prompt ?? 0;
  return {
    id: sel.id,
    short: sel.short,
    title: sel.title,
    estimate: sel.estimate,
    billed: sel.billed,
    chars: sel.chars,
    categories: sel.categories,
    turns: sel.turns,
    steps: sel.steps,
    growth: {
      multiplier: first > 0 && sel.peakPrompt ? sel.peakPrompt / first : null,
    },
  };
}

function unitOf(view) {
  return view === 'chars' ? '字' : 'tokens';
}

function bigValue(n, view) {
  return view === 'chars' ? fmtCompact(n) : fmtCompact(n);
}

/* ===================================================================== */
/* 顶栏                                                                    */
/* ===================================================================== */

function topBar(state) {
  const d = state.data;
  const cov = d?.coverage;
  const sub = d
    ? `${cov?.conversations ?? 0} 个对话 · ${fmtNum(cov?.records ?? 0)} 条记录 · ${fmtRelative(
        Date.parse(d.generatedAt),
        state.now,
      )}更新`
    : '正在读取本地日志…';

  return `
<header class="td-top">
  <div class="td-brand">
    <span class="td-mark">${icons.logo}</span>
    <div class="td-title">
      <b>Token 统计</b>
      <span class="td-sub">${esc(sub)}</span>
    </div>
  </div>
  <div class="td-top-actions">
    <div class="td-seg" role="group" aria-label="计价口径">
      ${Object.values(VIEWS)
        .map(
          v => `<button type="button" data-action="set-view" data-view="${v.key}"
            aria-pressed="${state.view === v.key}">${v.short}</button>`,
        )
        .join('')}
    </div>
    <button class="td-btn" type="button" data-action="refresh"
      title="重新解析本地日志" ${state.refreshing ? 'disabled' : ''}>
      <span class="${state.refreshing ? 'td-spin' : ''}">${icons.refresh}</span>
      <span class="hide-narrow">刷新</span>
    </button>
  </div>
</header>`;
}

/* ===================================================================== */
/* 额度卡                                                                  */
/* ===================================================================== */

function quotaCard(state) {
  const q = state.data?.quota;
  const now = state.now;

  if (!q || !q.present) {
    return `
<section class="td-card">
  <div class="td-card-head">
    <h2>Gemini 额度概览</h2>
    <span class="td-hint">外部导入 / 手动同步</span>
  </div>
  <div class="td-empty">
    <span class="icon">${icons.coin}</span>
    <b>还没有额度数据</b>
    <p>本看板不探测任何本地端口或私有接口。额度信息来自一个可选文件：<br>
      <code>${esc(q?.file || '${PLUGIN_DATA}/quota_cache.json')}</code><br>
      由外部 CLI（如 <code>antigravity-usage</code>）写入，或在这里手动校准一次。</p>
    <button class="td-btn is-primary" type="button" data-action="open-quota">${icons.edit}手动校准</button>
  </div>
  ${q?.error ? `<div class="td-note" style="color:var(--td-danger)">${esc(q.error)}</div>` : ''}
</section>`;
  }

  const weekly = q.weekly || {};
  const five = q.fiveHour || {};
  const weekPct = weekly.percent;
  const fivePct = five.percent;
  const weekReset = weekly.resetsAt;
  const fiveReset = five.resetsAt;
  const meterClass = p => (p >= 90 ? 'bad' : p >= 75 ? 'warn' : '');

  return `
<section class="td-card">
  <div class="td-card-head">
    <h2>Gemini 额度概览</h2>
    <span class="td-hint">${esc(q.source || 'quota_cache.json')}</span>
    <button class="td-btn is-ghost" type="button" data-action="open-quota" title="手动校准">${icons.edit}</button>
  </div>
  <div class="td-card-body">
    <div class="td-quota">
      <div class="td-ring" title="本周额度使用率">
        ${ringSVG(weekPct)}
        <span class="td-ring-label">${weekPct == null ? '—' : Math.round(weekPct) + '%'}</span>
      </div>
      <div class="td-quota-block">
        <span class="k">本周额度</span>
        <span class="v">${weekPct == null ? '未提供' : fmtPct(weekPct, 1)}</span>
        <div class="td-meter ${meterClass(weekPct ?? 0)}"><i style="width:${Math.min(100, weekPct ?? 0)}%"></i></div>
        <span class="s" ${
          weekReset ? `data-countdown="${weekReset}" data-prefix="重置于 "` : ''
        }>${weekReset ? '重置于 ' + countdown(weekReset, now) : '未设置重置时间'}</span>
      </div>
      <div class="td-quota-block">
        <span class="k">5 小时滚动</span>
        <span class="v">${fivePct == null ? '未提供' : fmtPct(fivePct, 1)}</span>
        <div class="td-meter ${meterClass(fivePct ?? 0)}"><i style="width:${Math.min(100, fivePct ?? 0)}%"></i></div>
        <span class="s" ${
          fiveReset ? `data-countdown="${fiveReset}" data-prefix="重置于 "` : ''
        }>${fiveReset ? '重置于 ' + countdown(fiveReset, now) : '未设置重置时间'}</span>
      </div>
    </div>
    ${
      q.updatedAt
        ? `<div class="td-note">快照更新于 ${esc(fmtDateTime(q.updatedAt))}${
            q.plan ? ' · ' + esc(q.plan) : ''
          }</div>`
        : ''
    }
  </div>
</section>`;
}

/* ===================================================================== */
/* KPI                                                                     */
/* ===================================================================== */

function kpiCard({ label, accent, value, unit, sub, spark }) {
  return `
<div class="td-kpi" style="--kpi-accent:${accent}">
  <div class="td-kpi-label"><i></i>${esc(label)}</div>
  <div class="td-kpi-value"><b>${esc(value)}</b><small>${esc(unit)}</small></div>
  <div class="td-kpi-sub">${sub}</div>
  ${spark || ''}
</div>`;
}

function kpis(state) {
  const d = state.data;
  if (!d) return '';
  const view = state.view;
  const unit = unitOf(view);
  const cur = currentOf(state);
  const week = d.kpis?.week;
  const month = d.kpis?.month;

  const curValue = cur ? metricOf(cur, view) : 0;
  const weekValue = week ? metricOf(week, view) : 0;
  const monthValue = month ? metricOf(month, view) : 0;
  const dailyAvg = month && month.activeDays ? monthValue / month.activeDays : 0;

  const growthChip =
    cur?.growth?.multiplier && cur.growth.multiplier > 1.05
      ? `<span class="td-chip ring">上下文 ${cur.growth.multiplier.toFixed(1)}×</span>`
      : '';

  const weekSpark = sparklineSVG(
    (d.week?.series || []).map(x => metricOf(x, view)),
    { w: 74, h: 20 },
  );
  const monthSpark = sparklineSVG(
    (d.month?.series || []).map(x => metricOf(x, view)),
    { w: 74, h: 20 },
  );

  const quotaCard2 = (() => {
    const q = d.quota;
    if (!q?.present) {
      return kpiCard({
        label: '额度',
        accent: 'var(--td-warning)',
        value: '未配置',
        unit: '',
        sub: `<span class="td-chip warn">quota_cache.json</span>
          <button class="td-btn is-ghost" style="height:18px;padding:0 4px;font-size:10.5px"
            type="button" data-action="open-quota">设置</button>`,
      });
    }
    const p = q.weekly?.percent;
    const reset = q.weekly?.resetsAt || q.fiveHour?.resetsAt;
    return kpiCard({
      label: '本周额度已用',
      accent: p >= 90 ? 'var(--td-danger)' : p >= 75 ? 'var(--td-warning)' : 'var(--td-success)',
      value: p == null ? '—' : String(Math.round(p)),
      unit: p == null ? '' : '%',
      sub: reset
        ? `<span class="td-chip">重置 <span class="cd"
            data-countdown="${reset}" data-prefix=""></span></span>`
        : `<span class="td-chip">${esc(q.source || '已同步')}</span>`,
    });
  })();

  return `
<div class="td-kpis">
  ${kpiCard({
    label: `当前对话 · ${cur ? cur.short : '无'}`,
    accent: 'var(--td-ring)',
    value: bigValue(curValue, view),
    unit,
    sub: cur
      ? `<span title="${esc(cur.title)}" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%">${esc(
          cur.title,
        )}</span>`
      : '<span>暂无数据</span>',
    spark: growthChip ? `<div style="margin-top:6px">${growthChip}</div>` : '',
  })}
  ${kpiCard({
    label: '近 7 天',
    accent: 'var(--cat-reply)',
    value: bigValue(weekValue, view),
    unit,
    sub: `<span class="td-chip ${week?.activeDays ? 'ok' : ''}">${week?.activeDays ?? 0}/${
      week?.days ?? 7
    } 天活跃</span>`,
    spark: `<div style="margin-top:5px">${weekSpark}</div>`,
  })}
  ${kpiCard({
    label: '近 30 天',
    accent: 'var(--cat-thinking)',
    value: bigValue(monthValue, view),
    unit,
    sub: `<span>日均 ${esc(fmtCompact(dailyAvg))} · ${month?.activeDays ?? 0} 天有记录</span>`,
    spark: `<div style="margin-top:5px">${monthSpark}</div>`,
  })}
  ${quotaCard2}
</div>`;
}

/* ===================================================================== */
/* 趋势图                                                                  */
/* ===================================================================== */

function trendCard(state) {
  const d = state.data;
  if (!d) return '';
  const view = state.view;
  const range = state.range;
  const totals = range === 30 ? d.month?.totals : d.week?.totals;
  const visible = state.hiddenCats.length ? ALL_CATS.filter(k => !state.hiddenCats.includes(k)) : ALL_CATS;

  const peak = totals?.peakDay;

  const legend =
    view === 'estimate'
      ? `<div class="td-legend">${CATEGORIES.map(
          c => `<button type="button" data-action="toggle-cat" data-cat="${c.key}"
            aria-pressed="${visible.includes(c.key)}" style="--c:${c.color}">
            <i></i>${c.label}</button>`,
        ).join('')}</div>`
      : '';

  const note =
    view === 'estimate'
      ? `基于本地日志估算${
          d.estimator?.fitted
            ? `（已用 ${d.estimator.samples} 条真实 usage 样本校准，误差约 ${(
                (d.estimator.mape || 0) * 100
              ).toFixed(1)}%）`
            : '（内置系数）'
        }`
      : view === 'billed'
        ? '真实 usage 字段：每轮 prompt（含缓存命中）+ 输出 token 之和'
        : '原始字符数，不做任何 token 建模';

  // 图表本体由 main.js 按容器实际像素宽渲染（见 paintChart），
  // 这样坐标轴文字不会被等比缩放压到 5px。
  return `
<section class="td-card">
  <div class="td-card-head">
    <h2>每日消耗</h2>
    <div class="td-seg sm" role="group" aria-label="时间范围">
      <button type="button" data-action="set-range" data-range="7" aria-pressed="${range === 7}">7 天</button>
      <button type="button" data-action="set-range" data-range="30" aria-pressed="${range === 30}">30 天</button>
    </div>
  </div>
  ${legend}
  <div class="td-chart" id="td-chart" data-height="${range === 30 ? 180 : 196}"></div>
  <div class="td-note">
    <b>${esc(note)}</b>
    ${
      peak
        ? ` · 峰值 ${esc(fmtDayLong(peak.date))} ${esc(fmtCompact(chartTotalOf(peak, view)))}`
        : ''
    }
  </div>
</section>`;
}

function chartTotalOf(day, view) {
  return view === 'chars' ? day.chars : view === 'billed' ? day.billed : day.estimate;
}

/* ===================================================================== */
/* 排行榜                                                                  */
/* ===================================================================== */

function sortArrow(state, key) {
  if (state.sortKey !== key) return '<span class="sort">↕</span>';
  return `<span class="sort">${state.sortDir === 'asc' ? '↑' : '↓'}</span>`;
}

function ariaSort(state, key) {
  if (state.sortKey !== key) return 'none';
  return state.sortDir === 'asc' ? 'ascending' : 'descending';
}

function leaderboard(state) {
  const d = state.data;
  if (!d) return '';

  const view = state.view;
  const rows = sortedConversations(state);
  const totalMetric = rows.reduce((a, c) => a + metricOf(c, view), 0) || 1;

  const body = rows
    .map((c, i) => {
      const value = metricOf(c, view);
      const share = pct(value, totalMetric);
      const visible = state.hiddenCats.length
        ? ALL_CATS.filter(k => !state.hiddenCats.includes(k))
        : ALL_CATS;
      const selected = c.id === state.selectedId;
      return `
<tr data-action="select-conv" data-id="${esc(c.id)}" class="${selected ? 'is-selected' : ''}"
    tabindex="0" role="button" aria-pressed="${selected}">
  <td><span class="td-rank ${i === 0 ? 'top1' : i === 1 ? 'top2' : i === 2 ? 'top3' : ''}">${i + 1}</span></td>
  <td>
    <div class="td-conv">
      <span class="t" title="${esc(c.title)}">${esc(c.title)}</span>
      <span class="m">${esc(c.short)}${c.models?.length ? ' · ' + esc(c.models[0].replace(/^gemini-/, '')) : ''}</span>
      ${categoryBarSVG(c.categories, visible)}
    </div>
  </td>
  <td class="col-spark">${sparklineSVG((c.spark || []).map(x => x.v), { w: 58, h: 16 })}</td>
  <td class="col-turns num">${c.turns}</td>
  <td class="num">
    <div style="font-weight:600">${esc(fmtCompact(value))}</div>
    <div style="font-size:10px;color:var(--td-text-3)">${share.toFixed(1)}%</div>
  </td>
  <td class="col-time num" style="font-size:10.5px;color:var(--td-text-3)">
    ${esc(fmtRelative(c.lastAt, state.now))}
  </td>
</tr>`;
    })
    .join('');

  return `
<section class="td-card">
  <div class="td-card-head">
    <h2>对话排行</h2>
    <span class="td-hint">${rows.length} 个 · 点击展开明细</span>
  </div>
  <div style="overflow:auto;max-height:${state.selectedId ? '32vh' : '46vh'}">
    <table class="td-table">
      <thead>
        <tr>
          <th style="width:28px">#</th>
          <th data-action="sort" data-key="title" aria-sort="${ariaSort(state, 'title')}">对话 ${sortArrow(
            state,
            'title',
          )}</th>
          <th class="col-spark" style="width:64px">近 30 天</th>
          <th class="col-turns num" style="width:44px" data-action="sort" data-key="turns" aria-sort="${ariaSort(
            state,
            'turns',
          )}">轮次 ${sortArrow(state, 'turns')}</th>
          <th class="num" style="width:74px" data-action="sort" data-key="metric" aria-sort="${ariaSort(
            state,
            'metric',
          )}">Token ${sortArrow(state, 'metric')}</th>
          <th class="col-time num" style="width:84px" data-action="sort" data-key="lastAt" aria-sort="${ariaSort(
            state,
            'lastAt',
          )}">活跃 ${sortArrow(state, 'lastAt')}</th>
        </tr>
      </thead>
      <tbody>${body}</tbody>
    </table>
  </div>
  ${state.selectedId ? detailPanel(state) : ''}
</section>`;
}

function sortedConversations(state) {
  const d = state.data;
  const list = [...(d?.conversations || [])];
  const key = state.sortKey;
  const dir = state.sortDir === 'asc' ? 1 : -1;
  const view = state.view;
  list.sort((a, b) => {
    if (key === 'title') return a.title.localeCompare(b.title, 'zh-CN') * dir;
    if (key === 'turns') return (a.turns - b.turns) * dir;
    if (key === 'lastAt') return ((a.lastAt || 0) - (b.lastAt || 0)) * dir;
    return (metricOf(a, view) - metricOf(b, view)) * dir;
  });
  return list;
}

/* ===================================================================== */
/* 单对话明细                                                              */
/* ===================================================================== */

function detailPanel(state) {
  const d = state.data;
  const conv = d?.conversations?.find(c => c.id === state.selectedId);
  if (!conv) return '';

  const detail = state.detail && state.detailFor === conv.id ? state.detail : null;
  const loading = state.detailLoadingId === conv.id;
  const view = state.view;

  const steps = detail?.steps ? [...detail.steps].reverse() : [];
  const contextPoints = (conv.contextPoints || []).map(p => ({ v: p.prompt }));

  const catTotal = ALL_CATS.reduce((a, k) => a + (conv.categories?.[k] || 0), 0) || 1;
  const visible = ALL_CATS;

  const stepRows = steps
    .slice(0, 260)
    .map(s => {
      const typeClass =
        s.type === 'USER_INPUT'
          ? 'user'
          : s.type === 'PLANNER_RESPONSE'
            ? 'model'
            : s.failed
              ? 'bad'
              : 'tool';
      const amt = view === 'chars' ? s.chars : s.billed ?? s.estimate;
      const amtLabel = view === 'chars' ? '字' : 'tok';
      return `<div class="td-step">
        <span class="n">${s.step}</span>
        <div class="body">
          <div class="top">
            <span class="typ ${typeClass}">${esc(shortType(s.type))}</span>
            ${s.model ? `<span style="font-size:9.5px;color:var(--td-text-3)">${esc(
              s.model.replace(/^gemini-/, ''),
            )}</span>` : ''}
            ${s.prompt ? `<span style="font-size:9.5px;color:var(--td-text-3)">ctx ${esc(
              fmtCompact(s.prompt),
            )}</span>` : ''}
          </div>
          ${s.preview ? `<div class="pv" title="${esc(s.preview)}">${esc(s.preview.slice(0, 68))}</div>` : ''}
        </div>
        <span class="amt">${esc(fmtCompact(amt))}<small> ${amtLabel}</small></span>
      </div>`;
    })
    .join('');

  return `
<div class="td-detail">
  <div class="td-detail-head">
    <div class="grow">
      <h3 title="${esc(conv.title)}">${esc(conv.title)}</h3>
      <p>${esc(conv.id)}${
        conv.models?.length ? ' · ' + esc(conv.models.join(' / ')) : ''
      } · 最近 ${esc(fmtRelative(conv.lastAt, state.now))}</p>
    </div>
    <button class="td-btn is-ghost" type="button" data-action="clear-selection" title="收起">${icons.x}</button>
  </div>

  <div class="td-statgrid">
    <div><span>估算 Token</span><b>${esc(fmtCompact(conv.estimate))}</b></div>
    <div><span>真实字段</span><b>${esc(fmtCompact(conv.billed))}</b></div>
    <div><span>原始字数</span><b>${esc(fmtCompact(conv.chars))}</b></div>
    <div><span>轮次 / 步数</span><b>${conv.turns} / ${conv.steps}</b></div>
    <div><span>上下文峰值</span><b>${esc(fmtCompact(conv.peakPrompt))}</b></div>
    <div><span>真值覆盖率</span><b>${Math.round((conv.realShare || 0) * 100)}%</b></div>
  </div>

  ${
    contextPoints.length > 1
      ? `<div style="margin:0 0 10px">
          <div style="font-size:10.5px;color:var(--td-text-3);margin-bottom:2px">上下文增长（每轮 prompt = input + cache）</div>
          <div style="height:56px">${lineChartSVG(contextPoints, { w: 660, h: 56 })}</div>
        </div>`
      : ''
  }

  <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
    <span style="font-size:10.5px;color:var(--td-text-3)">分类构成（估算）</span>
    <div style="flex:1" title="分类占比"></div>
  </div>
  <div style="display:flex;flex-wrap:wrap;gap:4px 12px;margin-bottom:10px">
    ${visible
      .map(
        k => `<span style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;color:var(--td-text-2)">
          <i style="width:7px;height:7px;border-radius:2px;background:${categoryColor(k)};display:inline-block"></i>
          ${categoryLabel(k)} ${pct(conv.categories?.[k] || 0, catTotal).toFixed(1)}%
        </span>`,
      )
      .join('')}
  </div>

  ${
    loading
      ? `<div class="td-skel" style="height:120px"></div>`
      : steps.length
        ? `<div class="td-steps">${stepRows}</div>
           ${
             detail?.truncated
               ? `<div class="td-note">仅显示最近 ${detail.steps.length} / ${detail.total} 步</div>`
               : `<div class="td-note">共 ${detail.total} 步 · 最新在上</div>`
           }`
        : `<div class="td-empty"><span class="icon">${icons.info}</span><p>没有可展示的分步记录。</p></div>`
  }
</div>`;
}

function shortType(type) {
  switch (type) {
    case 'USER_INPUT':
      return '用户';
    case 'PLANNER_RESPONSE':
      return '模型';
    case 'GENERIC':
      return '工具';
    case 'SYSTEM_MESSAGE':
      return '系统';
    case 'ERROR_MESSAGE':
      return '错误';
    case 'CHECKPOINT':
      return '检查点';
    default:
      return String(type || '?').slice(0, 4);
  }
}

/* ===================================================================== */
/* 额度校准弹窗                                                            */
/* ===================================================================== */

function quotaModal(state) {
  const q = state.data?.quota;
  const draft = state.quotaDraft;
  return `
<div class="td-modal-back" data-action="close-quota">
  <div class="td-modal" role="dialog" aria-modal="true" aria-label="手动校准额度" data-stop="1">
    <h3>手动校准额度</h3>
    <p class="desc">写入 <code style="font-family:ui-monospace,monospace;font-size:10.5px">quota_cache.json</code>。
       与外部 CLI 共用同一份文件，只覆盖你填写过的字段。</p>

    <div class="td-field">
      <label>本周额度已用 <b>${draft.weeklyPct == null ? '—' : draft.weeklyPct + '%'}</b></label>
      <input type="range" min="0" max="100" step="1" data-field="weeklyPct" value="${draft.weeklyPct ?? 0}">
    </div>
    <div class="td-field">
      <label>本周重置时间</label>
      <input type="datetime-local" data-field="weeklyReset" value="${esc(draft.weeklyReset)}">
    </div>

    <div class="td-divider"></div>

    <div class="td-field">
      <label>5 小时滚动已用 <b>${draft.fivePct == null ? '—' : draft.fivePct + '%'}</b></label>
      <input type="range" min="0" max="100" step="1" data-field="fivePct" value="${draft.fivePct ?? 0}">
    </div>
    <div class="td-field">
      <label>5 小时窗口重置时间</label>
      <input type="datetime-local" data-field="fiveReset" value="${esc(draft.fiveReset)}">
    </div>

    ${
      q?.present
        ? `<div class="td-note" style="padding:0">当前快照：${esc(q.source || '未知来源')} · ${
            q.updatedAt ? esc(fmtDateTime(q.updatedAt)) : '无时间'
          }</div>`
        : ''
    }

    <div class="td-modal-actions">
      <button class="td-btn" type="button" data-action="close-quota">取消</button>
      <button class="td-btn is-primary" type="button" data-action="save-quota"
        ${state.quotaSaving ? 'disabled' : ''}>${state.quotaSaving ? '保存中…' : '保存'}</button>
    </div>
  </div>
</div>`;
}

/* ===================================================================== */
/* 骨架 / 错误                                                             */
/* ===================================================================== */

function skeleton() {
  return `
<div class="td-app">
  <header class="td-top">
    <div class="td-brand">
      <span class="td-mark">${icons.logo}</span>
      <div class="td-title"><b>Token 统计</b><span class="td-sub">正在连接宿主…</span></div>
    </div>
  </header>
  <div class="td-kpis">
    ${Array.from({ length: 4 })
      .map(
        () => `<div class="td-kpi"><div class="td-skel" style="height:11px;width:52%"></div>
        <div class="td-skel" style="height:26px;width:74%;margin-top:8px"></div>
        <div class="td-skel" style="height:10px;width:40%;margin-top:8px"></div></div>`,
      )
      .join('')}
  </div>
  <div class="td-card"><div class="td-card-body">
    <div class="td-skel" style="height:170px"></div>
  </div></div>
  <div class="td-card"><div class="td-card-body">
    ${Array.from({ length: 6 })
      .map(() => `<div class="td-skel" style="height:22px;margin-bottom:7px"></div>`)
      .join('')}
  </div></div>
</div>`;
}

function errorState(state) {
  return `
<div class="td-app">
  <header class="td-top">
    <div class="td-brand">
      <span class="td-mark">${icons.logo}</span>
      <div class="td-title"><b>Token 统计</b><span class="td-sub">读取失败</span></div>
    </div>
    <div class="td-top-actions">
      <button class="td-btn" type="button" data-action="refresh">${icons.refresh}重试</button>
    </div>
  </header>
  <div class="td-card"><div class="td-empty">
    <span class="icon" style="background:color-mix(in oklab, var(--td-danger) 14%, transparent);color:var(--td-danger)">${icons.alert}</span>
    <b>无法读取统计数据</b>
    <p>${esc(state.error)}</p>
    <p style="color:var(--td-text-3)">插件只读解析 Antigravity 本地日志目录，请确认它存在且当前用户可读。</p>
  </div></div>
</div>`;
}

/* ===================================================================== */
/* 组装                                                                    */
/* ===================================================================== */

export function renderApp(state) {
  if (state.error && !state.data) return errorState(state);
  if (!state.data) return skeleton();

  const d = state.data;
  const warn = d.error
    ? `<section class="td-card"><div class="td-empty">
        <span class="icon" style="background:color-mix(in oklab, var(--td-warning) 16%, transparent);color:var(--td-warning)">${icons.alert}</span>
        <b>数据不完整</b><p>${esc(d.error)}</p>
      </div></section>`
    : '';

  const empty = (d.conversations || []).length === 0
    ? `<section class="td-card"><div class="td-empty">
        <span class="icon">${icons.database}</span>
        <b>还没有对话日志</b>
        <p>在 <code>${esc(d.brainDir || '')}</code> 下没有找到可解析的 <code>transcript.jsonl</code>。<br>
           先用 Antigravity 聊一次，再点刷新。</p>
        <button class="td-btn is-primary" type="button" data-action="refresh">${icons.refresh}重新扫描</button>
      </div></section>`
    : '';

  return `
<div class="td-app">
  ${topBar(state)}
  ${warn}
  ${quotaCard(state)}
  ${kpis(state)}
  ${d.conversations?.length ? trendCard(state) : ''}
  ${d.conversations?.length ? leaderboard(state) : empty}
  ${footerNote(state)}
  ${state.quotaOpen ? quotaModal(state) : ''}
</div>`;
}

function footerNote(state) {
  const d = state.data;
  const est = d.estimator || {};
  const noServerTools = state.caps && state.caps.serverTools === false;
  return `
<div class="td-note" style="padding:2px 4px 0;font-size:10px">
  <b>数据来源</b>：本地 <code style="font-family:ui-monospace,monospace">transcript.jsonl</code> 只读解析（未访问任何本地端口或私有接口）。
  估算模型 ${est.cjkPerChar?.toFixed(2)} token/CJK 字 · ${est.nonCjkPerChar?.toFixed(2)} token/字符${
    est.fitted ? '，已用真实 usage 校准' : '，未校准'
  }。
  真实字段覆盖 ${Math.round((d.coverage?.realRecordShare || 0) * 100)}% 的记录。
  ${
    noServerTools
      ? '<br><b style="color:var(--td-warning)">宿主未授予 serverTools 能力</b>，刷新与明细拉取不可用。'
      : ''
  }
</div>`;
}
