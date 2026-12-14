#!/usr/bin/env node
/**
 * Build the first-party editor plugin and stage it as the installer seed.
 *
 * Output: apps/desktop/build/editor-plugin-seed — a complete plugin directory
 * (manifest + dist + ui + the language-server packages it spawns). The
 * electron-builder config ships it as `<resources>/editor-plugin`, and main's
 * seed step copies it into the USER plugins root on first launch (see
 * src/main/plugins/seed.ts).
 *
 * Only the runtime payload is staged: the UI and backend are already bundled
 * (vite / esbuild), so codemirror and the plugin SDK's sources stay behind,
 * and node_modules is limited to what the language servers need at runtime.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../..');
const pluginDir = join(repoRoot, 'templates', 'editor-plugin');
const outDir = join(here, '..', 'build', 'editor-plugin-seed');

/** Runtime packages the plugin's `contributes.processes` entries point at. */
const RUNTIME_NODE_MODULES = ['typescript', 'typescript-language-server', 'pyright'];

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

if (!existsSync(join(pluginDir, 'manifest.json'))) {
  fail(`找不到编辑器插件源码：${pluginDir}`);
}
if (!existsSync(join(pluginDir, 'node_modules'))) {
  fail(
    `编辑器插件依赖未安装。先执行：\n  cd templates/editor-plugin && npm install\n然后再运行本脚本。`,
  );
}

// ── 1. Build the plugin (dist/backend.mjs + ui/) ──
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
console.log('› building templates/editor-plugin');
const build = spawnSync(npm, ['run', 'build'], {
  cwd: pluginDir,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (build.status !== 0) fail('编辑器插件构建失败');

// ── 2. Stage the runtime payload ──
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

for (const entry of ['manifest.json', 'README.md', 'dist', 'ui']) {
  const from = join(pluginDir, entry);
  if (!existsSync(from)) fail(`构建产物缺失：${from}`);
  cpSync(from, join(outDir, entry), { recursive: true });
}

mkdirSync(join(outDir, 'node_modules'), { recursive: true });
for (const pkg of RUNTIME_NODE_MODULES) {
  const from = join(pluginDir, 'node_modules', pkg);
  if (!existsSync(from)) fail(`语言服务依赖缺失：${from}`);
  cpSync(from, join(outDir, 'node_modules', pkg), { recursive: true });
}

// ── 3. Report ──
function sizeOf(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += sizeOf(path);
    else if (entry.isFile()) total += statSync(path).size;
  }
  return total;
}

const mb = (sizeOf(outDir) / 1024 / 1024).toFixed(1);
console.log(`✓ editor plugin seed staged at ${outDir} (${mb} MB)`);
