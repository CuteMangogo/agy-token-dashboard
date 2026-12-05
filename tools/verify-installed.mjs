#!/usr/bin/env node
/*
 * tools/verify-installed.mjs — 用「宿主真正会执行的那条命令行」验证插件。
 *
 * 它读 plugin 目录里的 mcp_config.json，把 ${PLUGIN_ROOT} / ${PLUGIN_DATA}
 * 按官方语义展开，从一个无关的工作目录把服务器拉起来，然后跑一轮握手 +
 * resources/read + 工具调用。这样能覆盖 test_mcp_app.mjs 覆盖不到的一点：
 * 路径展开后还对不对（尤其是相对 cwd 的假设）。
 *
 * 用法：
 *   node tools/verify-installed.mjs
 *   node tools/verify-installed.mjs "C:\path\to\plugins\agy-token-dashboard"
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const DEFAULT_PLUGIN = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-token-dashboard');
const PLUGIN = path.resolve(process.argv[2] || process.env.PLUGIN_DIR || DEFAULT_PLUGIN);

let pass = 0;
const fails = [];
const ok = (name, cond, detail) => {
  if (cond) {
    pass++;
    console.log('  \u2713 ' + name);
  } else {
    fails.push(name + (detail ? ' — ' + detail : ''));
    console.log('  \u2717 ' + name + (detail ? ' — ' + detail : ''));
  }
};

function expand(value, root, data) {
  return String(value)
    .replaceAll('${PLUGIN_ROOT}', root)
    .replaceAll('${PLUGIN_DATA}', data);
}

async function main() {
  console.log('验证已安装插件');
  console.log('  plugin:', PLUGIN);

  const cfgPath = path.join(PLUGIN, 'mcp_config.json');
  ok('mcp_config.json 存在', fs.existsSync(cfgPath), cfgPath);
  ok('plugin.json 存在', fs.existsSync(path.join(PLUGIN, 'plugin.json')));
  ok('dist/app.html 存在', fs.existsSync(path.join(PLUGIN, 'dist', 'app.html')));

  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const names = Object.keys(cfg.mcpServers || {});
  ok('声明了 1 个 server', names.length === 1, names.join(','));
  const serverKey = names[0];
  const server = cfg.mcpServers[serverKey];
  ok('server 带 command', typeof server.command === 'string' && server.command.length > 0);
  ok('command 指向的文件存在或为 PATH 中的 node', server.command === 'node' || fs.existsSync(server.command), server.command);
  ok(
    'args 使用 ${PLUGIN_ROOT} / ${PLUGIN_DATA} 占位',
    (server.args || []).some(a => a.includes('${PLUGIN_ROOT}')) &&
      (server.args || []).some(a => a.includes('${PLUGIN_DATA}')),
    JSON.stringify(server.args),
  );

  const data = server.args
    .map(a => expand(a, PLUGIN, path.join(PLUGIN, 'data')))
    .find(a => a.includes('--data-dir='));
  const dataDir = data ? data.slice('--data-dir='.length) : path.join(PLUGIN, 'data');
  const args = server.args.map(a => expand(a, PLUGIN, dataDir));

  const pj = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'plugin.json'), 'utf8'));
  ok('plugin.json 有 name', typeof pj.name === 'string' && pj.name.length > 0);
  ok('plugin.json 有 description', typeof pj.description === 'string' && pj.description.length > 20);
  ok('logo 路径是相对的', !path.isAbsolute(pj.logo || '') && !/^https?:/i.test(pj.logo || ''));
  ok(
    'logo 文件存在',
    fs.existsSync(path.join(PLUGIN, pj.logo || 'assets/logo.svg')),
    pj.logo,
  );
  // 严格按官方文档列出的 plugin.json 字段；多写的会被加载器静默丢弃，
  // 所以这里直接当错误报出来，避免"写了以为生效"。
  const allowed = new Set([
    'name', 'displayName', 'version', 'description', 'logo', 'suggestedPrompts',
    'author', 'homepage', 'repository', 'disabled',
  ]);
  const unknown = Object.keys(pj).filter(k => !allowed.has(k));
  ok('plugin.json 只含文档允许的字段', unknown.length === 0, unknown.join(','));
  ok(
    'suggestedPrompts ≤ 3 且非空',
    Array.isArray(pj.suggestedPrompts) &&
      pj.suggestedPrompts.length > 0 &&
      pj.suggestedPrompts.length <= 3 &&
      pj.suggestedPrompts.every(p => typeof p === 'string' && p.trim().length > 0),
    JSON.stringify(pj.suggestedPrompts),
  );

  // 从无关目录启动，验证服务器不依赖 cwd
  const child = spawn(server.command, args, {
    cwd: os.tmpdir(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PLUGIN_ROOT: '' },
  });

  let buf = '';
  let stderr = '';
  const pending = new Map();
  let nextId = 1;
  const bad = [];

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', d => {
    stderr += d;
  });
  child.stdout.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        bad.push(line.slice(0, 120));
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('超时：' + method));
        }
      }, 25000);
    });

  try {
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'verify-installed', version: '1' },
    });
    ok('握手成功', !!init.result?.serverInfo, JSON.stringify(init.error));

    const read = await rpc('resources/read', { uri: 'ui://token-dashboard/app.html' });
    const content = read.result?.contents?.[0];
    const bytes = content ? Buffer.byteLength(content.text, 'utf8') : 0;
    ok('resources/read 返回 mcp-app MIME', content?.mimeType === 'text/html;profile=mcp-app', content?.mimeType);
    ok('资源不是 fallback 错误页', !content?.text?.includes('看板资源尚未生成'));
    ok('资源体积合理', bytes > 100 * 1024 && bytes < 10 * 1024 * 1024, bytes + ' 字节');

    const entry = await rpc('tools/call', { name: 'open_token_dashboard', arguments: {} });
    const sc = entry.result?.structuredContent;
    ok('入口工具可用', !!sc, JSON.stringify(entry.error));
    ok('入口载荷是瘦身版', sc?.fallback === true && Array.isArray(sc?.conversations));
    ok('入口载荷 < 1 MiB', Buffer.byteLength(JSON.stringify(sc || {}), 'utf8') < 1024 * 1024);

    const stats = await rpc('tools/call', { name: 'app_get_usage_stats', arguments: {} });
    const full = stats.result?.structuredContent;
    ok('全量统计可用', full?.ok !== false && Array.isArray(full?.conversations));
    ok('解析到真实对话', (full?.conversations?.length || 0) > 0, String(full?.coverage?.conversations));

    const quota = await rpc('tools/call', { name: 'app_get_quota', arguments: {} });
    const q = quota.result?.structuredContent?.quota;
    ok('额度文件指向 PLUGIN_DATA', q?.file === path.join(dataDir, 'quota_cache.json'), q?.file);

    ok('stdout 无非 JSON 输出', bad.length === 0, bad.join(' | '));
  } catch (err) {
    ok('运行时无异常', false, err.message);
  } finally {
    child.stdin.end();
    child.kill();
  }

  console.log('');
  if (fails.length) {
    console.log(`失败 ${fails.length} 项 / 通过 ${pass} 项`);
    for (const f of fails) console.log('  - ' + f);
    console.log('\nstderr 末尾：\n' + stderr.split('\n').slice(-12).join('\n'));
    process.exit(1);
  }
  console.log(`全部通过：${pass} 项断言`);
  console.log(`server 名（宿主内全名）: ${pj.name}_${serverKey}`);
}

main().catch(err => {
  console.error('验证失败：', err?.stack || err);
  process.exit(1);
});
