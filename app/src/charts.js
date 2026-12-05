/* charts.js — 纯原生 SVG 图表，零依赖、零外链 */

import { fmtCompact, fmtDayLabel, fmtNum, metricOf, pct } from './format.js';
import { esc } from './icons.js';

export const CATEGORIES = [
  { key: 'user', label: '用户输入', color: 'var(--cat-user)' },
  { key: 'thinking', label: '思考', color: 'var(--cat-thinking)' },
  { key: 'reply', label: '回复', color: 'var(--cat-reply)' },
  { key: 'tools', label: '工具', color: 'var(--cat-tools)' },
  { key: 'system', label: '系统', color: 'var(--cat-system)' },
];

const byKey = new Map(CATEGORIES.map(c => [c.key, c]));
export const categoryColor = key => byKey.get(key)?.color ?? 'var(--td-text-3)';
export const categoryLabel = key => byKey.get(key)?.label ?? key;

/** 只在顶部圆角的竖条。 */
function barPath(x, y, w, h, r = 3) {
  const rr = Math.max(0, Math.min(r, h, w / 2));
  if (h <= 0.4) return '';
  return (
    `M${x.toFixed(2)},${(y + h).toFixed(2)}` +
    `L${x.toFixed(2)},${(y + rr).toFixed(2)}` +
    `Q${x.toFixed(2)},${y.toFixed(2)} ${(x + rr).toFixed(2)},${y.toFixed(2)}` +
    `L${(x + w - rr).toFixed(2)},${y.toFixed(2)}` +
    `Q${(x + w).toFixed(2)},${y.toFixed(2)} ${(x + w).toFixed(2)},${(y + rr).toFixed(2)}` +
    `L${(x + w).toFixed(2)},${(y + h).toFixed(2)}Z`
  );
}

function niceCeil(v) {
  if (!Number.isFinite(v) || v <= 0) return 10;
  const exp = Math.floor(Math.log10(v));
  const base = Math.pow(10, exp);
  const norm = v / base;
  const step = norm <= 1 ? 1 : norm <= 1.5 ? 1.5 : norm <= 2 ? 2 : norm <= 3 ? 3 : norm <= 5 ? 5 : norm <= 7.5 ? 7.5 : 10;
  return step * base;
}

/**
 * 每日消耗柱状图。
 * view === 'estimate' 时按分类堆叠，其它口径为单色柱。
 *
 * 关键：viewBox 直接用**真实像素宽度**，这样 1 user unit = 1 css px，
 * 坐标轴文字永远是 10px，不会跟着容器缩到 5px 看不清。
 */
export function barChartSVG({ series, view = 'estimate', visibleCats = [], width = 600, height = 190 }) {
  const W = Math.max(240, Math.round(width));
  const H = height;
  const padL = 40;
  const padR = 8;
  const padT = 14;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = series.length;
  if (!n || plotW <= 20) return '';

  const stacked = view === 'estimate';
  const cats = stacked ? CATEGORIES.map(c => c.key).filter(k => visibleCats.includes(k)) : [];

  const totals = series.map(d =>
    stacked ? cats.reduce((acc, k) => acc + (d.categories?.[k] || 0), 0) : metricOf(d, view),
  );
  const rawMax = Math.max(...totals, 1);
  const yMax = niceCeil(rawMax);

  const slot = plotW / n;
  const barW = Math.max(3, Math.min(26, slot * 0.62));

  const parts = [];
  parts.push(`<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="每日消耗趋势">`);

  // 网格 + Y 轴标签
  const ticks = 4;
  for (let i = 0; i <= ticks; i++) {
    const value = (yMax / ticks) * i;
    const y = padT + plotH - (value / yMax) * plotH;
    parts.push(
      `<line class="td-grid-line" x1="${padL}" y1="${y.toFixed(2)}" x2="${W - padR}" y2="${y.toFixed(2)}"/>`,
    );
    parts.push(
      `<text class="td-axis-text" x="${padL - 7}" y="${(y + 3.4).toFixed(2)}" text-anchor="end">${esc(
        fmtCompact(value),
      )}</text>`,
    );
  }

  // X 轴标签：从右往左等距取样，保证最后一天一定有标签且不会和它重叠
  const labelEvery = n <= 8 ? 1 : Math.ceil(n / 8);
  const labelIdx = new Set();
  for (let i = n - 1; i >= 0; i -= labelEvery) labelIdx.add(i);
  series.forEach((d, i) => {
    if (!labelIdx.has(i)) return;
    const x = padL + slot * i + slot / 2;
    parts.push(
      `<text class="td-axis-text" x="${x.toFixed(2)}" y="${H - 6}" text-anchor="middle">${esc(
        fmtDayLabel(d.date),
      )}</text>`,
    );
  });

  // 柱
  series.forEach((d, i) => {
    const x = padL + slot * i + (slot - barW) / 2;
    const baseY = padT + plotH;
    let cursor = baseY;
    const segs = [];

    if (stacked) {
      const nonZero = cats.filter(k => (d.categories?.[k] || 0) > 0);
      const topKey = nonZero[nonZero.length - 1];
      nonZero.forEach(key => {
        const value = d.categories[key];
        const h = (value / yMax) * plotH;
        cursor -= h;
        segs.push(
          key === topKey
            ? `<path class="td-bar-seg" d="${barPath(x, cursor, barW, h)}" fill="${categoryColor(key)}"/>`
            : `<rect class="td-bar-seg" x="${x.toFixed(2)}" y="${cursor.toFixed(2)}" width="${barW.toFixed(
                2,
              )}" height="${h.toFixed(2)}" fill="${categoryColor(key)}"/>`,
        );
      });
    } else {
      const value = totalValue(d, view);
      if (value > 0) {
        const h = (value / yMax) * plotH;
        cursor = baseY - h;
        segs.push(
          `<path class="td-bar-seg" d="${barPath(x, cursor, barW, h)}" fill="var(--td-ring)" opacity="0.92"/>`,
        );
      }
    }

    parts.push(
      `<g class="td-bar" data-i="${i}"><title>${esc(d.date)} · ${esc(fmtNum(totals[i]))}</title>` +
        segs.join('') +
        `<rect x="${(padL + slot * i).toFixed(2)}" y="${padT}" width="${slot.toFixed(
          2,
        )}" height="${plotH}" fill="transparent"/></g>`,
    );
  });

  // 基线
  parts.push(
    `<line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="var(--td-border)" stroke-width="1"/>`,
  );
  parts.push('</svg>');
  return parts.join('');
}

