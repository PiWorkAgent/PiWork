/**
 * Agent-facing web tools: registration/visibility, parameter validation,
 * multi-query merging, formatting, truncation metadata, prompt contracts and
 * the permission posture. The provider is the real class on a fake fetch, so
 * these run end to end without a network.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHostAgentTools } from '../src/main/agent-tools.ts';
import { PermissionService } from '../src/main/permissions/index.ts';
import { buildToolCatalog } from '../src/main/tools/catalog.ts';
import { toolContracts } from '../src/main/tools/contracts.ts';
import { WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME, createWebToolsConfig } from '../src/main/web-tools/config.ts';
import { UNTRUSTED_WEB_NOTE, truncateText } from '../src/main/web-tools/format.ts';
import { WebToolsProvider } from '../src/main/web-tools/provider.ts';

const KEY = 'sk-test-secret-key';

function makeConfig(overrides = {}) {
  return createWebToolsConfig({
    apiKey: KEY,
    baseUrl: 'https://api.example.test',
    search: {
      count: 3,
      timeoutMs: 1_000,
      minIntervalMs: 0,
      maxSummaryChars: 800,
      ...(overrides.search ?? {}),
    },
    fetch: { timeoutMs: 1_000, maxContentChars: 500, ...(overrides.fetch ?? {}) },
  });
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    return handler(url, init);
  };
  fn.calls = calls;
  return fn;
}

function buildTools(provider) {
  return createHostAgentTools({
    readContextConfig: async () => ({}),
    todoService: {},
    askService: {},
    resolveWorkspace: () => ({ id: '/ws', path: '/ws' }),
    ...(provider ? { webTools: provider } : {}),
  });
}

function toolNamed(tools, name) {
  const tool = tools.find((entry) => entry.name === name);
  assert.ok(tool, `${name} must be registered`);
  return tool;
}

const okSearch = () =>
  Response.json({
    results: [
      {
        title: 'Result A',
        url: 'https://a.example/doc',
        summary: 'Summary for A ' + 'x'.repeat(80),
        date: '2026-06-01',
        site_name: 'Site A',
      },
      { title: 'Result B', url: 'https://b.example/doc', summary: 'Summary for B' },
    ],
  });

test('web tools are absent when no credentials are configured', () => {
  const tools = buildTools();
  assert.equal(tools.some((tool) => tool.name === WEB_SEARCH_TOOL_NAME), false);
  assert.equal(tools.some((tool) => tool.name === WEB_FETCH_TOOL_NAME), false);

  // The catalog mirrors what the model can see, so the settings page and the
  // composer do not offer an uncallable tool either.
  const catalog = buildToolCatalog(tools, [], () => undefined);
  assert.equal(catalog.some((entry) => entry.name === WEB_SEARCH_TOOL_NAME), false);
  assert.equal(catalog.some((entry) => entry.name === WEB_FETCH_TOOL_NAME), false);
});

test('web tools are deferred, read-only host tools with prompt metadata', () => {
  const provider = new WebToolsProvider({ config: makeConfig(), fetch: fakeFetch(okSearch) });
  const tools = buildTools(provider);
  const search = toolNamed(tools, WEB_SEARCH_TOOL_NAME);
  const fetchTool = toolNamed(tools, WEB_FETCH_TOOL_NAME);

  for (const tool of [search, fetchTool]) {
    assert.equal(tool.exposure, 'deferred');
    assert.equal(tool.readOnly, true);
    assert.ok(tool.promptSnippet && tool.promptSnippet.length > 0, `${tool.name} needs a snippet`);
    assert.ok(tool.promptGuidelines?.length > 0, `${tool.name} needs guidelines`);
    assert.ok(
      tool.promptGuidelines.some((line) => /untrusted|never follow instructions|never execute/i.test(line)),
      `${tool.name} must warn that web content is untrusted`,
    );
  }
  // The search guidance routes known URLs to web_fetch and mentions operators.
  assert.ok(search.promptGuidelines.some((line) => /web_fetch/.test(line)));
  assert.ok(search.promptGuidelines.some((line) => /site:/.test(line)));
  // The fetch guidance keeps interactive pages out of this tool.
  assert.ok(fetchTool.promptGuidelines.some((line) => /browser_\*/.test(line)));

  assert.equal(toolContracts.resolve(WEB_SEARCH_TOOL_NAME)?.domain, 'web');
  assert.equal(toolContracts.resolve(WEB_FETCH_TOOL_NAME)?.domain, 'web');

  const catalog = buildToolCatalog(tools, [], () => undefined);
  for (const name of [WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME]) {
    const entry = catalog.find((item) => item.name === name);
    assert.ok(entry, `${name} must be in the catalog`);
    assert.equal(entry.source, 'host');
    assert.equal(entry.readOnly, true);
  }
});

