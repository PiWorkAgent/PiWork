#!/usr/bin/env node
/**
 * `pnpm test:e2e` — build the desktop app, then run the E2E smoke suite.
 *
 * The tests launch the actual Electron app from apps/desktop/out, so the
 * build must reflect the current sources. Set PI_E2E_SKIP_BUILD=1 while
 * iterating if the build has not changed.
 *
 * Extra arguments after `--` are forwarded to `node --test`
 * (e.g. `pnpm test:e2e -- --test-name-pattern="restart"`).
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const PNPM = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

function run(cmd, args, { shell = false } = {}) {
  const res = spawnSync(cmd, args, { cwd: REPO, stdio: 'inherit', env: process.env, shell });
  if (res.error) {
    console.error(`[e2e] failed to spawn ${cmd}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) process.exit(res.status ?? 1);
}

if (process.env.PI_E2E_SKIP_BUILD !== '1') {
  console.log('[e2e] building @pi/desktop…');
  run(PNPM, ['--filter', '@pi/desktop', 'build'], { shell: process.platform === 'win32' });
}

const files = readdirSync(HERE)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => join(HERE, name));
if (files.length === 0) {
  console.error('[e2e] no *.test.mjs files found in e2e/');
  process.exit(1);
}

const forwarded = process.argv.slice(2);
if (forwarded[0] === '--') forwarded.shift();
const res = spawnSync(process.execPath, ['--test', ...forwarded, ...files], {
  cwd: REPO,
  stdio: 'inherit',
  env: process.env,
});
process.exit(res.status ?? 1);
