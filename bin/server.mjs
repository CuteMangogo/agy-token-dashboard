#!/usr/bin/env node
/*
 * server.mjs — Antigravity MCP App server for the token dashboard.
 *
 * SEP-1865 MCP App, stdio transport, newline-delimited JSON-RPC.
 *
 * Hard rules honoured here:
 *   - stdout carries JSON-RPC frames and nothing else.
 *   - the UI resource is served as `text/html;profile=mcp-app`, under 10 MiB.
 *   - `open_token_dashboard` carries `com.google.antigravity/ui.entrypoints`
 *     for both the aux pane and the left sidebar.
 *   - bulk data tools are `visibility: ["app"]` so they never enter the model
 *     conversation context.
 *   - nothing is read from the network and no local RPC port is probed. The
 *     only inputs are the official transcript.jsonl files (read only) and
 *     ${PLUGIN_DATA}/quota_cache.json.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { buildStats, buildConversationDetail } from './lib/stats.mjs';
import { saveQuota, readQuota, quotaFile } from './lib/quota.mjs';
import { defaultBrainDir } from './lib/scanner.mjs';

/* ------------------------------------------------------------------ */
/* stdout hygiene: everything else goes to stderr                      */
/* ------------------------------------------------------------------ */

const out = process.stdout;
const realWrite = out.write.bind(out);
const log = (...args) => process.stderr.write('[agy-token-dashboard] ' + args.join(' ') + '\n');
console.log = log;
console.info = log;
console.warn = log;
console.debug = log;

function send(message) {
  realWrite(JSON.stringify(message) + '\n');
}

/* ------------------------------------------------------------------ */
/* Paths and config                                                    */
/* ------------------------------------------------------------------ */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(HERE, '..');
const APP_URI = 'ui://token-dashboard/app.html';
const RESOURCE_MIME = 'text/html;profile=mcp-app';
const MAX_RESOURCE_BYTES = 10 * 1024 * 1024;

