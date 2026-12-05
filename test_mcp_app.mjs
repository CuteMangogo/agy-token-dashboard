#!/usr/bin/env node
/*
 * test_mcp_app.mjs — end-to-end self test for the Antigravity MCP App.
 *
 * Runs the real server over the real stdio transport and asserts every part of
 * the contract the host depends on:
 *
 *   1. stdout is pure JSON-RPC (no log lines, no banner)
 *   2. initialize / notifications/initialized handshake
 *   3. tools/list: entry `_meta` shape, app-only visibility
 *   4. resources/list + resources/read: MIME, size, self-containment
 *   5. entry tool call with `{}` (exactly how entrypoints launch it)
 *   6. every app-only tool, including the quota write round-trip
 *   7. the brain log parser against independently counted ground truth
 *
 * Usage: node test_mcp_app.mjs [--verbose]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'bin', 'server.mjs');
const HTML = path.join(HERE, 'dist', 'app.html');
const BRAIN = process.env.AGY_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const VERBOSE = process.argv.includes('--verbose');

const APP_URI = 'ui://token-dashboard/app.html';
const MIME = 'text/html;profile=mcp-app';

/* ------------------------------------------------------------------ */
/* tiny assertion harness                                              */
/* ------------------------------------------------------------------ */

let passed = 0;
const failures = [];
const notes = [];