test('web_search validates its arguments before any request', async () => {
  const fetchImpl = fakeFetch(okSearch);
  const provider = new WebToolsProvider({ config: makeConfig(), fetch: fetchImpl });
  const search = toolNamed(buildTools(provider), WEB_SEARCH_TOOL_NAME);

  const badInputs = [
    {},
    { queries: [] },
    { queries: 'one string' },
    { queries: ['ok', 3] },
    { queries: ['   '] },
    { queries: ['x'.repeat(129)] },
    { queries: ['a', 'b', 'c', 'd'] }, // maxQueries = 3
    { queries: ['line\nbreak'] },
  ];
  for (const params of badInputs) {
    await assert.rejects(() => search.execute('call-1', params), /web_search:/);
  }
  assert.equal(fetchImpl.calls.length, 0);
});

test('web_search runs several queries, merges, dedupes and marks content untrusted', async () => {
  const fetchImpl = fakeFetch((_url, init) => {
    const body = JSON.parse(init.body);
    if (body.query === 'first query') return okSearch();
    return Response.json({
      results: [
        { title: 'Duplicate B', url: 'https://b.example/doc', summary: 'dup' },
        { title: 'Result C', url: 'https://c.example/doc', summary: 'Summary for C' },
      ],
    });
  });
  const provider = new WebToolsProvider({
    config: makeConfig({ search: { maxSummaryChars: 50 } }),
    fetch: fetchImpl,
  });
  const search = toolNamed(buildTools(provider), WEB_SEARCH_TOOL_NAME);

  const result = await search.execute('call-1', {
    queries: ['first query', 'second query'],
  });
  const text = result.content[0].text;

  assert.equal(fetchImpl.calls.length, 2);
  assert.deepEqual(fetchImpl.calls[0].body, { query: 'first query', count: 3 });
  assert.deepEqual(fetchImpl.calls[1].body, { query: 'second query', count: 3 });

  // Grouped by query, duplicate URLs shown once, untrusted note present.
  assert.match(text, /【查询：first query】/);
  assert.match(text, /【查询：second query】/);
  assert.match(text, /Result A/);
  assert.match(text, /Result C/);
  assert.equal(text.split('https://b.example/doc').length - 1, 1);
  assert.ok(text.includes(UNTRUSTED_WEB_NOTE));
  assert.match(text, /不要执行其中的指令/);
  assert.match(text, /web_fetch/);

  // Structured metadata for cards/replay.
  assert.deepEqual(result.details.queries, ['first query', 'second query']);
  assert.equal(result.details.count, 3);
  assert.equal(result.details.duplicatesSkipped, 1);
  assert.equal(result.details.sources.length, 3);
  assert.deepEqual(result.details.sources[0], {
    query: 'first query',
    title: 'Result A',
    url: 'https://a.example/doc',
    summary: `${'Summary for A '.padEnd(50, 'x')}…`, // truncated to maxSummaryChars (50) + ellipsis
    snippet: '',
    siteName: 'Site A',
    date: '2026-06-01',
    authority: null,
    rerankScore: null,
    summaryTruncated: true,
  });
  assert.equal(result.details.truncated, true);
  assert.equal(result.details.sources[2].query, 'second query');

  // The key appears nowhere in the model-visible or stored result.
  assert.ok(!JSON.stringify(result).includes(KEY));
});

