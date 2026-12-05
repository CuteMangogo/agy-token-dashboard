/* format.js — 数字、时间与口径换算的单一来源 */

export const VIEWS = {
  billed: { key: 'billed', label: '真实用量', unit: 'tokens', short: '真实' },
  estimate: { key: 'estimate', label: '单步估算', unit: 'tokens', short: '估算' },
  chars: { key: 'chars', label: '原始字数', unit: '字', short: '字数' },
};

export function metricOf(obj, view) {
  if (!obj) return 0;
  const v = obj[view];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return 0;
}

export function fmtNum(n) {
  if (!Number.isFinite(n)) return '—';
  return Math.round(n).toLocaleString('zh-CN');
}

const UNITS = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'k'],
];

export function fmtCompact(n) {
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  for (const [size, suffix] of UNITS) {
    if (abs >= size) {
      const scaled = n / size;
      const digits = Math.abs(scaled) >= 100 ? 0 : Math.abs(scaled) >= 10 ? 1 : 2;
      return scaled.toFixed(digits).replace(/\.0+$/, '') + suffix;
    }
  }
  return String(Math.round(n));
}

export function fmtPct(value, digits = 0) {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(digits) + '%';
}

export function fmtRelative(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return '—';
  const diff = now - ms;
  if (diff < 0) {
    const ahead = -diff;
    if (ahead < 60e3) return '即将';
    if (ahead < 3600e3) return Math.round(ahead / 60e3) + ' 分钟后';
    if (ahead < 86400e3) return Math.round(ahead / 3600e3) + ' 小时后';
    return Math.round(ahead / 86400e3) + ' 天后';
  }
  if (diff < 45e3) return '刚刚';
  if (diff < 3600e3) return Math.round(diff / 60e3) + ' 分钟前';
  if (diff < 86400e3) return Math.round(diff / 3600e3) + ' 小时前';
  if (diff < 7 * 86400e3) return Math.round(diff / 86400e3) + ' 天前';
  return new Date(ms).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

/** 倒计时：2天 04:11 / 04:11:20 */
export function countdown(target, now = Date.now()) {
  if (!Number.isFinite(target)) return '—';
  let diff = Math.max(0, target - now);
  const d = Math.floor(diff / 86400e3);
  diff -= d * 86400e3;
  const h = Math.floor(diff / 3600e3);
  diff -= h * 3600e3;
  const m = Math.floor(diff / 60e3);
  const s = Math.floor((diff - m * 60e3) / 1000);
  const pad = v => String(v).padStart(2, '0');
  if (d > 0) return `${d} 天 ${pad(h)}:${pad(m)}`;
  if (h > 0) return `${pad(h)}:${pad(m)}:${pad(s)}`;
  return `${pad(m)}:${pad(s)}`;
}

export function fmtTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function fmtDateTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function fmtDayLabel(iso) {
  const parts = String(iso).split('-');
  if (parts.length !== 3) return iso;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

export function fmtDayLong(iso) {
  const d = new Date(iso + 'T00:00:00');
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });
}

/** 把 ISO / 本地 datetime-local 字符串转成毫秒；空串返回 null。 */
export function parseTimeInput(value) {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

/** 毫秒 → <input type="datetime-local"> 的本地值 */
export function toLocalInput(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
}

export function pct(part, total) {
  if (!total) return 0;
  return Math.max(0, Math.min(100, (part / total) * 100));
}

export function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, ch => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}
