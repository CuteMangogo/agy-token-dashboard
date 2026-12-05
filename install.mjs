#!/usr/bin/env node
/*
 * install.mjs — 把插件装进 Antigravity 的用户插件目录。
 *
 *   ~/.gemini/config/plugins/<name>/
 *
 * 官方文档（builtin/skills/mcp-and-plugin 指南）说明：该目录下只要有一个
 * plugin.json 就会被自动发现，没有单独的注册步骤；新插件无需重启即可生效。
 * 本脚本只做文件复制，不调用任何语言服务器的 RPC，也不改动 config.json。
 *
 * 用法：
 *   node install.mjs            # 安装/覆盖
 *   node install.mjs --dry      # 只看会复制什么
 *   node install.mjs --uninstall
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_NAME = 'agy-token-dashboard';
const TARGET_ROOT = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const TARGET = path.join(TARGET_ROOT, PLUGIN_NAME);

const DRY = process.argv.includes('--dry');
const UNINSTALL = process.argv.includes('--uninstall');

/**
 * 只复制运行时需要的东西；开发脚手架（app/ 源码、_vendor、_preview）留在仓库里，
 * 免得装出来一个「看起来能构建、其实缺依赖」的目录。
 */
const INCLUDE = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'bin',
  'dist',
  'assets',
  'test_mcp_app.mjs',
];

const EXCLUDE_DIRS = new Set(['node_modules', '_vendor', '_preview', '_probe', '.build', 'data']);

function walk(rel, out) {
  const abs = path.join(HERE, rel);
  if (!fs.existsSync(abs)) return;
  const st = fs.statSync(abs);
  if (st.isDirectory()) {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (EXCLUDE_DIRS.has(entry.name)) continue;
      walk(path.join(rel, entry.name), out);
    }
  } else {
    out.push(rel);
  }
}

function main() {
  if (UNINSTALL) {
    if (!fs.existsSync(TARGET)) {
      console.log('未安装：', TARGET);
      return;
    }
    if (DRY) {
      console.log('[dry] 将删除', TARGET);
      return;
    }
    fs.rmSync(TARGET, { recursive: true, force: true });
    console.log('已卸载：', TARGET);
    return;
  }

  if (!fs.existsSync(path.join(HERE, 'dist', 'app.html'))) {
    console.error('缺少 dist/app.html，请先运行：node app/build.mjs');
    process.exit(1);
  }

  const files = [];
  for (const rel of INCLUDE) walk(rel, files);

  console.log(`源   ${HERE}`);
  console.log(`目标 ${TARGET}`);
  console.log(`文件 ${files.length} 个`);

  if (DRY) {
    for (const f of files) console.log('  ', f);
    return;
  }

  fs.mkdirSync(TARGET, { recursive: true });
  for (const rel of files) {
    const from = path.join(HERE, rel);
    const to = path.join(TARGET, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }

  // 数据目录（${PLUGIN_DATA}）由宿主创建；预建一个保证首次运行前也能读
  const dataDir = path.join(TARGET, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  console.log('安装完成。');
  console.log('');
  console.log('接下来在 Antigravity 里：');
  console.log('  1. 右侧辅助栏「+」菜单 → Token 统计');
  console.log('  2. 左侧边栏 → Token 统计');
  console.log(`  3. 管理/开关：[${PLUGIN_NAME}](customization://${PLUGIN_NAME})`);
  console.log('');
  console.log('若列表里还没出现，到「MCP Servers」设置里重启该服务器即可（无需重启应用）。');
}

main();