function totalValue(day, view) {
  if (view === 'chars') return day.chars || 0;
  if (view === 'billed') return day.billed || 0;
  return day.estimate || 0;
}

export function chartTotal(day, view) {
  return totalValue(day, view);
}

/** 折线 + 面积，用于上下文增长。 */
export function lineChartSVG(points, { w = 660, h = 108, color = 'var(--td-ring)' } = {}) {
  const values = points.map(p => p.v);
  if (values.length < 2) {
    return `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true"></svg>`;
  }
  const padT = 8;
  const padB = 8;
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const span = Math.max(1, max - min);
  const stepX = w / (values.length - 1);
  const yOf = v => padT + (1 - (v - min) / span) * (h - padT - padB);
  const pts = values.map((v, i) => [i * stepX, yOf(v)]);

  const line = pts
    .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
    .join('');
  const area = `${line}L${w},${h}L0,${h}Z`;
  const id = 'g' + Math.random().toString(36).slice(2, 8);

  return (
    `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">` +
    `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${color}" stop-opacity="0.28"/>` +
    `<stop offset="100%" stop-color="${color}" stop-opacity="0"/>` +
    `</linearGradient></defs>` +
    `<path d="${area}" fill="url(#${id})" stroke="none"/>` +
    `<path d="${line}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>` +
    `</svg>`
  );
}

/** 表格行用的迷你趋势。 */
export function sparklineSVG(values, { w = 62, h = 18 } = {}) {
  if (!values.length) return '';
  const max = Math.max(...values, 1);
  const stepX = values.length > 1 ? w / (values.length - 1) : w;
  const yOf = v => h - 2 - (v / max) * (h - 4);
  const pts = values.map((v, i) => [i * stepX, yOf(v)]);
  const line = pts
    .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
    .join('');
  const area = `${line}L${w},${h}L0,${h}Z`;
  return (
    `<svg class="td-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">` +
    `<path class="area" d="${area}"/>` +
    `<path d="${line}"/>` +
    `</svg>`
  );
}

/** 额度环 */
export function ringSVG(percent, { size = 62, stroke = 6, warnAt = 75, badAt = 90 } = {}) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const dash = (clamped / 100) * c;
  const color =
    clamped >= badAt ? 'var(--td-danger)' : clamped >= warnAt ? 'var(--td-warning)' : 'var(--td-ring)';
  return (
    `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">` +
    `<circle class="td-ring-track" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="${stroke}"/>` +
    `<circle class="td-ring-fill" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="${stroke}" ` +
    `stroke="${color}" stroke-dasharray="${dash.toFixed(1)} ${(c - dash).toFixed(1)}"/>` +
    `</svg>`
  );
}

/** 分类占比横向堆叠条 */
export function categoryBarSVG(categories, visibleCats) {
  const total = visibleCats.reduce((acc, k) => acc + (categories?.[k] || 0), 0);
  if (!total) return '';
  const segs = visibleCats
    .filter(k => (categories?.[k] || 0) > 0)
    .map(k => {
      const p = pct(categories[k], total);
      return `<i style="width:${p.toFixed(2)}%;background:${categoryColor(k)}" title="${esc(
        categoryLabel(k),
      )} ${p.toFixed(1)}%"></i>`;
    })
    .join('');
  return `<div class="td-catbar">${segs}</div>`;
}
