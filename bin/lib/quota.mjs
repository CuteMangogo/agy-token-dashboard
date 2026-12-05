/*
 * quota.mjs — the 5h / weekly quota display slot.
 *
 * This plugin never talks to any network endpoint and never probes a local RPC
 * port. The quota card is fed by a single optional file:
 *
 *     <PLUGIN_DATA>/quota_cache.json
 *
 * written either by an external CLI (e.g. `antigravity-usage`) or by the
 * dashboard's own manual calibration (tool: app_save_quota_snapshot).
 *
 * Real-world writers disagree on field names, so parsing is deliberately
 * permissive: any of the known aliases below will do.
 */

import fs from 'node:fs';
import path from 'node:path';

const WEEKLY_KEYS = ['weekly', 'week', 'weeklyQuota', 'weekly_quota', 'weekQuota'];
const FIVE_HOUR_KEYS = [
  'rolling5h',
  'rolling_5h',
  'rolling5H',
  'fiveHour',
  'five_hour',
  'fiveHours',
  'rollingWindow',
  'rolling_window',
  'session',
  'block',
];

const PERCENT_KEYS = [
  'usedPercent',
  'used_percent',
  'percent',
  'percentUsed',
  'percent_used',
  'usagePercent',
  'usage_percent',
  'utilization',
  'utilisation',
  'usage',
];
const USED_KEYS = ['used', 'usedTokens', 'used_tokens', 'tokensUsed', 'tokens_used', 'consumed'];
const LIMIT_KEYS = ['limit', 'total', 'quota', 'max', 'cap', 'budget', 'allowance'];
const RESET_KEYS = [
  'resetsAt',
  'resets_at',
  'resetAt',
  'reset_at',
  'resetTime',
  'reset_time',
  'renewAt',
  'renew_at',
  'expiresAt',
  'expires_at',
  'endsAt',
  'ends_at',
  'until',
];

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

function asNumber(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v.replace(/[%,\s]/g, ''));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asTime(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) {
    // seconds vs milliseconds
    const ms = v < 1e12 ? v * 1000 : v;
    return ms > 1e11 ? ms : null;
  }
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
    const n = Number(v);
    if (Number.isFinite(n)) return asTime(n);
  }
  return null;
}

function normaliseWindow(raw, label) {
  const percent = asNumber(pick(raw, PERCENT_KEYS));
  const used = asNumber(pick(raw, USED_KEYS));
  const limit = asNumber(pick(raw, LIMIT_KEYS));
  const resetsAt = asTime(pick(raw, RESET_KEYS));

  let pct = percent;
  if (pct === null && used !== null && limit) pct = (used / limit) * 100;
  if (pct !== null) pct = Math.min(100, Math.max(0, pct));

  return {
    percent: pct === null ? null : Math.round(pct * 10) / 10,
    used,
    limit: limit ?? null,
    resetsAt: resetsAt ?? null,
    label: label ?? null,
  };
}

/** Keep the raw payload small enough to ship to the app. */
function pruneRaw(value, depth = 0) {
  if (depth > 4) return null;
  if (value === null || typeof value !== 'object') {
    return typeof value === 'string' && value.length > 300 ? value.slice(0, 300) + '…' : value;
  }
  if (Array.isArray(value)) return value.slice(0, 12).map(v => pruneRaw(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value).slice(0, 40)) out[k] = pruneRaw(v, depth + 1);
  return out;
}

export function quotaFile(dataDir) {
  return path.join(dataDir, 'quota_cache.json');
}

/**
 * Read and normalise the quota cache.
 * Returns `{ present:false, ... }` when the file is missing or unparseable —
 * the dashboard then shows the setup/sync hint instead of a fake number.
 */