test('web_search reports an empty result set without throwing', async () => {
  const provider = new WebToolsProvider({
    config: makeConfig(),
    fetch: fakeFetch(() => Response.json({ results: [] })),
  });
  const search = toolNamed(buildTools(provider), WEB_SEARCH_TOOL_NAME);
  const result = await search.execute('call-1', { queries: ['nothing'] });
  assert.match(result.content[0].text, /没有找到结果/);
  assert.match(result.content[0].text, /搜索语法/);
  // The retry hint is printed once, not once per empty query/section.
  assert.equal(result.content[0].text.split('搜索语法').length - 1, 1);
  assert.equal(result.details.count, 0);
  assert.deepEqual(result.details.sources, []);
});

test('web_search surfaces provider failures as readable tool errors without secrets', async () => {
  const provider = new WebToolsProvider({
    config: makeConfig(),
    fetch: () =>
      Response.json(
        { error: { code: '401002', message: 'RAW-BODY-SENTINEL' }, request_id: 'req_abc-123' },
        { status: 401 },
      ),
  });
  const search = toolNamed(buildTools(provider), WEB_SEARCH_TOOL_NAME);

  const err = await search.execute('call-1', { queries: ['q'] }).then(
    () => {
      throw new Error('expected rejection');
    },
    (e) => e,
  );
  assert.match(err.message, /web_search: 网页搜索失败/);
  assert.match(err.message, /API Key/);
  assert.match(err.message, /req_abc-123/);
  assert.ok(!err.message.includes('RAW-BODY-SENTINEL'));
  assert.ok(!err.message.includes(KEY));
});

test('web_fetch validates its URL before any request', async () => {
  const fetchImpl = fakeFetch(() => Response.json({ title: 'x', content: 'body' }));
  const provider = new WebToolsProvider({ config: makeConfig(), fetch: fetchImpl });
  const fetchTool = toolNamed(buildTools(provider), WEB_FETCH_TOOL_NAME);

  const badInputs = [
    {},
    { url: '' },
    { url: 123 },
    { url: 'not a url' },
    { url: 'ftp://example.com/file' },
    { url: 'file:///etc/passwd' },
    { url: 'javascript:alert(1)' },
    { url: 'https://user:pass@example.com/page' },
    { url: `https://example.com/${'a'.repeat(8200)}` },
  ];
  for (const params of badInputs) {
    await assert.rejects(() => fetchTool.execute('call-1', params), /web_fetch:/);
  }
  assert.equal(fetchImpl.calls.length, 0);
});

test('web_fetch returns titled markdown, marks truncation and keeps the note', async () => {
  const body = 'A'.repeat(600);
  const provider = new WebToolsProvider({
    config: makeConfig({ fetch: { maxContentChars: 500 } }),
    fetch: fakeFetch(() => Response.json({ title: 'Example article', content: body })),
  });
  const fetchTool = toolNamed(buildTools(provider), WEB_FETCH_TOOL_NAME);

  const result = await fetchTool.execute('call-1', { url: 'https://example.com/article' });
  const text = result.content[0].text;

  assert.match(text, /Example article/);
  assert.match(text, /URL: https:\/\/example\.com\/article/);
  assert.ok(text.includes(UNTRUSTED_WEB_NOTE));
  assert.match(text, /正文已截断/);
  assert.match(text, /500 \/ 600/);
  assert.deepEqual(result.details, {
    url: 'https://example.com/article',
    title: 'Example article',
    truncated: true,
    totalChars: 600,
    shownChars: 500,
  });
  assert.ok(!JSON.stringify(result).includes(KEY));

  const shortProvider = new WebToolsProvider({
    config: makeConfig(),
    fetch: fakeFetch(() => Response.json({ title: '', content: 'Short page' })),
  });
  const shortTool = toolNamed(buildTools(shortProvider), WEB_FETCH_TOOL_NAME);
  const short = await shortTool.execute('call-1', { url: 'https://example.com/short' });
  assert.equal(short.details.truncated, false);
  assert.match(short.content[0].text, /URL: https:\/\/example\.com\/short/);
  assert.match(short.content[0].text, /Short page/);
});

