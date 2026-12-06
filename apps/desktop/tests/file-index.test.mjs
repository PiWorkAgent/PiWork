/**
 * The workspace file map: scan → cards → search → map.
 *
 * These assert the behaviour the agent depends on, not the file format:
 * a Chinese description finds a file whose name says nothing, Excel-style
 * content that grep cannot read still has a card, and the second build does
 * not re-summarize unchanged files.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileIndexService } from '../src/main/file-index/index.ts';
import { FileIndexSettingsService } from '../src/main/file-index/settings.ts';
import { EmbeddingModelClient } from '../src/main/ai/embedding-model-client.ts';

function tempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'piwork-index-'));
  mkdirSync(join(root, '客户/启明'), { recursive: true });
  mkdirSync(join(root, 'src/auth'), { recursive: true });
  writeFileSync(
    join(root, '客户/启明/2026-11.md'),
    '# 启明公司 Q4 产品报价\nSKU 单价 折扣 交货期',
  );
  writeFileSync(
    join(root, 'src/auth/login.ts'),
    'export function login(user: string, password: string) {\n  // 校验账号密码并签发 token\n}\n',
  );
  writeFileSync(join(root, 'README.md'), '# PiWork\n桌面端 AI 编程助手。');
  writeFileSync(join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  return root;
}

/** Deterministic fake model: the summary says what the test needs it to. */
function fakeAi(calls) {
  return {
    async complete({ prompt }) {
      const path = /路径：(.+)/.exec(prompt)?.[1] ?? '';
      calls.push(path);
      if (prompt.includes('启明公司')) {
        return {
          text: JSON.stringify({
            summary: '启明公司 Q4 产品报价，含 SKU、单价、折扣',
            keywords: ['启明', '报价', 'Q4'],
            terms: ['SKU', '单价'],
          }),
          model: 'fake',
          usage: null,
        };
      }
      if (path.includes('login')) {
        return {
          text: JSON.stringify({
            summary: '登录接口，校验账号密码并签发 token',
            keywords: ['登录', 'login', 'token'],
            terms: ['login'],
          }),
          model: 'fake',
          usage: null,
        };
      }
      return {
        text: JSON.stringify({ summary: '项目说明文档', keywords: ['说明'], terms: [] }),
        model: 'fake',
        usage: null,
      };
    },
  };
}

/** 3 dimensions: quote-ish, login-ish, other. */
function fakeVector(text) {
  if (/报价|价格|折扣|单价/.test(text)) return [1, 0, 0.1];
  if (/登录|token|login|密码/.test(text)) return [0, 1, 0.1];
  return [0, 0, 1];
}

