/**
 * Launch-time update behaviour: 更新方式 (自动 / 手动), the background
 * download, and the request to show 设置 → 关于.
 *
 * The manager is Electron-free by design, so all of this runs against a fake
 * service: what is under test is the decision (when to check, when to open
 * 关于, when to download, when not to restart a download), not the GitHub call
 * itself.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadSourceProjectLinks } from '../../../packages/ui/src/lib/download-source.ts';
import { UpdateManager } from '../src/main/updater/manager.ts';
import { UpdatePrefsService } from '../src/main/updater/prefs.ts';

const ASSET = {
  name: 'PiWork-0.4.9-arm64.dmg',
  url: 'https://example.test/installer.dmg',
  size: 1024,
  sha256: null,
};

const UPDATE = {
  currentVersion: '0.4.8',
  latestVersion: '0.4.9',
  hasUpdate: true,
  asset: ASSET,
  releaseUrl: 'https://example.test/release',
  releaseName: 'v0.4.9',
  publishedAt: '2026-02-01T00:00:00Z',
  notes: null,
  error: null,
};

const NO_UPDATE = {
  ...UPDATE,
  latestVersion: '0.4.8',
  hasUpdate: false,
  asset: null,
};

/** A release the platform has no package for. */
const UPDATE_WITHOUT_ASSET = { ...UPDATE, asset: null };

/** The slice of UpdateService the manager uses, with observable calls. */
function fakeService({ result = UPDATE, initial } = {}) {
  const calls = { check: 0, downloads: [], cancels: 0 };
  let state = initial ?? {
    phase: 'idle',
    received: 0,
    total: 0,
    fileName: null,
    filePath: null,
    error: null,
  };

  return {
    calls,
    async check() {
      calls.check += 1;
      // A real check takes time; giving the event loop a turn lets two
      // concurrent callers observe the shared in-flight promise.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return result;
    },
    async download(asset, onState) {
      calls.downloads.push(asset.name);
      state = {
        phase: 'downloading',
        received: 0,
        total: asset.size,
        fileName: asset.name,
        filePath: null,
        error: null,
      };
      onState({ ...state });
      state = {
        phase: 'downloaded',
        received: asset.size,
        total: asset.size,
        fileName: asset.name,
        filePath: `/tmp/${asset.name}`,
        error: null,
      };
      onState({ ...state });
      return { ok: true, filePath: state.filePath, error: null };
    },
    cancel() {
      calls.cancels += 1;
    },
    snapshot() {
      return { ...state };
    },
    async openInstaller() {
      return { ok: true, error: null, willQuit: true };
    },
    reveal() {
      return { ok: true, error: null };
    },
  };
}

function fakePrefs(mode = 'auto') {
  let current = { mode };
  return {
    get: () => ({ ...current }),
    set: (raw) => {
      if (raw && typeof raw.mode === 'string') current = { mode: raw.mode };
      return { ...current };
    },
  };
}

function managerFor({ mode = 'auto', service, sourceKey, allowAutoDownload = true } = {}) {
  const events = [];
  const shown = [];
  const svc = service ?? fakeService();
  const manager = new UpdateManager({
    service: svc,
    prefs: fakePrefs(mode),
    notify: (channel, payload) => events.push({ channel, payload }),
    openAbout: () => shown.push(Date.now()),
    sourceKey,
    startupDelayMs: 10,
    allowAutoDownload,
  });
  return { manager, events, shown, service: svc };
}

test('关于 matches the project links and labels to the download source', () => {
  const github = downloadSourceProjectLinks('github');
  assert.deepEqual(github, {
    repoUrl: 'https://github.com/PiWorkAgent/PiWork',
    releasesUrl: 'https://github.com/PiWorkAgent/PiWork/releases',
    repoLabel: 'GitHub 仓库',
    releasesLabel: 'GitHub 发布说明',
  });
  assert.deepEqual(downloadSourceProjectLinks('gitcode'), {
    repoUrl: 'https://gitcode.com/PiWorkAgent/PiWork',
    releasesUrl: 'https://gitcode.com/PiWorkAgent/PiWork/releases',
    repoLabel: 'GitCode 仓库',
    releasesLabel: 'GitCode 发布说明',
  });
  assert.deepEqual(downloadSourceProjectLinks('mirror'), github);
});