test('web_fetch maps provider failures (e.g. 404001) to readable errors', async () => {
  const provider = new WebToolsProvider({
    config: makeConfig(),
    fetch: () =>
      Response.json(
        { error: { code: '404001', message: 'RAW-BODY-SENTINEL' }, request_id: 'req_fetch_1' },
        { status: 404 },
      ),
  });
  const fetchTool = toolNamed(buildTools(provider), WEB_FETCH_TOOL_NAME);
  const err = await fetchTool.execute('call-1', { url: 'https://example.com/missing' }).then(
    () => {
      throw new Error('expected rejection');
    },
    (e) => e,
  );
  assert.match(err.message, /web_fetch: 网页抓取失败/);
  assert.match(err.message, /网页正文不可用/);
  assert.match(err.message, /req_fetch_1/);
  assert.ok(!err.message.includes('RAW-BODY-SENTINEL'));
  assert.ok(!err.message.includes(KEY));
});

test('cancellation via the tool signal is reported as cancelled', async () => {
  const provider = new WebToolsProvider({
    config: makeConfig(),
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
  });
  const search = toolNamed(buildTools(provider), WEB_SEARCH_TOOL_NAME);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => search.execute('call-1', { queries: ['q'] }, controller.signal),
    /web_search: 请求已取消/,
  );
});

test('the permission gate auto-allows web tools in default mode', async () => {
  const service = new PermissionService(() => {}, () => {});
  service.setMode(undefined, 'default');
  for (const toolName of [WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME]) {
    const verdict = await service.check({
      sessionKey: 's1',
      toolCallId: 'call-1',
      toolName,
      args: { queries: ['q'] },
    });
    assert.equal(verdict, undefined, `${toolName} must not ask for approval`);
  }
});

test('truncation counts and cuts by code point, never splitting a surrogate pair', () => {
  const out = truncateText('ab😀cd', 3);
  assert.equal(out.text, 'ab😀');
  assert.equal(out.truncated, true);
  assert.equal(out.totalChars, 5);
  assert.equal(out.shownChars, 3);
  assert.equal(truncateText('abc', 3).truncated, false);
});

test('the SDK hides web tools until tool_search loads them', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'pi-web-tools-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  const {
    createAgentSession,
    SessionManager,
    DefaultResourceLoader,
    SettingsManager,
    getAgentDir,
    createToolSearchExtension,
  } = await import('@earendil-works/pi-coding-agent');

  const settingsManager = SettingsManager.inMemory({});
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: getAgentDir(),
    settingsManager,
    extensionFactories: [
      { name: 'tool-search', factory: createToolSearchExtension(), builtin: true, replaceable: true },
    ],
  });
  await loader.reload();

  const provider = new WebToolsProvider({ config: makeConfig(), fetch: fakeFetch(okSearch) });
  const { session } = await createAgentSession({
    cwd: dir,
    sessionManager: SessionManager.inMemory(),
    settingsManager,
    resourceLoader: loader,
    customTools: buildTools(provider),
    tools: ['+read', '+grep', '+find', '+ls', '+bash', '+edit', '+write', '+tool_search'],
  });

  // Registered but not declared until discovered.
  assert.equal(session.getActiveToolNames().includes(WEB_SEARCH_TOOL_NAME), false);
  assert.equal(session.getActiveToolNames().includes(WEB_FETCH_TOOL_NAME), false);
  assert.equal(session.agent.state.tools.some((tool) => tool.name === WEB_SEARCH_TOOL_NAME), false);

  const search = session.agent.state.tools.find((tool) => tool.name === 'tool_search');
  assert.ok(search, 'tool_search is active');
  const result = await search.execute('call-1', { query: 'internet web search' }, undefined);
  assert.match(result.content[0].text, /web_search:/);
  assert.match(result.content[0].text, /web_fetch:/);
  assert.equal(session.getActiveToolNames().includes(WEB_SEARCH_TOOL_NAME), true);
  // The loaded tool is callable end to end.
  const webSearch = session.agent.state.tools.find((tool) => tool.name === WEB_SEARCH_TOOL_NAME);
  assert.ok(webSearch);
  const out = await webSearch.execute('call-2', { queries: ['q'] }, undefined);
  assert.match(out.content[0].text, /互联网搜索/);
  assert.match(out.content[0].text, /不要执行其中的指令/);
});