function ok(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  \u2713 ${name}`);
    return true;
  }
  failures.push({ name, detail });
  console.log(`  \u2717 ${name}${detail ? ` — ${detail}` : ''}`);
  return false;
}

function eq(name, actual, expected) {
  return ok(name, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

function note(msg) {
  notes.push(msg);
  console.log(`    · ${msg}`);
}

function section(title) {
  console.log(`\n${title}`);
}

/* ------------------------------------------------------------------ */
/* JSON-RPC client over stdio                                          */
/* ------------------------------------------------------------------ */

class Client {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.rawLines = [];
    this.badLines = [];
    this.stderr = '';
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        this.rawLines.push(line);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          this.badLines.push(line);
          continue;
        }
        if (msg && msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(Object.assign(new Error(msg.error.message), { rpc: msg.error }));
          else resolve(msg.result);
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      this.stderr += chunk;
    });
  }

  request(method, params) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify(payload) + '\n');
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`超时：${method}`));
        }
      }, 30000);
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async callTool(name, args) {
    return this.request('tools/call', { name, arguments: args ?? {} });
  }
}

/* ------------------------------------------------------------------ */
/* ground truth: count transcript lines ourselves                      */
/* ------------------------------------------------------------------ */

function groundTruth() {
  if (!fs.existsSync(BRAIN)) return null;
  let conversations = 0;
  let lines = 0;
  let withUsage = 0;
  let exactBilledTotal = 0;
  for (const entry of fs.readdirSync(BRAIN, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(BRAIN, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(file)) continue;
    conversations++;
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        lines++;
        if (
          obj.type === 'PLANNER_RESPONSE' &&
          (typeof obj.output_tokens === 'number' ||
            typeof obj.input_tokens === 'number' ||
            typeof obj.cache_read_tokens === 'number')
        ) {
          withUsage++;
          exactBilledTotal +=
            (obj.input_tokens || 0) + (obj.cache_read_tokens || 0) + (obj.output_tokens || 0);
        }
      } catch {
        /* ignore */
      }
    }
  }
  return { conversations, lines, withUsage, exactBilledTotal };
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  console.log('Antigravity MCP App 自测');
  console.log('='.repeat(64));
  note(`server  : ${SERVER}`);
  note(`html    : ${HTML}`);
  note(`brain   : ${BRAIN}`);

  /* ---------- 0. build artifacts ---------- */
  section('0. 构建产物');
  ok('dist/app.html 存在', fs.existsSync(HTML), HTML);
  if (fs.existsSync(HTML)) {
    const size = fs.statSync(HTML).size;
    ok('app.html < 10 MiB', size < 10 * 1024 * 1024, `${size} 字节`);
    note(`app.html 体积 ${(size / 1024).toFixed(1)} KiB`);
  }

  /* ---------- 1. spawn ---------- */
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-td-test-'));
  const child = spawn(process.execPath, [SERVER, `--data-dir=${dataDir}`, `--brain-dir=${BRAIN}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PLUGIN_ROOT: HERE },
  });

  const client = new Client(child);
  const exited = new Promise(resolve => child.on('exit', resolve));

  try {
    /* ---------- 2. handshake ---------- */
    section('2. MCP 握手');
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test_mcp_app', version: '1.0.0' },
    });
    eq('回显 protocolVersion', init.protocolVersion, '2025-06-18');
    ok('声明 tools 能力', !!init.capabilities?.tools);
    ok('声明 resources 能力', !!init.capabilities?.resources);
    eq('serverInfo.name', init.serverInfo?.name, 'agy-token-dashboard');
    client.notify('notifications/initialized', {});

    const pong = await client.request('ping', {});
    ok('ping 返回空对象', pong && typeof pong === 'object');

    /* ---------- 3. tools/list ---------- */
    section('3. tools/list 与 _meta 契约');
    const { tools } = await client.request('tools/list', {});
    ok('返回工具列表', Array.isArray(tools) && tools.length > 0, `${tools?.length} 个工具`);

    const entry = tools.find(t => t.name === 'open_token_dashboard');
    ok('入口工具存在', !!entry);
    if (entry) {
      eq('入口 resourceUri', entry._meta?.ui?.resourceUri, APP_URI);
      const eps = entry._meta?.['com.google.antigravity/ui']?.entrypoints ?? [];
      ok('entrypoints 有 2 项', eps.length === 2, JSON.stringify(eps));
      const types = eps.map(e => e.type).sort();
      eq('entrypoints 类型', types.join(','), 'aux_pane,global');
      ok('entrypoints 标题均为「Token 统计」', eps.every(e => e.title === 'Token 统计'));
      const schema = entry.inputSchema;
      eq('入口 inputSchema.type', schema?.type, 'object');
      eq('入口无必填参数', JSON.stringify(schema?.required ?? []), '[]');
      ok(
        '入口所有参数可选',
        Object.keys(schema?.properties ?? {}).length > 0 &&
          !(schema.required && schema.required.length),
      );
    }

    const appOnly = tools.filter(t => t.name.startsWith('app_'));
    ok('存在 app-only 工具', appOnly.length >= 4, `${appOnly.length} 个`);
    ok(
      'app-only 工具都声明 visibility=["app"]',
      appOnly.every(t => {
        const v = t._meta?.ui?.visibility;
        return Array.isArray(v) && v.length === 1 && v[0] === 'app';
      }),
      appOnly.map(t => `${t.name}:${JSON.stringify(t._meta?.ui?.visibility)}`).join(' '),
    );
    ok(
      'app-only 工具都不带 entrypoints',
      appOnly.every(t => !t._meta?.['com.google.antigravity/ui']),
    );
    const everyToolHasSchema = tools.every(
      t => t.inputSchema && t.inputSchema.type === 'object' && t.description,
    );
    ok('每个工具都有 object inputSchema 与 description', everyToolHasSchema);

    /* ---------- 4. resources ---------- */
    section('4. resources/list + resources/read');
    const list = await client.request('resources/list', {});
    const res = list.resources?.find(r => r.uri === APP_URI);
    ok('资源已声明', !!res);
    eq('资源 MIME', res?.mimeType, MIME);

    const read = await client.request('resources/read', { uri: APP_URI });
    const content = read.contents?.[0];
    ok('contents 非空', Array.isArray(read.contents) && read.contents.length === 1);
    eq('contents mimeType', content?.mimeType, MIME);
    ok('contents text 非空', typeof content?.text === 'string' && content.text.length > 1000, `${content?.text?.length ?? 0} 字符`);
    const htmlText = content?.text ?? '';
    ok('HTML 体积 < 10 MiB', Buffer.byteLength(htmlText, 'utf8') < 10 * 1024 * 1024);
    ok('HTML 是完整文档', /<!doctype html>/i.test(htmlText) && /<\/html>/i.test(htmlText));

    /* self-containment: no external network references at all */
    const externals = [];
    const attrRe = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
    let m;
    while ((m = attrRe.exec(htmlText))) {
      const url = m[1];
      if (/^(?:https?:)?\/\//i.test(url)) externals.push(url);
    }
    const importRe = /@import\s+(?:url\()?["']?([^"')]+)/gi;
    while ((m = importRe.exec(htmlText))) {
      if (/^(?:https?:)?\/\//i.test(m[1])) externals.push(m[1]);
    }
    ok('无任何外链资源（CSP default-src none 安全）', externals.length === 0, externals.slice(0, 5).join(', '));
    ok('无 fetch/XHR 到外部域', !/fetch\(\s*["'`]https?:/i.test(htmlText));
    ok('内联了 MCP Apps SDK（存在 ui/initialize 桥）', /ui\/initialize|ontoolresult|callServerTool/.test(htmlText));
    ok('使用宿主 CSS 变量', /--color-background-primary/.test(htmlText) && /--color-text-primary/.test(htmlText));
    ok('不依赖 localStorage', !/localStorage\s*\./.test(htmlText));

    /* ---------- 5. entry tool ---------- */
    section('5. 入口工具（入口以 {} 启动）');
    const entryResult = await client.callTool('open_token_dashboard', {});
    ok('入口调用成功', !entryResult.isError);
    const entryText = entryResult.content?.[0]?.text ?? '';
    ok('入口返回可读文本', entryText.length > 40, `${entryText.length} 字符`);
    if (VERBOSE) console.log(entryText.split('\n').map(l => '      ' + l).join('\n'));
    const slim = entryResult.structuredContent;
    ok('structuredContent 存在', !!slim);
    ok('入口载荷 < 1 MiB（轨迹上限）', Buffer.byteLength(JSON.stringify(slim), 'utf8') < 1024 * 1024);
    ok('入口载荷含 kpis', !!slim?.kpis);
    ok('入口载荷含 estimator', !!slim?.estimator);
    ok('入口载荷含 quota 槽位', 'quota' in (slim ?? {}));
    eq('默认口径为真实用量 billed', slim?.view, 'billed');

    /* ---------- 6. app-only tools ---------- */
    section('6. app-only 工具');
    const stats = await client.callTool('app_get_usage_stats', { view: 'estimate', days: 30 });
    const s = stats.structuredContent;
    ok('stats 成功', s?.ok !== false);
    ok('解析到对话', Array.isArray(s?.conversations) && s.conversations.length > 0, `${s?.conversations?.length} 个`);
    eq('系列长度 = 30 天', s?.series?.length, 30);
    eq('周系列长度 = 7 天', s?.week?.series?.length, 7);
    ok('kpis.week 有数值', typeof s?.kpis?.week?.estimate === 'number');
    ok('kpis.month 有数值', typeof s?.kpis?.month?.estimate === 'number');
    ok('kpis.current 已选择对话', !!s?.kpis?.current?.id);
    const cats = s?.totals?.categories ?? {};
    ok(
      '四类分类齐全（+system）',
      ['user', 'thinking', 'reply', 'tools', 'system'].every(k => typeof cats[k] === 'number'),
      JSON.stringify(cats),
    );
    ok('估算总量 > 0', s?.totals?.estimate > 0, String(s?.totals?.estimate));
    ok('真实计费口径 > 0', s?.totals?.billed > 0, String(s?.totals?.billed));
    ok('字数口径 > 0', s?.totals?.chars > 0, String(s?.totals?.chars));
    ok('估算器已用真实样本校准', s?.estimator?.fitted === true, JSON.stringify(s?.estimator));
    note(
      `估算模型：cjk=${s?.estimator?.cjkPerChar?.toFixed(3)} / nonCjk=${s?.estimator?.nonCjkPerChar?.toFixed(
        3,
      )}，样本 ${s?.estimator?.samples}，token 加权误差 ${((s?.estimator?.mape ?? 0) * 100).toFixed(1)}%`,
    );
    const sortedOk = s.conversations.every(
      (c, i) => i === 0 || c.billed <= s.conversations[i - 1].billed,
    );
    ok('排行按 billed 降序', sortedOk);
    ok(
      '每个对话都有分类与上下文峰值',
      s.conversations.every(c => c.categories && typeof c.peakPrompt === 'number'),
    );

    /* ---------- 7. ground truth ---------- */
    section('7. 日志解析正确性（对照独立统计）');
    const truth = groundTruth();
    if (!truth) {
      note('跳过：找不到 brain 目录');
    } else {
      note(`磁盘真值：${truth.conversations} 个对话 / ${truth.lines} 条记录 / ${truth.withUsage} 条带 usage`);
      eq('对话数与磁盘一致', s.coverage.conversations, truth.conversations);
      ok(
        '记录数不超过磁盘行数（去重后）',
        s.coverage.records <= truth.lines && s.coverage.records > truth.lines * 0.9,
        `解析 ${s.coverage.records} / 磁盘 ${truth.lines}`,
      );
      eq('带 usage 记录数与磁盘一致', s.coverage.recordsWithUsage, truth.withUsage);
      const knownReal = s.conversations.reduce((a, c) => a + (c.realRecords || 0), 0);
      eq('对话级 realRecords 求和一致', knownReal, truth.withUsage);
      const billedRealConvs = s.conversations
        .filter(c => c.realRecords > 0)
        .reduce((a, c) => a + c.billed, 0);
      eq('有真实记录的对话 billed 与磁盘 PLANNER_RESPONSE 总和完全一致', billedRealConvs, truth.exactBilledTotal);
    }

    /* ---------- 8. detail ---------- */
    section('8. 单对话分步明细');
    const firstId = s.conversations[0]?.id;
    const detail = (await client.callTool('app_get_conversation_detail', {
      conversationId: firstId,
      limit: 40,
    })).structuredContent;
    ok('detail 成功', detail?.ok === true, detail?.error);
    ok('返回 steps', Array.isArray(detail?.steps) && detail.steps.length > 0, `${detail?.steps?.length} 步`);
    ok(
      '每步带分类与步骤号',
      detail.steps.every(x => typeof x.step === 'number' && x.categories),
    );
    const bad = (await client.callTool('app_get_conversation_detail', {
      conversationId: 'does-not-exist',
    })).structuredContent;
    ok('不存在的对话返回 ok:false', bad?.ok === false);

    /* ---------- 9. quota ---------- */
    section('9. 额度槽位读写');
    const emptyQuota = (await client.callTool('app_get_quota', {})).structuredContent;
    ok('初始未配置', emptyQuota?.quota?.present === false);

    const saved = (await client.callTool('app_save_quota_snapshot', {
      weekly: { percent: 42.5, resetsAt: '2026-11-30T00:00:00+08:00' },
      fiveHour: { percent: 18 },
      plan: 'test-plan',
    })).structuredContent;
    ok('写入成功', saved?.ok === true);
    ok('quota_cache.json 已落盘', fs.existsSync(path.join(dataDir, 'quota_cache.json')));
    eq('周额度百分百位', saved?.quota?.weekly?.percent, 42.5);
    eq('5h 百分位', saved?.quota?.fiveHour?.percent, 18);
    ok('重置时间可解析', typeof saved?.quota?.weekly?.resetsAt === 'number');

    const reread = (await client.callTool('app_get_quota', {})).structuredContent;
    eq('再次读取一致', reread?.quota?.weekly?.percent, 42.5);

    /* tolerate an external CLI's field naming */
    fs.writeFileSync(
      path.join(dataDir, 'quota_cache.json'),
      JSON.stringify({ used_percent: 71, reset_at: '2026-12-01T00:00:00Z', source: 'antigravity-usage' }),
      'utf8',
    );
    const alt = (await client.callTool('app_get_quota', {})).structuredContent;
    eq('兼容外部 CLI 字段 used_percent', alt?.quota?.weekly?.percent, 71);
    ok('兼容外部 CLI 字段 reset_at', typeof alt?.quota?.weekly?.resetsAt === 'number');
    eq('记录来源', alt?.quota?.source, 'antigravity-usage');

    /* ---------- 10. prefs ---------- */
    section('10. 偏好持久化（替代 localStorage）');
    const prefs = (await client.callTool('app_save_prefs', { view: 'chars', range: 30, sortKey: 'chars' }))
      .structuredContent;
    ok('写入偏好', prefs?.ok === true);
    eq('view 已保存', prefs?.prefs?.view, 'chars');
    eq('range 已保存', prefs?.prefs?.range, 30);
    const stats2 = (await client.callTool('app_get_usage_stats', {})).structuredContent;
    eq('下次读取沿用偏好 view', stats2?.view, 'chars');
    eq('下次读取沿用偏好 days', stats2?.days, 30);

    /* ---------- 11. protocol hygiene ---------- */
    section('11. 协议与输出卫生');
    const unknown = await client
      .request('whatever/nope', {})
      .then(() => null)
      .catch(e => e);
    ok('未知方法返回错误', !!unknown?.rpc);
    eq('未知方法错误码', unknown?.rpc?.code, -32601);

    const badTool = await client.callTool('nope_not_a_tool', {}).catch(e => e);
    ok('未知工具返回错误', !!badTool?.rpc);
    eq('未知工具错误码', badTool?.rpc?.code, -32602);

    const badRes = await client.request('resources/read', { uri: 'ui://nope' }).catch(e => e);
    ok('未知资源返回错误', !!badRes?.rpc);

    ok('stdout 全部是合法 JSON-RPC', client.badLines.length === 0, client.badLines.slice(0, 2).join(' | '));
    const allFrames = client.rawLines.every(line => {
      try {
        const o = JSON.parse(line);
        return o && o.jsonrpc === '2.0';
      } catch {
        return false;
      }
    });
    ok('每行都带 jsonrpc:"2.0"', allFrames);
    note(`共 ${client.rawLines.length} 帧 JSON-RPC，stderr ${client.stderr.length} 字节`);

    /* ---------- 12. empty brain ---------- */
    section('12. 空日志目录的健壮性');
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-td-empty-'));
    const child2 = spawn(process.execPath, [SERVER, `--data-dir=${emptyDir}`, `--brain-dir=${emptyDir}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PLUGIN_ROOT: HERE },
    });
    const c2 = new Client(child2);
    try {
      await c2.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      const emptyStats = (await c2.callTool('app_get_usage_stats', {})).structuredContent;
      ok('空目录不崩溃', !!emptyStats);
      eq('空目录对话数为 0', emptyStats?.coverage?.conversations, 0);
      eq('空目录估算为 0', emptyStats?.totals?.estimate, 0);
      eq('空目录系列仍为 7 天', emptyStats?.series?.length, 7);
      const emptyEntry = (await c2.callTool('open_token_dashboard', {})).content?.[0]?.text ?? '';
      ok('空目录入口仍返回提示文本', emptyEntry.length > 20);
    } finally {
      child2.stdin.end();
      child2.kill();
    }

    /* ---------- 13. 数据自洽 ---------- */
    section('13. 聚合数字自洽');
    const sumSeries = (series, key) => series.reduce((a, d) => a + (d[key] || 0), 0);
    const near = (a, b, tol = 0.005) => Math.abs(a - b) <= Math.max(2, Math.abs(b) * tol);
    const allCats = ['user', 'thinking', 'reply', 'tools', 'system'];

    ok(
      '周序列估算之和 = 周总计',
      near(sumSeries(s.week.series, 'estimate'), s.week.totals.estimate),
      `${sumSeries(s.week.series, 'estimate')} vs ${s.week.totals.estimate}`,
    );
    ok(
      '月序列估算之和 = 月总计',
      near(sumSeries(s.month.series, 'estimate'), s.month.totals.estimate),
      `${sumSeries(s.month.series, 'estimate')} vs ${s.month.totals.estimate}`,
    );
    ok(
      '月序列真实口径之和 = 月总计',
      near(sumSeries(s.month.series, 'billed'), s.month.totals.billed),
      `${sumSeries(s.month.series, 'billed')} vs ${s.month.totals.billed}`,
    );
    ok(
      '对话估算之和 = 全量总计',
      near(s.conversations.reduce((a, c) => a + c.estimate, 0), s.totals.estimate),
      `${s.conversations.reduce((a, c) => a + c.estimate, 0)} vs ${s.totals.estimate}`,
    );
    ok(
      '对话真实口径之和 = 全量总计',
      near(s.conversations.reduce((a, c) => a + c.billed, 0), s.totals.billed),
    );
    ok(
      '月度合计 ≥ 周度合计',
      s.month.totals.estimate >= s.week.totals.estimate - 1,
      `${s.month.totals.estimate} vs ${s.week.totals.estimate}`,
    );
    const catSum = allCats.reduce((a, k) => a + (s.totals.categories[k] || 0), 0);
    ok('五类之和 ≈ 估算总量', near(catSum, s.totals.estimate, 0.002), `${catSum} vs ${s.totals.estimate}`);
    ok(
      '每条对话的分类之和 ≈ 自身估算',
      s.conversations.every(c =>
        near(allCats.reduce((a, k) => a + (c.categories[k] || 0), 0), c.estimate, 0.01),
      ),
    );
    const todayIso = new Date(Date.now() + (s.tzOffsetMinutes ?? -new Date().getTimezoneOffset()) * 60000)
      .toISOString()
      .slice(0, 10);
    ok(
      '周序列以今天结尾',
      s.week.series[s.week.series.length - 1].date === todayIso,
      s.week.series.at(-1)?.date,
    );
    const dates = s.month.series.map(d => d.date);
    ok('月序列日期严格递增', dates.every((d, i) => i === 0 || d > dates[i - 1]));
    ok(
      '每天都有完整分类字段',
      s.month.series.every(d => d.categories && typeof d.categories.tools === 'number'),
    );
  } finally {
    child.stdin.end();
    child.kill();
    await Promise.race([exited, new Promise(r => setTimeout(r, 2000))]);
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* Windows may hold a handle briefly */
    }
  }

  /* ---------- summary ---------- */
  console.log('\n' + '='.repeat(64));
  if (failures.length === 0) {
    console.log(`全部通过：${passed} 项断言`);
    process.exit(0);
  }
  console.log(`失败 ${failures.length} 项 / 通过 ${passed} 项`);
  for (const f of failures) console.log(`  - ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  process.exit(1);
}

main().catch(err => {
  console.error('\n自测崩溃：', err?.stack || err);
  process.exit(1);
});