// ── 更新方式 persistence ──

test('update prefs default to automatic and persist a chosen mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'piwork-update-prefs-'));
  const file = join(dir, 'update-settings.json');

  const prefs = new UpdatePrefsService(file);
  assert.deepEqual(prefs.get(), { mode: 'auto' });

  assert.deepEqual(prefs.set({ mode: 'manual' }), { mode: 'manual' });
  const stored = JSON.parse(readFileSync(file, 'utf-8'));
  assert.equal(stored.mode, 'manual');

  // Reloading sees the saved choice.
  assert.deepEqual(new UpdatePrefsService(file).get(), { mode: 'manual' });

  rmSync(dir, { recursive: true, force: true });
});

test('update prefs ignore an unknown mode instead of falling back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'piwork-update-prefs-'));
  const file = join(dir, 'update-settings.json');

  const prefs = new UpdatePrefsService(file);
  prefs.set({ mode: 'manual' });
  assert.deepEqual(prefs.set({ mode: 'sometimes' }), { mode: 'manual' });
  assert.deepEqual(prefs.set({ mode: 42 }), { mode: 'manual' });

  // The removed "notify" mode maps to the default instead of leaking through.
  writeFileSync(file, JSON.stringify({ version: 1, mode: 'notify' }));
  assert.deepEqual(new UpdatePrefsService(file).get(), { mode: 'auto' });

  // A corrupt file falls back to the default rather than throwing.
  writeFileSync(file, '{oops');
  assert.deepEqual(new UpdatePrefsService(file).get(), { mode: 'auto' });

  rmSync(dir, { recursive: true, force: true });
});

// ── launch check behaviour ──

test('automatic mode checks at launch, opens 关于 and downloads', async () => {
  const { manager, events, shown, service } = managerFor({ mode: 'auto' });

  await manager.startupCheck();

  assert.equal(service.calls.check, 1);
  assert.equal(shown.length, 1);
  assert.deepEqual(service.calls.downloads, [ASSET.name]);
  assert.ok(
    events.some((e) => e.channel === 'pi:update:progress' && e.payload.phase === 'downloaded'),
  );
});

test('manual mode skips the launch check entirely', async () => {
  const { manager, shown, service } = managerFor({ mode: 'manual' });

  assert.equal(await manager.startupCheck(), null);
  assert.equal(service.calls.check, 0);
  assert.deepEqual(shown, []);
});

test('a manual check in manual mode neither downloads nor asks to open 关于', async () => {
  const { manager, shown, service } = managerFor({ mode: 'manual' });

  const result = await manager.check();
  assert.equal(result.hasUpdate, true);
  assert.equal(service.calls.check, 1);
  // 关于 is where the button lives, so the page is already up.
  assert.deepEqual(shown, []);
  assert.deepEqual(service.calls.downloads, []);
});

test('an up-to-date check opens nothing and downloads nothing', async () => {
  const service = fakeService({ result: NO_UPDATE });
  const { manager, events, shown } = managerFor({ service, mode: 'auto' });

  await manager.startupCheck();

  assert.deepEqual(shown, []);
  assert.deepEqual(events, []);
  assert.deepEqual(service.calls.downloads, []);
});

test('a release with no package still opens 关于 (it explains the gap)', async () => {
  const service = fakeService({ result: UPDATE_WITHOUT_ASSET });
  const { manager, shown } = managerFor({ service, mode: 'auto' });

  await manager.startupCheck();

  assert.equal(shown.length, 1);
  assert.deepEqual(service.calls.downloads, []);
});