function argValue(name, fallback = null) {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const DATA_DIR = path.resolve(
  argValue('data-dir') || process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, 'data'),
);
const BRAIN_DIR = path.resolve(argValue('brain-dir') || defaultBrainDir());
const HTML_PATH = path.resolve(
  argValue('app-html') ||
    process.env.AGY_TOKEN_APP_HTML ||
    path.join(PLUGIN_ROOT, 'dist', 'app.html'),
);
const PREFS_PATH = path.join(DATA_DIR, 'prefs.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

log(`root=${PLUGIN_ROOT}`);
log(`data=${DATA_DIR}`);
log(`brain=${BRAIN_DIR}`);
log(`html=${HTML_PATH}`);

/* ------------------------------------------------------------------ */
/* Preferences (server-side state; the sandbox iframe has no storage)  */
/* ------------------------------------------------------------------ */

const DEFAULT_PREFS = {
  view: 'billed',
  range: 7,
  selectedId: null,
  sortKey: 'billed',
  showSystem: true,
  hiddenCategories: [],
};

function readPrefs() {
  try {
    const parsed = JSON.parse(fs.readFileSync(PREFS_PATH, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...DEFAULT_PREFS, ...parsed };
    }
  } catch {
    /* first run */
  }
  return { ...DEFAULT_PREFS };
}

function writePrefs(patch) {
  const next = { ...readPrefs(), ...(patch && typeof patch === 'object' ? patch : {}) };
  const cleaned = {};
  for (const k of Object.keys(DEFAULT_PREFS)) {
    if (next[k] !== undefined) cleaned[k] = next[k];
  }
  fs.writeFileSync(PREFS_PATH + '.tmp', JSON.stringify(cleaned, null, 2), 'utf8');
  fs.renameSync(PREFS_PATH + '.tmp', PREFS_PATH);
  return cleaned;
}

/* ------------------------------------------------------------------ */
/* The UI resource                                                     */
/* ------------------------------------------------------------------ */

const FALLBACK_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>Token 统计</title><style>
:root{color-scheme:light dark}
body{margin:0;padding:28px;font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;
background:var(--color-background-primary,#fff);color:var(--color-text-primary,#1a1a1a)}
code{background:var(--color-background-secondary,#f3f4f6);padding:1px 6px;border-radius:6px;font-size:12.5px}
.card{border:1px solid var(--color-border-primary,#e2e4e9);border-radius:14px;padding:18px 20px;max-width:640px}
h1{font-size:16px;margin:0 0 10px}
p{margin:6px 0;color:var(--color-text-secondary,#5b6270)}
</style></head><body><div class="card">
<h1>看板资源尚未生成</h1>
<p>插件缺少构建产物 <code>dist/app.html</code>。</p>
<p>在插件目录运行：<code>node app/build.mjs</code></p>
<p>改完前端重新构建即可，重开此视图就会生效，无需重启 MCP 服务器。</p>
</div></body></html>`;

let htmlCache = { mtimeMs: -1, text: null, bytes: 0, source: null };

function loadAppHtml() {
  try {
    const st = fs.statSync(HTML_PATH);
    if (htmlCache.text && htmlCache.mtimeMs === st.mtimeMs) return htmlCache;
    if (st.size > MAX_RESOURCE_BYTES) {
      throw new Error(`app.html 体积 ${st.size} 字节，超过 10 MiB 上限`);
    }
    const text = fs.readFileSync(HTML_PATH, 'utf8');
    htmlCache = {
      mtimeMs: st.mtimeMs,
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      source: HTML_PATH,
    };
    return htmlCache;
  } catch (err) {
    if (err.code !== 'ENOENT') log('loadAppHtml:', err.message);
    const text = FALLBACK_HTML;
    return { mtimeMs: -1, text, bytes: Buffer.byteLength(text, 'utf8'), source: 'fallback' };
  }
}

function resourceEntry() {
  const html = loadAppHtml();
  return {
    uri: APP_URI,
    name: 'Token 统计看板',
    description: '本地 Antigravity 对话 Token 消耗可视化看板（单文件自包含 UI）。',
    mimeType: RESOURCE_MIME,
    _meta: { ui: { prefersBorder: false } },
    _bytes: html.bytes,
    _source: html.source,
  };
}

/* ------------------------------------------------------------------ */
/* Data helpers                                                        */
/* ------------------------------------------------------------------ */

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const VIEWS = new Set(['billed', 'estimate', 'chars']);
const normaliseView = v => (VIEWS.has(v) ? v : 'billed');

function buildPayload(args) {
  const prefs = readPrefs();
  const view = normaliseView(args?.view ?? prefs.view);
  const days = clampInt(args?.days ?? prefs.range, 7, 90, 7);
  const conversationId =
    typeof args?.conversationId === 'string' && args.conversationId
      ? args.conversationId
      : prefs.selectedId;

  const stats = buildStats({
    dataDir: DATA_DIR,
    view,
    days,
    conversationId,
    brainDir: BRAIN_DIR,
    force: args?.force === true,
  });

  return { ...stats, prefs, view, days, appUri: APP_URI };
}

function fmt(n) {
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (abs >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (abs >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}

function fmtUsageSplit(u) {
  if (!u || (!u.input && !u.cacheRead && !u.output)) return '';
  return `（非缓存输入 ${fmt(u.input)} / 缓存命中 ${fmt(u.cacheRead)} / 输出含思考 ${fmt(u.output)}）`;
}

function summaryText(payload) {
  const { kpis, coverage, estimator, quota } = payload;
  const lines = [];
  lines.push(
    `Token 统计看板已就绪 · 数据源：本地只读日志（${coverage.conversations} 个对话 / ${coverage.records} 条记录 / ${coverage.recordsWithUsage} 次真实模型调用）`,
  );
  if (kpis.week) {
    lines.push(
      `近 7 天真实用量：${fmt(kpis.week.billed)} tokens${fmtUsageSplit(
        kpis.week.usage,
      )} · 单步字符估算参考 ${fmt(kpis.week.estimate)} · ${kpis.week.activeDays}/${kpis.week.days} 天有活动`,
    );
  }
  if (kpis.month) {
    lines.push(
      `近 30 天真实用量：${fmt(kpis.month.billed)} tokens${fmtUsageSplit(
        kpis.month.usage,
      )} · 单步字符估算参考 ${fmt(kpis.month.estimate)}`,
    );
  }
  if (kpis.current) {
    const c = kpis.current;
    const mult = c.growth?.multiplier;
    lines.push(
      `当前对话 ${c.short}：${fmt(c.billed)} tokens（真实用量${fmtUsageSplit(
        c.usage,
      )}，单步估算参考 ${fmt(c.estimate)}） · ${c.turns} 轮 · ${c.steps} 步${
        mult && mult > 1 ? ` · 上下文峰值是首轮的 ${mult.toFixed(1)}×` : ''
      }`,
    );
  }
  lines.push(
    estimator.fitted
      ? `单步估算系数已用 ${estimator.samples} 条真实样本校准（误差约 ${(estimator.mape * 100).toFixed(1)}%）`
      : '单步估算使用内置系数（真实样本不足，未校准）',
  );
  if (quota?.present) {
    const w = quota.weekly?.percent;
    lines.push(
      `额度：本周 ${w === null || w === undefined ? '—' : w + '%'}${
        quota.updatedAt ? `（更新于 ${new Date(quota.updatedAt).toLocaleString('zh-CN')}）` : ''
      }`,
    );
  } else {
    lines.push(`额度：未配置 ${quotaFile(DATA_DIR)} —— 可在看板内手动校准，或由外部 CLI 写入。`);
  }
  lines.push('看板已在辅助栏 / 侧边栏打开；图表与明细不占用对话上下文。');
  return lines.join('\n');
}

function slimPayload(payload) {
  // The CallToolResult kept on the trajectory is capped at 1 MiB, and the model
  // reads `content` anyway. Keep the entry payload small: the app pulls the full
  // dataset through the app-only tool.
  return {
    ok: payload.ok,
    generatedAt: payload.generatedAt,
    view: payload.view,
    days: payload.days,
    estimator: payload.estimator,
    coverage: payload.coverage,
    kpis: payload.kpis,
    totals: payload.totals,
    quota: payload.quota,
    prefs: payload.prefs,
    selectedId: payload.selectedId,
    conversations: payload.conversations.slice(0, 12).map(c => ({
      id: c.id,
      short: c.short,
      title: c.title,
      lastAt: c.lastAt,
      turns: c.turns,
      estimate: c.estimate,
      billed: c.billed,
      chars: c.chars,
      categories: c.categories,
    })),
    conversationCount: payload.conversations.length,
    appUri: payload.appUri,
    fallback: true,
  };
}

/* ------------------------------------------------------------------ */
/* Tool registry                                                       */
/* ------------------------------------------------------------------ */

const ENTRYPOINTS = [
  { type: 'aux_pane', title: 'Token 统计' },
  { type: 'global', title: 'Token 统计' },
];

const ENTRY_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': { entrypoints: ENTRYPOINTS },
};

const APP_ONLY_META = { ui: { visibility: ['app'] } };

const WEEKLY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    percent: { type: 'number', minimum: 0, maximum: 100 },
    resetsAt: { type: 'string', description: 'ISO 8601 重置时间；空字符串表示清除。' },
    used: { type: 'number' },
    limit: { type: 'number' },
  },
};

const TOOLS = [
  {
    name: 'open_token_dashboard',
    title: 'Token 统计',
    description:
      '在辅助栏（+ 菜单）或左侧边栏打开本地 Token 消耗看板。只读解析 Antigravity 官方 transcript.jsonl 日志，给出各对话 Token 消耗、分类明细与每日趋势。所有参数可选；入口启动时以 {} 调用。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        conversationId: {
          type: 'string',
          description: '要聚焦的对话 ID（可选，默认消费最高的对话）。',
        },
        view: {
          type: 'string',
          enum: ['estimate', 'billed', 'chars'],
          description: '初始口径：estimate=本地估算，billed=真实 usage 字段，chars=原始字数。',
        },
        days: {
          type: 'integer',
          minimum: 7,
          maximum: 90,
          description: '趋势图天数（7 或 30，默认 7）。',
        },
      },
    },
    _meta: ENTRY_META,
    handler: args => {
      const payload = buildPayload(args);
      return {
        content: [{ type: 'text', text: summaryText(payload) }],
        structuredContent: slimPayload(payload),
      };
    },
  },
  {
    name: 'app_get_usage_stats',
    title: '读取完整 Token 统计',
    description:
      '返回完整统计数据集（每日序列、对话排行、分类明细、上下文增长）。仅供看板前端调用，不进入模型上下文。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        view: { type: 'string', enum: ['estimate', 'billed', 'chars'] },
        days: { type: 'integer', minimum: 7, maximum: 90 },
        conversationId: { type: 'string' },
        force: { type: 'boolean', description: '跳过缓存，强制重新解析日志。' },
      },
    },
    _meta: APP_ONLY_META,
    handler: args => {
      const payload = buildPayload(args);
      return {
        content: [
          { type: 'text', text: `usage stats: ${payload.coverage.conversations} conversations` },
        ],
        structuredContent: payload,
      };
    },
  },
  {
    name: 'app_get_conversation_detail',
    title: '读取单对话分步明细',
    description:
      '返回某个对话的逐条记录明细（步骤、分类 Token、上下文大小、预览）。仅供看板前端调用。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        conversationId: { type: 'string' },
        limit: { type: 'integer', minimum: 20, maximum: 2000 },
        force: { type: 'boolean' },
      },
      required: ['conversationId'],
    },
    _meta: APP_ONLY_META,
    handler: args => {
      const detail = buildConversationDetail({
        conversationId: args?.conversationId,
        dataDir: DATA_DIR,
        brainDir: BRAIN_DIR,
        limit: clampInt(args?.limit, 20, 2000, 240),
        force: args?.force === true,
      });
      return {
        content: [{ type: 'text', text: detail.ok ? `steps: ${detail.steps.length}` : detail.error }],
        structuredContent: detail,
      };
    },
  },
  {
    name: 'app_save_quota_snapshot',
    title: '写入额度快照',
    description:
      '把面板里手动校准的 5h / 每周额度写入 ${PLUGIN_DATA}/quota_cache.json（与外部 CLI 共用同一文件，保留其它字段）。仅供看板前端调用。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        weekly: WEEKLY_SCHEMA,
        fiveHour: WEEKLY_SCHEMA,
        plan: { type: 'string' },
        source: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
    handler: args => {
      const quota = saveQuota(DATA_DIR, {
        weekly: args?.weekly,
        fiveHour: args?.fiveHour,
        plan: args?.plan,
        source: args?.source,
      });
      return {
        content: [{ type: 'text', text: 'quota saved' }],
        structuredContent: { ok: true, file: quotaFile(DATA_DIR), quota },
      };
    },
  },
  {
    name: 'app_get_quota',
    title: '读取额度快照',
    description: '读取 ${PLUGIN_DATA}/quota_cache.json 的规范化结果。仅供看板前端调用。',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    _meta: APP_ONLY_META,
    handler: () => ({
      content: [{ type: 'text', text: 'quota' }],
      structuredContent: { ok: true, quota: readQuota(DATA_DIR) },
    }),
  },
  {
    name: 'app_save_prefs',
    title: '保存看板偏好',
    description:
      '把看板偏好（口径、天数、选中对话、排序、隐藏分类）写入 ${PLUGIN_DATA}/prefs.json。沙箱 iframe 没有 localStorage，状态必须走这里。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        view: { type: 'string', enum: ['estimate', 'billed', 'chars'] },
        range: { type: 'integer', minimum: 7, maximum: 90 },
        selectedId: { type: 'string', description: '空字符串表示清除。' },
        sortKey: {
          type: 'string',
          enum: ['billed', 'estimate', 'chars', 'lastAt', 'turns', 'title'],
        },
        showSystem: { type: 'boolean' },
        hiddenCategories: { type: 'array', items: { type: 'string' } },
      },
    },
    _meta: APP_ONLY_META,
    handler: args => {
      const prefs = writePrefs(args || {});
      return {
        content: [{ type: 'text', text: 'prefs saved' }],
        structuredContent: { ok: true, prefs },
      };
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map(t => [t.name, t]));

function describeTool(tool) {
  const entry = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
  if (tool.title) entry.title = tool.title;
  if (tool._meta) entry._meta = tool._meta;
  return entry;
}

/* ------------------------------------------------------------------ */
/* JSON-RPC dispatch                                                   */
/* ------------------------------------------------------------------ */

const DEFAULT_PROTOCOL = '2025-06-18';
const SERVER_INFO = {
  name: 'agy-token-dashboard',
  version: '1.0.0',
  title: 'Antigravity Token 统计',
};

const INSTRUCTIONS = [
  '这个服务器提供 Antigravity 本地对话的 Token 消耗看板。',
  '调用 open_token_dashboard 会在辅助栏或侧边栏打开可视化看板；不要为了取数据反复调用它。',
  '体积较大的统计工具（app_*）只对看板前端可见，模型看不到也不需要调用。',
].join('\n');

function handleInitialize(params) {
  const requested =
    params && typeof params.protocolVersion === 'string' ? params.protocolVersion : null;
  return {
    protocolVersion: requested || DEFAULT_PROTOCOL,
    capabilities: {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      logging: {},
    },
    serverInfo: SERVER_INFO,
    instructions: INSTRUCTIONS,
  };
}

function dispatch(method, params) {
  switch (method) {
    case 'initialize':
      return handleInitialize(params);

    case 'ping':
      return {};

    case 'tools/list':
      return { tools: TOOLS.map(describeTool) };

    case 'tools/call': {
      const name = params?.name;
      const tool = TOOL_MAP.get(name);
      if (!tool) {
        const err = new Error(`未知工具：${name}`);
        err.code = -32602;
        throw err;
      }
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const result = tool.handler(args);
      return {
        content: result.content || [{ type: 'text', text: 'ok' }],
        structuredContent: result.structuredContent,
        isError: false,
      };
    }

    case 'resources/list': {
      const entry = resourceEntry();
      return {
        resources: [
          {
            uri: entry.uri,
            name: entry.name,
            description: entry.description,
            mimeType: entry.mimeType,
            _meta: entry._meta,
          },
        ],
      };
    }

    case 'resources/templates/list':
      return { resourceTemplates: [] };

    case 'resources/read': {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        const err = new Error(`未知资源：${uri}`);
        err.code = -32002;
        throw err;
      }
      const html = loadAppHtml();
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME,
            text: html.text,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      };
    }

    case 'logging/setLevel':
    case 'resources/subscribe':
    case 'resources/unsubscribe':
      return {};

    case 'prompts/list':
      return { prompts: [] };

    default: {
      const err = new Error(`不支持的方法：${method}`);
      err.code = -32601;
      throw err;
    }
  }
}

const reply = (id, result) => send({ jsonrpc: '2.0', id, result });

function replyError(id, code, message, data) {
  send({
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });
}

function onMessage(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    replyError(null, -32700, 'JSON 解析失败', err.message);
    return;
  }
  if (Array.isArray(msg)) {
    for (const m of msg) onMessage(JSON.stringify(m));
    return;
  }
  const method = msg?.method;
  if (typeof method !== 'string') return; // a response to something we never sent
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  if (!hasId) {
    if (method === 'notifications/initialized') log('client initialized');
    return;
  }
  try {
    reply(msg.id, dispatch(method, msg.params));
  } catch (err) {
    const code = typeof err?.code === 'number' ? err.code : -32603;
    log(`error in ${method}: ${err?.stack || err?.message}`);
    replyError(msg.id, code, err?.message || '内部错误');
  }
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', onMessage);
rl.on('close', () => {
  log('stdin closed, exiting');
  process.exit(0);
});

process.on('uncaughtException', err => log('uncaughtException:', err?.stack || String(err)));
process.on('unhandledRejection', err => log('unhandledRejection:', err?.stack || String(err)));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

log('ready');
