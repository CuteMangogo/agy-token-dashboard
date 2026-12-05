/*
 * stats.mjs — aggregation layer between the read-only log scanner and the UI.
 *
 * Three readings of the same records, all kept intact so the dashboard can
 * switch between them without re-reading anything:
 *
 *   estimate — local estimator over every byte of every record, split into
 *              user / thinking / reply / tools / system buckets.
 *   billed   — real `input_tokens + cache_read_tokens + output_tokens` where the
 *              log carries them, estimator for the rest.
 *   chars    — raw character counts, no modelling at all.
 */

import fs from 'node:fs';
import path from 'node:path';
import { scanRaw, normaliseConversation, defaultBrainDir } from './scanner.mjs';
import { fitEstimator, COLD_START_MODEL, measure } from './text.mjs';
import { readQuota } from './quota.mjs';

const CATEGORY_KEYS = ['user', 'thinking', 'reply', 'tools', 'system'];

function emptyCategories() {
  return { user: 0, thinking: 0, reply: 0, tools: 0, system: 0 };
}

function addCategories(target, src) {
  for (const k of CATEGORY_KEYS) target[k] += src[k] || 0;
}

function dayKey(ms, tzOffsetMinutes) {
  const shifted = ms + tzOffsetMinutes * 60000;
  return new Date(shifted).toISOString().slice(0, 10);
}

/** Calendar days ending today, oldest first. */
function dayWindow(days, tzOffsetMinutes, nowMs) {
  const todayKey = dayKey(nowMs, tzOffsetMinutes);
  const todayUtcMidnight = Date.parse(todayKey + 'T00:00:00Z');
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const key = new Date(todayUtcMidnight - i * 86400000).toISOString().slice(0, 10);
    out.push(key);
  }
  return out;
}

function newBucket() {
  return {
    estimate: 0,
    billed: 0,
    chars: 0,
    usage: { input: 0, cacheRead: 0, output: 0 },
    categories: emptyCategories(),
    records: 0,
    turns: 0,
    conversations: new Set(),
  };
}

function finaliseBucket(b) {
  return {
    estimate: Math.round(b.estimate),
    billed: Math.round(b.billed),
    chars: Math.round(b.chars),
    usage: {
      input: Math.round(b.usage.input),
      cacheRead: Math.round(b.usage.cacheRead),
      output: Math.round(b.usage.output),
    },
    categories: Object.fromEntries(CATEGORY_KEYS.map(k => [k, Math.round(b.categories[k])])),
    records: b.records,
    turns: b.turns,
    conversations: b.conversations.size,
  };
}

/* ------------------------------------------------------------------ */
/* Cached raw scan                                                     */
/* ------------------------------------------------------------------ */

class RawCache {
  constructor() {
    this.tick = 0;
    this.ttlMs = 1500;
    this.key = null;
    this.value = null;
  }

  signature(brainDir) {
    let dir;
    try {
      dir = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return null;
    }
    const parts = [];
    for (const e of dir) {
      if (!e.isDirectory()) continue;
      try {
        const st = fs.statSync(path.join(brainDir, e.name, '.system_generated', 'logs', 'transcript.jsonl'));
        parts.push(`${e.name}:${st.size}:${Math.round(st.mtimeMs)}`);
      } catch {
        /* conversation without a transcript */
      }
    }
    parts.sort();
    return parts.join('|');
  }

  get(brainDir, force) {
    const now = Date.now();
    if (!force && this.value && now - this.tick < this.ttlMs) return this.value;
    const sig = this.signature(brainDir);
    if (!force && this.value && sig && sig === this.key) {
      this.tick = now;
      return this.value;
    }
    const warnings = [];
    const scan = scanRaw({ brainDir, warn: m => warnings.push(m) });
    scan.warnings = warnings;
    scan.signature = sig;
    this.key = sig;
    this.value = scan;
    this.tick = now;
    return scan;
  }
}

const rawCache = new RawCache();

/* ------------------------------------------------------------------ */
/* Estimator fitting over the live corpus                              */
/* ------------------------------------------------------------------ */