export function readQuota(dataDir) {
  const file = quotaFile(dataDir);
  const empty = {
    present: false,
    file,
    error: null,
    updatedAt: null,
    source: null,
    plan: null,
    weekly: { percent: null, used: null, limit: null, resetsAt: null },
    fiveHour: { percent: null, used: null, limit: null, resetsAt: null },
    raw: null,
  };

  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return empty;
    return { ...empty, error: `无法读取 quota_cache.json：${err.code || err.message}` };
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { ...empty, error: `quota_cache.json 不是合法 JSON：${err.message}` };
  }
  if (!data || typeof data !== 'object') {
    return { ...empty, error: 'quota_cache.json 结构无法识别' };
  }

  // Shape A: nested { weekly: {...}, rolling5h: {...} }
  // Shape B: flat    { used_percent: 71, reset_at: "..." }  ← common CLI output
  const nestedWeekly = pick(data, WEEKLY_KEYS);
  const nestedFive = pick(data, FIVE_HOUR_KEYS);
  const flatFivePercent = asNumber(
    pick(data, ['fiveHourPercent', 'five_hour_percent', 'rolling5hPercent', 'five_hour_used_percent']),
  );
  const flatFiveReset = asTime(
    pick(data, ['fiveHourResetsAt', 'five_hour_resets_at', 'rolling5hResetsAt', 'five_hour_reset_at']),
  );

  const weekly = nestedWeekly
    ? normaliseWindow(nestedWeekly, '本周额度')
    : normaliseWindow(data, '本周额度');

  const fiveHour = normaliseWindow(nestedFive, '5 小时滚动');
  if (flatFivePercent !== null) fiveHour.percent = Math.round(Math.min(100, Math.max(0, flatFivePercent)) * 10) / 10;
  if (flatFiveReset && !fiveHour.resetsAt) fiveHour.resetsAt = flatFiveReset;
  if (fiveHour.percent === null && fiveHour.resetsAt === null) {
    // 没有 5h 信息时不要制造假的 0%
    fiveHour.percent = null;
  }

  return {
    present: true,
    file,
    error: null,
    updatedAt:
      asTime(pick(data, ['updatedAt', 'updated_at', 'timestamp', 'generatedAt', 'asOf', 'fetched_at', 'fetchedAt'])) ?? null,
    source:
      (typeof pick(data, ['source', 'writer', 'provider', 'origin', 'tool']) === 'string'
        ? pick(data, ['source', 'writer', 'provider', 'origin', 'tool'])
        : null) ?? null,
    plan:
      typeof pick(data, ['plan', 'tier', 'subscription']) === 'string'
        ? pick(data, ['plan', 'tier', 'subscription'])
        : null,
    weekly,
    fiveHour,
    raw: pruneRaw(data),
  };
}

/**
 * Merge a manual calibration into quota_cache.json.
 * Only the fields present in `patch` are overwritten; everything else already
 * in the file (including keys written by an external CLI) is preserved.
 */
export function saveQuota(dataDir, patch) {
  const file = quotaFile(dataDir);
  fs.mkdirSync(dataDir, { recursive: true });

  let current = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
  } catch {
    current = {};
  }

  const next = { ...current };
  next.updatedAt = new Date().toISOString();
  next.source = patch.source || 'manual (agy-token-dashboard)';

  const applyWindow = (field, win) => {
    if (!win || typeof win !== 'object') return;
    const existing = current[field];
    const merged = existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...existing }
      : {};
    if (win.percent !== undefined && win.percent !== null) {
      merged.usedPercent = Number(win.percent);
      merged.percent = Number(win.percent);
    }
    if (win.resetsAt !== undefined) {
      if (win.resetsAt === null) {
        delete merged.resetsAt;
        delete merged.reset_at;
      } else {
        const t = asTime(win.resetsAt);
        if (t) merged.resetsAt = new Date(t).toISOString();
      }
    }
    if (win.used !== undefined && win.used !== null) merged.used = Number(win.used);
    if (win.limit !== undefined && win.limit !== null) merged.limit = Number(win.limit);
    next[field] = merged;
  };

  applyWindow('weekly', patch.weekly);
  applyWindow('rolling5h', patch.fiveHour);

  if (patch.plan !== undefined && patch.plan !== null) next.plan = String(patch.plan);

  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return readQuota(dataDir);
}
