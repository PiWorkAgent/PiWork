#!/usr/bin/env node
/**
 * Stage the first-party editor plugin as the installer seed.
 *
 * Output: apps/desktop/build/editor-plugin-seed — a complete plugin directory
 * (manifest + dist + ui + the language-server packages it spawns). The
 * electron-builder config ships it as `<resources>/editor-plugin`, and main's
 * seed step copies it into the USER plugins root on first launch (see
 * src/main/plugins/seed.ts).
 *
 * The plugin's source lives in its own repository (PiWorkAgent/PiWork-Plugin-Editor)
 * and is distributed through the plugin market as a GitHub Release. This
 * script downloads the latest release's index.json, verifies the zip against
 * the index's sha256/size, and extracts the runtime payload — the same bytes
 * a market install would get.
 *
 * Set PI_EDITOR_PLUGIN_INDEX_URL to build against a non-default index
 * (local market / offline mirror); it must follow the same schema.
 */

import AdmZip from 'adm-zip';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const outDir = join(here, '..', 'build', 'editor-plugin-seed');
const seedDir = join(here, '..', 'build', 'editor-plugin-seed.zip');

const PLUGIN_ID = 'com.pi.editor';
const INDEX_URL =
  process.env.PI_EDITOR_PLUGIN_INDEX_URL ||
  'https://github.com/PiWorkAgent/PiWork-Plugin-Editor/releases/latest/download/index.json';

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

async function download(url, label) {
  console.log(`› downloading ${label}: ${url}`);
  let res;
  try {
    res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  } catch (err) {
    fail(`下载 ${label} 失败：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) fail(`下载 ${label} 失败：HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// ── 1. Resolve the latest release from its market index ──
const indexBuf = await download(INDEX_URL, 'plugin index.json');
let entry;
try {
  const index = JSON.parse(indexBuf.toString('utf8'));
  entry = (index.plugins ?? []).find((p) => p.id === PLUGIN_ID);
} catch (err) {
  fail(`index.json 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
}
if (!entry) fail(`index.json 里没有 ${PLUGIN_ID}`);
if (!entry.url || !entry.sha256 || !Number.isInteger(entry.size)) {
  fail(`index.json 的 ${PLUGIN_ID} 条目缺少 url/sha256/size`);
}
console.log(`› ${entry.id}@${entry.version} (api ${entry.apiVersion})`);

// ── 2. Download the release zip and verify it before touching the output ──
const zipBytes = await download(entry.url, 'plugin zip');
if (zipBytes.length !== entry.size) {
  fail(`大小不匹配：期望 ${entry.size}，实际 ${zipBytes.length}`);
}
const sha256 = createHash('sha256').update(zipBytes).digest('hex');
if (sha256 !== entry.sha256) {
  fail(`sha256 不匹配：期望 ${entry.sha256}，实际 ${sha256}`);
}

// ── 3. Extract the runtime payload (zip-slip safe) ──
const zip = new AdmZip(zipBytes);
const rootAbs = resolve(outDir);
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

let files = 0;
for (const item of zip.getEntries()) {
  if (item.isDirectory) continue;
  const name = item.entryName.replace(/\\/g, '/');
  const target = resolve(rootAbs, name);
  const rel = relative(rootAbs, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    fail(`zip 条目越界：${item.entryName}`);
  }
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, item.getData());
  files += 1;
}

if (!existsSync(join(outDir, 'manifest.json'))) fail('解压后缺少 manifest.json');
const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
if (manifest.id !== PLUGIN_ID) fail(`manifest id 不符：${manifest.id}`);
for (const required of [manifest.backend, ...(manifest.contributes?.panels ?? []).map((p) => p.entry)]) {
  if (required && !existsSync(join(outDir, required))) {
    fail(`解压后缺少 ${required}`);
  }
}
// Keep the verified archive next to the output for diagnostics; the `.zip`
// itself is not shipped (extraResources only takes the directory).
rmSync(seedDir, { force: true });

// ── 4. Report ──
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
console.log(`✓ editor plugin seed staged at ${outDir} (${mb} MB, ${files} files, ${entry.id}@${entry.version})`);