function fitSamplesFromScan(scan) {
  const samples = [];
  for (const conv of scan.conversations) {
    for (const raw of conv.raws) {
      if (raw.type !== 'PLANNER_RESPONSE' || typeof raw.output_tokens !== 'number') continue;
      const truncated = Array.isArray(raw.truncated_fields) && raw.truncated_fields.length > 0;
      if (truncated) continue;
      const parts = [];
      if (typeof raw.thinking === 'string' && raw.thinking) parts.push(raw.thinking);
      if (typeof raw.content === 'string' && raw.content) parts.push(raw.content);
      if (raw.tool_calls) parts.push(JSON.stringify(raw.tool_calls));
      if (!parts.length) continue;
      const m = measure(parts.join('\n'));
      if (!m.chars) continue;
      // Ignore tiny generations: fixed per-call overhead dominates there.
      if (m.chars < 120) continue;
      samples.push({ cjk: m.cjk, nonCjk: m.nonCjk, tokens: raw.output_tokens });
    }
  }
  return samples;
}

/* ------------------------------------------------------------------ */
/* Public builder                                                      */
/* ------------------------------------------------------------------ */

export function buildStats(options = {}) {
  const {
    dataDir,
    view = 'billed',
    conversationId = null,
    tzOffsetMinutes = -new Date().getTimezoneOffset(),
    days = 7,
    nowMs = Date.now(),
    force = false,
    brainDir = defaultBrainDir(),
  } = options;

  const scan = rawCache.get(brainDir, force);
  const warnings = (scan.warnings || []).slice(0, 20);

  const fitSamples = fitSamplesFromScan(scan);
  const model = fitEstimator(fitSamples);

  const convs = scan.conversations
    .map(c => normaliseConversation(c, model))
    .filter(Boolean);

  /* ---------------- per conversation ---------------- */
  const summaries = [];
  const dayBuckets = new Map(); // dateKey -> bucket
  const allTime = newBucket();
  let totalRecords = 0;
  let recordsWithUsage = 0;
  let transcriptBytes = 0;

  const requestedDayKeys = dayWindow(Math.max(7, Math.min(90, days | 0)) || 7, tzOffsetMinutes, nowMs);
  const monthKeys = dayWindow(30, tzOffsetMinutes, nowMs);
  const weekKeys = dayWindow(7, tzOffsetMinutes, nowMs);
  const sparkKeys = monthKeys;

  for (const conv of convs) {
    transcriptBytes += conv.bytes;
    const convHasReal = conv.records.some(r => r.hasUsage);
    const billedFor = r => (convHasReal ? (r.real ? r.real.total : 0) : r.est);
    const cats = emptyCategories();
    let estimate = 0;
    let billed = 0;
    let chars = 0;
    let convInput = 0;
    let convCacheRead = 0;
    let convOutput = 0;
    let turns = 0;
    let withUsage = 0;
    let firstAt = null;
    let lastAt = null;
    let peakPrompt = 0;
    let lastPrompt = 0;
    let pending = 0;
    let failed = 0;
    const models = new Set();
    const spark = new Map();
    let title = '';
    let fallbackTitle = '';
    const contextPoints = [];

    for (const r of conv.records) {
      const stepBilled = billedFor(r);
      totalRecords++;
      estimate += r.est;
      billed += stepBilled;
      chars += r.chars;
      addCategories(cats, r.buckets);
      if (r.hasUsage) {
        withUsage++;
        recordsWithUsage++;
        convInput += r.real.input;
        convCacheRead += r.real.cacheRead;
        convOutput += r.real.output;
        if (r.real.prompt > peakPrompt) peakPrompt = r.real.prompt;
        if (r.real.prompt > 0) lastPrompt = r.real.prompt;
        contextPoints.push({
          step: r.step,
          at: r.at,
          prompt: r.real.prompt,
          cached: r.real.cacheRead,
          output: r.real.output,
        });
      }
      if (r.pending) pending++;
      if (r.failed) failed++;
      if (r.model) models.add(r.model);
      if (r.type === 'USER_INPUT') {
        turns++;
        if (!title && r.title) title = r.title.slice(0, 120);
      }
      // 没有 USER_INPUT 的对话用第一条模型/工具记录的正文兜底，避免整屏「未命名对话」
      if (!fallbackTitle && r.preview && (r.type === 'PLANNER_RESPONSE' || r.type === 'GENERIC')) {
        fallbackTitle = r.preview.replace(/\s+/g, ' ').slice(0, 90);
      }
      if (r.at !== null) {
        if (firstAt === null || r.at < firstAt) firstAt = r.at;
        if (lastAt === null || r.at > lastAt) lastAt = r.at;
        const key = dayKey(r.at, tzOffsetMinutes);
        const b = dayBuckets.get(key) || newBucket();
        b.estimate += r.est;
        b.billed += stepBilled;
        b.chars += r.chars;
        if (r.hasUsage) {
          b.usage.input += r.real.input;
          b.usage.cacheRead += r.real.cacheRead;
          b.usage.output += r.real.output;
        }
        addCategories(b.categories, r.buckets);
        b.records++;
        b.conversations.add(conv.id);
        if (r.type === 'USER_INPUT') b.turns++;
        dayBuckets.set(key, b);

        const s = spark.get(key) || 0;
        spark.set(key, s + stepBilled);
      }
    }

    allTime.estimate += estimate;
    allTime.billed += billed;
    allTime.chars += chars;
    allTime.usage.input += convInput;
    allTime.usage.cacheRead += convCacheRead;
    allTime.usage.output += convOutput;
    addCategories(allTime.categories, cats);
    allTime.records += conv.records.length;
    allTime.turns += turns;
    allTime.conversations.add(conv.id);

    summaries.push({
      id: conv.id,
      short: conv.id.slice(0, 8),
      title: title || fallbackTitle || '（无文本记录）',
      models: [...models].slice(0, 3),
      model: [...models][0] || null,
      firstAt,
      lastAt,
      turns,
      steps: conv.records.length,
      estimate: Math.round(estimate),
      billed: Math.round(billed),
      chars: Math.round(chars),
      usage: {
        input: Math.round(convInput),
        cacheRead: Math.round(convCacheRead),
        output: Math.round(convOutput),
      },
      categories: Object.fromEntries(CATEGORY_KEYS.map(k => [k, Math.round(cats[k])])),
      realRecords: withUsage,
      realShare: conv.records.length ? withUsage / conv.records.length : 0,
      peakPrompt,
      lastPrompt,
      pending,
      failed,
      bytes: conv.bytes,
      contextPoints: contextPoints.slice(-60),
      spark: sparkKeys.map(k => ({ d: k, v: Math.round(spark.get(k) || 0) })),
    });
  }

  /* ---------------- series ---------------- */
  const seriesFor = keys =>
    keys.map(k => {
      const b = dayBuckets.get(k);
      const finalised = b ? finaliseBucket(b) : finaliseBucket(newBucket());
      return { date: k, ...finalised };
    });

  const weekSeries = seriesFor(weekKeys);
  const monthSeries = seriesFor(monthKeys);
  const requestSeries = seriesFor(requestedDayKeys);

  const sumSeries = series => {
    const acc = {
      estimate: 0,
      billed: 0,
      chars: 0,
      usage: { input: 0, cacheRead: 0, output: 0 },
      categories: emptyCategories(),
      records: 0,
      turns: 0,
      days: series.length,
      activeDays: 0,
      conversations: 0,
      peakDay: null,
    };
    let peak = -1;
    for (const d of series) {
      acc.estimate += d.estimate;
      acc.billed += d.billed;
      acc.chars += d.chars;
      acc.usage.input += d.usage?.input || 0;
      acc.usage.cacheRead += d.usage?.cacheRead || 0;
      acc.usage.output += d.usage?.output || 0;
      addCategories(acc.categories, d.categories);
      acc.records += d.records;
      acc.turns += d.turns;
      if (d.records > 0) acc.activeDays++;
      acc.conversations = Math.max(acc.conversations, d.conversations);
      const metric = view === 'chars' ? d.chars : view === 'billed' ? d.billed : d.estimate;
      if (metric > peak) {
        peak = metric;
        acc.peakDay = d;
      }
    }
    acc.estimate = Math.round(acc.estimate);
    acc.billed = Math.round(acc.billed);
    acc.chars = Math.round(acc.chars);
    acc.usage = {
      input: Math.round(acc.usage.input),
      cacheRead: Math.round(acc.usage.cacheRead),
      output: Math.round(acc.usage.output),
    };
    acc.categories = Object.fromEntries(
      CATEGORY_KEYS.map(k => [k, Math.round(acc.categories[k])]),
    );
    return acc;
  };

  const week = sumSeries(weekSeries);
  const month = sumSeries(monthSeries);

  /* ---------------- KPI for the selected conversation ---------------- */
  const sorted = [...summaries].sort((a, b) => b.billed - a.billed || b.estimate - a.estimate);
  const selectedId = conversationId && summaries.some(s => s.id === conversationId)
    ? conversationId
    : sorted[0]?.id ?? null;
  const selected = summaries.find(s => s.id === selectedId) || null;

  let current = null;
  if (selected) {
    const points = selected.contextPoints;
    const firstPrompt = points[0]?.prompt ?? 0;
    current = {
      id: selected.id,
      short: selected.short,
      title: selected.title,
      estimate: selected.estimate,
      billed: selected.billed,
      chars: selected.chars,
      usage: selected.usage,
      categories: selected.categories,
      turns: selected.turns,
      steps: selected.steps,
      lastAt: selected.lastAt,
      firstAt: selected.firstAt,
      growth: {
        firstPrompt,
        peakPrompt: selected.peakPrompt,
        lastPrompt: selected.lastPrompt,
        multiplier: firstPrompt > 0 ? selected.peakPrompt / firstPrompt : null,
        points: points.slice(-24),
      },
    };
  }

  const quota = dataDir ? readQuota(dataDir) : null;

  const realShare = totalRecords > 0 ? recordsWithUsage / totalRecords : 0;

  return {
    ok: !scan.error,
    error: scan.error || null,
    warnings,
    generatedAt: new Date(nowMs).toISOString(),
    brainDir: scan.brainDir,
    tzOffsetMinutes,
    view,
    estimator: {
      cjkPerChar: model.cjkPerChar,
      nonCjkPerChar: model.nonCjkPerChar,
      samples: model.samples,
      mape: model.mape,
      fitted: model.fitted,
      coldStart: COLD_START_MODEL.cjkPerChar === model.cjkPerChar && !model.fitted,
    },
    coverage: {
      conversations: summaries.length,
      records: totalRecords,
      recordsWithUsage,
      realRecordShare: realShare,
      transcriptBytes,
      days: requestedDayKeys.length,
    },
    series: requestSeries,
    week: { series: weekSeries, totals: week },
    month: { series: monthSeries, totals: month },
    totals: finaliseBucket(allTime),
    kpis: {
      current,
      week,
      month,
    },
    conversations: sorted,
    selectedId,
    quota,
  };
}

