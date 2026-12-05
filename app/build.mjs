#!/usr/bin/env node
/*
 * build.mjs — 把 app/src 打成一个完全自包含的 dist/app.html。
 *
 * 为什么必须单文件：Antigravity MCP App 的默认 CSP 是 `default-src 'none'`，
 * 只允许内联 script/style 与 data:/blob:。任何外链脚本、样式、字体、图片都会
 * 被直接拦掉，所以 SDK、业务代码、CSS 必须全部内联到一个文档里。
 *
 * 依赖来源是仓库内的 _vendor（离线可复现），不使用 npm CLI。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SRC = path.join(HERE, 'src');
const BUILD = path.join(HERE, '.build');
const DIST = path.join(ROOT, 'dist');
const VENDOR = path.join(ROOT, '_vendor');

const ESBUILD =
  process.env.ESBUILD_BIN ||
  path.join(VENDOR, 'esbuild-win32-x64', 'package', 'esbuild.exe');

const TARGET_NODE_MODULES = path.join(HERE, 'node_modules');

const PACKAGES = [
  {
    from: path.join(VENDOR, 'ext-apps', 'package'),
    to: path.join(TARGET_NODE_MODULES, '@modelcontextprotocol', 'ext-apps'),
  },
  {
    from: path.join(VENDOR, 'standard-schema', 'package'),
    to: path.join(TARGET_NODE_MODULES, '@standard-schema', 'spec'),
  },
];

const log = (...a) => console.log('[build]', ...a);

function ensureVendorPackages() {
  for (const pkg of PACKAGES) {
    if (!fs.existsSync(pkg.from)) {
      throw new Error(
        `缺少 vendored 依赖：${pkg.from}\n` +
          `请先下载到 _vendor/（见 README「构建」一节）。`,
      );
    }
    const marker = path.join(pkg.to, 'package.json');
    if (fs.existsSync(marker)) continue;
    fs.mkdirSync(path.dirname(pkg.to), { recursive: true });
    fs.cpSync(pkg.from, pkg.to, { recursive: true });
    log('vendored →', path.relative(ROOT, pkg.to));
  }
}

function runEsbuild(args) {
  const res = spawnSync(ESBUILD, args, { cwd: HERE, encoding: 'utf8' });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`esbuild 失败 (${res.status}):\n${res.stderr || res.stdout}`);
  }
  if (res.stderr && res.stderr.trim()) log(res.stderr.trim());
  return res;
}

function main() {
  fs.mkdirSync(BUILD, { recursive: true });
  fs.mkdirSync(DIST, { recursive: true });

  if (!fs.existsSync(ESBUILD)) {
    throw new Error(`找不到 esbuild 二进制：${ESBUILD}\n设置 ESBUILD_BIN 或补齐 _vendor/。`);
  }

  ensureVendorPackages();

  log('bundling JS…');
  runEsbuild([
    path.join(SRC, 'main.js'),
    '--bundle',
    '--format=iife',
    '--platform=browser',
    '--target=chrome114,safari16,firefox115',
    '--minify',
    '--charset=utf8',
    '--legal-comments=none',
    '--define:process.env.NODE_ENV="production"',
    `--outfile=${path.join(BUILD, 'app.js')}`,
  ]);

  log('minifying CSS…');
  runEsbuild([
    path.join(SRC, 'styles.css'),
    '--minify',
    '--charset=utf8',
    `--outfile=${path.join(BUILD, 'styles.css')}`,
  ]);

  let js = fs.readFileSync(path.join(BUILD, 'app.js'), 'utf8');
  let css = fs.readFileSync(path.join(BUILD, 'styles.css'), 'utf8');

  // 内联到 HTML 后，这些序列会提前终结 <script>/<style> 块。
  js = js.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
  css = css.replace(/<\/style/gi, '<\\/style');

  const template = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
  // 必须用 replacer 函数：字符串形式的替换值会把压缩代码里的 $&、$`、$' 
  // 当成替换模式展开，直接把产物写坏。
  const html = template
    .replace('<!--TD_STYLE-->', () => `<style>\n${css}\n</style>`)
    .replace('<!--TD_SCRIPT-->', () => `<script>\n${js}\n</script>`);

  const out = path.join(DIST, 'app.html');
  fs.writeFileSync(out, html, 'utf8');

  const bytes = Buffer.byteLength(html, 'utf8');
  const limit = 10 * 1024 * 1024;
  log(`dist/app.html  ${(bytes / 1024).toFixed(1)} KiB  (js ${(js.length / 1024).toFixed(
    1,
  )} KiB · css ${(css.length / 1024).toFixed(1)} KiB)`);

  if (bytes > limit) throw new Error(`产物 ${bytes} 字节超过 MCP App 的 10 MiB 上限`);

  // 自包含性检查：任何外链都会在 CSP 下失效，构建期直接拦下。
  const offenders = [];
  const attrRe = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = attrRe.exec(html))) {
    if (/^(?:https?:)?\/\//i.test(m[1])) offenders.push(m[1]);
  }
  const importRe = /@import\s+(?:url\()?["']?([^"')]+)/gi;
  while ((m = importRe.exec(html))) {
    if (/^(?:https?:)?\/\//i.test(m[1])) offenders.push(m[1]);
  }
  if (offenders.length) {
    throw new Error(`产物含外链资源，CSP 下会被拦截：${[...new Set(offenders)].slice(0, 5).join(', ')}`);
  }

  for (const required of ['ui/initialize', 'callServerTool', '--color-background-primary']) {
    if (!html.includes(required)) throw new Error(`产物缺少必需片段：${required}`);
  }

  // 内联脚本必须能被当作一段独立 JS 解析；build 阶段就验证，
  // 而不是等宿主里出现一块空白 iframe 才发现。
  const inline = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  try {
    new Function(inline);
  } catch (err) {
    throw new Error(`内联脚本语法错误（${inline.length} 字节）：${err.message}`);
  }
  if (inline.length < js.length * 0.98) {
    throw new Error(
      `内联脚本被截断：产物 ${inline.length} 字节 < 源 ${js.length} 字节（检查 </script 转义）`,
    );
  }

  log('OK — 单文件自包含，无外链，内联脚本语法通过');
  return out;
}

try {
  main();
} catch (err) {
  console.error('[build] 失败：', err.message);
  process.exit(1);
}