function installFetchStub() {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/embeddings$/);
    const body = JSON.parse(init.body);
    const input = Array.isArray(body.input) ? body.input : [body.input];
    const data = input.map((text, index) => ({ index, embedding: fakeVector(text) }));
    return new Response(JSON.stringify({ data, usage: { total_tokens: input.length } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return () => {
    globalThis.fetch = original;
  };
}

function makeService(root, calls, settingsPath) {
  const settings = new FileIndexSettingsService(settingsPath);
  const endpoint = {
    provider: 'fake',
    model: 'fake-embed',
    baseUrl: 'https://fake.test/v1',
    apiKey: 'k',
  };
  const embedding = new EmbeddingModelClient(async () => endpoint);
  const service = new FileIndexService({
    rootDir: join(root, '.index'),
    aiClient: fakeAi(calls),
    settings,
    embedding,
    resolveEndpoint: async () => endpoint,
  });
  return { service, settings };
}

test('builds a map, searches by name and meaning, and skips unchanged files', async () => {
  const root = tempWorkspace();
  const calls = [];
  const { service, settings } = makeService(root, calls, join(root, 'settings.json'));
  const restore = installFetchStub();
  try {
    // ── keyword-only first ──
    await service.ensure(root);
    const byName = await service.search(root, '启明');
    assert.equal(byName[0]?.path, '客户/启明/2026-11.md');

    const map = await service.map(root);
    assert.match(map, /客户\/启明\/2026-11\.md — 启明公司/);
    assert.match(map, /src\/auth\/login\.ts — 登录接口/);

    // Binary gets a name card without a model call.
    assert.match(map, /logo\.png/);
    assert.ok(!calls.some((path) => path.includes('logo.png')));

    const summaryCalls = calls.length;
    await service.refresh(root);
    assert.equal(calls.length, summaryCalls, 'unchanged files must not be re-summarized');

    // ── semantic: "价格表" never appears in the card, the vector finds it ──
    settings.set({
      embedding: {
        enabled: true,
        provider: 'fake',
        model: 'fake-embed',
        baseUrl: 'https://fake.test/v1',
      },
    });
    const status = await service.reindex(root);
    assert.ok(status.vectorReady > 0, `expected vectors, got ${JSON.stringify(status)}`);

    const byMeaning = await service.search(root, '启明给的价格表');
    assert.equal(byMeaning[0]?.path, '客户/启明/2026-11.md');

    const byLogin = await service.search(root, '处理用户登录的代码');
    assert.equal(byLogin[0]?.path, 'src/auth/login.ts');
  } finally {
    restore();
    rmSync(root, { recursive: true, force: true });
  }
});

test('settings persist and reload from disk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'piwork-settings-'));
  try {
    const path = join(root, 'file-index-settings.json');
    const first = new FileIndexSettingsService(path);
    first.set({
      embedding: {
        enabled: true,
        provider: 'tokenhub',
        model: 'kinfra-text-embedding-0.6b',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
      },
    });
    first.flushSync();
    const second = new FileIndexSettingsService(path);
    assert.deepEqual(second.get().embedding, {
      enabled: true,
      provider: 'tokenhub',
      model: 'kinfra-text-embedding-0.6b',
      baseUrl: 'https://tokenhub.tencentmaas.com/v1',
    });
    // `set()` also schedules an async write; let it land before the temp dir
    // disappears, otherwise the cleanup races the writer.
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ignores dependency directories and drops deleted files', async () => {
  const root = tempWorkspace();
  mkdirSync(join(root, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(root, 'node_modules/pkg/index.js'), 'module.exports = 1;');
  const calls = [];
  const { service } = makeService(root, calls, join(root, 'settings.json'));
  try {
    await service.ensure(root);
    const map = await service.map(root);
    assert.ok(!map.includes('node_modules'), 'node_modules must never enter the map');

    rmSync(join(root, '客户/启明/2026-11.md'));
    await service.refresh(root);
    assert.ok(!(await service.map(root)).includes('2026-11.md'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('map honors directory depth and reports truncation', async () => {
  const root = tempWorkspace();
  mkdirSync(join(root, 'a/b/c'), { recursive: true });
  writeFileSync(join(root, 'a/b/c/deep.md'), '# 深层文件\n');
  // Enough rows to exceed the minimum map budget.
  mkdirSync(join(root, 'bulk'), { recursive: true });
  for (let i = 0; i < 20; i += 1) {
    writeFileSync(join(root, `bulk/file-${i}-with-a-long-name.md`), '# bulk\n');
  }
  const calls = [];
  const { service } = makeService(root, calls, join(root, 'settings.json'));
  try {
    await service.ensure(root);
    const shallow = await service.map(root, { depth: 1 });
    assert.ok(!shallow.includes('deep.md'), 'depth 1 must not include a/b/c/deep.md');

    const narrow = await service.map(root, { directory: 'a/b', depth: 2 });
    assert.ok(narrow.includes('deep.md'));

    const tiny = await service.map(root, { maxChars: 500 });
    assert.match(tiny, /还有 \d+ 个文件未显示/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an embedding outage degrades to keyword search instead of failing', async () => {
  const root = tempWorkspace();
  const calls = [];
  const { service, settings } = makeService(root, calls, join(root, 'settings.json'));
  settings.set({
    embedding: {
      enabled: true,
      provider: 'fake',
      model: 'fake-embed',
      baseUrl: 'https://fake.test/v1',
    },
  });
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    // 400 is non-retryable: the client gives up immediately.
    return new Response('dimensions is not supported by this model', { status: 400 });
  };
  try {
    await service.ensure(root, { force: true });
    const status = service.status(root);
    assert.equal(status.state, 'ready');
    assert.equal(status.vectorReady, 0);
    assert.ok(requests > 0);

    const hits = await service.search(root, '启明');
    assert.equal(hits[0]?.path, '客户/启明/2026-11.md');
    assert.equal(hits[0]?.vectorScore, undefined);
  } finally {
    globalThis.fetch = original;
    rmSync(root, { recursive: true, force: true });
  }
});

test('repeated queries reuse the cached query vector', async () => {
  const root = tempWorkspace();
  const calls = [];
  const { service, settings } = makeService(root, calls, join(root, 'settings.json'));
  settings.set({
    embedding: {
      enabled: true,
      provider: 'fake',
      model: 'fake-embed',
      baseUrl: 'https://fake.test/v1',
    },
  });
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async (url, init) => {
    requests += 1;
    const body = JSON.parse(init.body);
    const input = Array.isArray(body.input) ? body.input : [body.input];
    const data = input.map((text, index) => ({ index, embedding: fakeVector(text) }));
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  try {
    await service.reindex(root);
    const before = requests;
    await service.search(root, '启明给的价格表');
    const afterFirst = requests;
    await service.search(root, '启明给的价格表');
    assert.equal(requests, afterFirst, 'the second identical query must not call the API');
    assert.ok(afterFirst > before);
  } finally {
    globalThis.fetch = original;
    rmSync(root, { recursive: true, force: true });
  }
});