/* ------------------------------------------------------------------ */
/* Conversation detail                                                 */
/* ------------------------------------------------------------------ */

export function buildConversationDetail(options = {}) {
  const {
    conversationId,
    dataDir,
    tzOffsetMinutes = -new Date().getTimezoneOffset(),
    force = false,
    limit = 240,
    brainDir = defaultBrainDir(),
  } = options;

  if (!conversationId) return { ok: false, error: '缺少 conversationId' };

  const scan = rawCache.get(brainDir, force);
  const model = fitEstimator(fitSamplesFromScan(scan));
  const rawConv = scan.conversations.find(c => c.id === conversationId);
  if (!rawConv) return { ok: false, error: `找不到对话 ${conversationId}` };

  const conv = normaliseConversation(rawConv, model);
  const steps = conv.records.map((r, i) => ({
    i,
    step: r.step,
    type: r.type,
    status: r.status,
    at: r.at,
    model: r.model,
    estimate: r.est,
    billed: r.real ? r.real.total : null,
    prompt: r.real ? r.real.prompt : null,
    cached: r.real ? r.real.cacheRead : null,
    output: r.real ? r.real.output : null,
    chars: r.chars,
    categories: r.buckets,
    toolCount: r.toolCount,
    mediaCount: r.mediaCount,
    truncated: r.truncated,
    failed: r.failed,
    pending: r.pending,
    title: r.title || undefined,
    preview: r.preview || undefined,
  }));

  return {
    ok: true,
    conversationId,
    generatedAt: new Date().toISOString(),
    tzOffsetMinutes,
    estimator: {
      cjkPerChar: model.cjkPerChar,
      nonCjkPerChar: model.nonCjkPerChar,
      samples: model.samples,
      mape: model.mape,
      fitted: model.fitted,
    },
    total: steps.length,
    truncated: steps.length > limit,
    steps: steps.slice(-limit),
    quota: dataDir ? readQuota(dataDir) : null,
  };
}