test('switching to automatic mode downloads the release already found', async () => {
  const { manager, service } = managerFor({ mode: 'manual' });

  // The user checked manually first; the release is known.
  await manager.check();
  assert.deepEqual(service.calls.downloads, []);

  manager.setPrefs({ mode: 'auto' });
  // The download is fire-and-forget; let it run.
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(service.calls.downloads, [ASSET.name]);
  assert.equal(manager.getPrefs().mode, 'auto');
});

test('a check after switching download sources does not share the old request', async () => {
  const previous = Promise.withResolvers();
  const current = Promise.withResolvers();
  let source = 'github';
  const service = fakeService();
  service.check = () => source === 'github' ? previous.promise : current.promise;
  const { manager, shown } = managerFor({ service, sourceKey: () => source });

  const oldCheck = manager.startupCheck();
  source = 'gitcode';
  const newCheck = manager.check();
  assert.notEqual(newCheck, oldCheck);
  assert.equal(manager.check(), newCheck);

  current.resolve(NO_UPDATE);
  assert.equal(await newCheck, NO_UPDATE);
  previous.resolve(UPDATE);
  assert.equal(await oldCheck, UPDATE);
  assert.deepEqual(shown, []);
  assert.deepEqual(service.calls.downloads, []);
});

test('switching to automatic mode ignores a result from the previously selected source', async () => {
  let source = 'github';
  const { manager, service } = managerFor({ mode: 'manual', sourceKey: () => source });
  await manager.check();
  source = 'gitcode';
  manager.setPrefs({ mode: 'auto' });
  assert.deepEqual(service.calls.downloads, []);

  await manager.check();
  assert.deepEqual(service.calls.downloads, [ASSET.name]);
});

// ── download slot guards ──

test('a second check does not restart a download already in flight', async () => {
  const { manager, service } = managerFor({ mode: 'auto' });

  await manager.check();
  await manager.check();

  assert.equal(service.calls.check, 2);
  assert.deepEqual(service.calls.downloads, [ASSET.name]);
});

test('a completed download for the same release is not downloaded again', async () => {
  const initial = {
    phase: 'downloaded',
    received: ASSET.size,
    total: ASSET.size,
    fileName: ASSET.name,
    filePath: `/tmp/${ASSET.name}`,
    error: null,
  };
  const service = fakeService({ initial });
  const { manager } = managerFor({ service, mode: 'auto' });

  await manager.check();

  assert.deepEqual(service.calls.downloads, []);
  assert.equal(manager.downloadState().phase, 'downloaded');
});

test('dev runs (allowAutoDownload=false) check but never download', async () => {
  const { manager, service, shown } = managerFor({ mode: 'auto', allowAutoDownload: false });

  await manager.startupCheck();

  assert.equal(service.calls.check, 1);
  assert.deepEqual(service.calls.downloads, []);
  // 关于 still comes up, showing the release.
  assert.equal(shown.length, 1);
});

test('concurrent checks share one request', async () => {
  const { manager, service } = managerFor({ mode: 'manual' });

  await Promise.all([manager.check(), manager.check(), manager.check()]);

  assert.equal(service.calls.check, 1);
});

test('the launch check runs after the startup delay', async () => {
  const { manager, service } = managerFor({ mode: 'auto' });

  manager.scheduleStartupCheck();
  assert.equal(service.calls.check, 0);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(service.calls.check, 1);
});

test('a launch request to show 关于 survives until a renderer consumes it', async () => {
  const { manager } = managerFor({ mode: 'auto' });

  await manager.startupCheck();
  // Once for the late-mounting renderer; a second call must not reopen it.
  assert.equal(manager.consumeOpenRequest(), true);
  assert.equal(manager.consumeOpenRequest(), false);
});

test('a manual check does not queue a request to open 关于', async () => {
  const { manager } = managerFor({ mode: 'manual' });

  await manager.check();
  assert.equal(manager.consumeOpenRequest(), false);
});

test('an up-to-date launch check queues no open request', async () => {
  const service = fakeService({ result: NO_UPDATE });
  const { manager } = managerFor({ service, mode: 'auto' });

  await manager.startupCheck();
  assert.equal(manager.consumeOpenRequest(), false);
});
