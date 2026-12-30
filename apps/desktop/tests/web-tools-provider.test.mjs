/**
 * Web tools backend: config resolution, the TokenHub request/response
 * contract, error mapping, timeout/cancellation, rate limiting and secret
 * handling. Everything here runs on a fake fetch, so no network is touched.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_WEB_BASE_URL,
  createWebToolsConfig,
  resolveWebToolsConfig,
  resolveWebToolsDeploymentConfig,
  webBaseUrlFromProviderBaseUrl,
} from '../src/main/web-tools/config.ts';
import { resolveTokenHubProviderCredential } from '../src/main/web-tools/credentials.ts';
import { WebToolsError, WebToolsProvider } from '../src/main/web-tools/provider.ts';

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
    fetch: { timeoutMs: 1_000, ...(overrides.fetch ?? {}) },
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

function rejectWith(promise) {
  return promise.then(
    () => {
      throw new Error('expected promise to reject');
    },
    (err) => err,
  );
}

test('resolveWebToolsConfig needs a usable key and honours the base URL override', () => {
  assert.equal(resolveWebToolsConfig({}), null);
  assert.equal(resolveWebToolsConfig({ TOKENHUB_API_KEY: '   ' }), null);
  // A header value cannot carry a newline.
  assert.equal(resolveWebToolsConfig({ TOKENHUB_API_KEY: 'key\nX-Evil: 1' }), null);

  const config = resolveWebToolsConfig({
    TOKENHUB_API_KEY: '  my-key  ',
    TOKENHUB_WEB_BASE_URL: 'https://gateway.example.com/proxy/',
  });
  assert.equal(config.apiKey, 'my-key');
  assert.equal(config.baseUrl, 'https://gateway.example.com/proxy');
  assert.equal(config.search.count, 5);
  assert.equal(config.search.maxQueries, 3);

  // An unusable override falls back to the documented default instead of
  // breaking the app, and no credential leaks into the result.
  const fallback = resolveWebToolsConfig({
    TOKENHUB_API_KEY: 'my-key',
    TOKENHUB_WEB_BASE_URL: 'ftp://user:pass@example.com',
  });
  assert.equal(fallback.baseUrl, DEFAULT_WEB_BASE_URL);
  assert.ok(!JSON.stringify(fallback).includes('user:pass'));
});

test('search posts the documented request and parses every result field', async () => {
  const fetchImpl = fakeFetch(() =>
    Response.json({
      results: [
        {
          rerank_score: 2.4,
          title: 'DeepSeek V4 发布',
          url: 'https://example.com/v4',
          snippet: '短摘要',
          summary: '长摘要：给模型读的内容。',
          content: '',
          site_name: 'Example News',
          site_icon: 'https://example.com/favicon.ico',
          date: '2026-06-01T00:00:00+00:00',
          authority: 3,
        },
        // Optional fields may be missing entirely.
        { title: 'Plain', url: 'https://example.com/plain' },
      ],
    }),
  );
  const provider = new WebToolsProvider({
    config: makeConfig({ search: { count: 3 } }),
    fetch: fetchImpl,
  });

  const out = await provider.search('DeepSeek V4');

  assert.equal(fetchImpl.calls.length, 1);
  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'https://api.example.test/v1/tools/search');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.redirect, 'manual');
  assert.equal(call.init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(call.init.headers['Content-Type'], 'application/json');
  assert.ok(call.init.signal instanceof AbortSignal);
  assert.deepEqual(call.body, { query: 'DeepSeek V4', count: 3 });

  assert.equal(out.query, 'DeepSeek V4');
  assert.equal(out.results.length, 2);
  assert.deepEqual(out.results[0], {
    title: 'DeepSeek V4 发布',
    url: 'https://example.com/v4',
    summary: '长摘要：给模型读的内容。',
    snippet: '短摘要',
    siteName: 'Example News',
    date: '2026-06-01T00:00:00+00:00',
    authority: 3,
    rerankScore: 2.4,
  });
  assert.deepEqual(out.results[1], {
    title: 'Plain',
    url: 'https://example.com/plain',
    summary: '',
    snippet: '',
    siteName: null,
    date: null,
    authority: null,
    rerankScore: null,
  });
  // The parsed output never carries the key.
  assert.ok(!JSON.stringify(out).includes(KEY));
});

test('search treats an empty results array as a normal empty answer', async () => {
  const provider = new WebToolsProvider({
    config: makeConfig(),
    fetch: fakeFetch(() => Response.json({ results: [] })),
  });
  const out = await provider.search('nothing matches');
  assert.deepEqual(out.results, []);
});

test('fetchPage posts the url and returns title plus markdown content', async () => {
  const fetchImpl = fakeFetch(() =>
    Response.json({ title: 'Example article', content: '# Example\n\nBody.' }),
  );
  const provider = new WebToolsProvider({ config: makeConfig(), fetch: fetchImpl });

  const page = await provider.fetchPage('https://example.com/article');

  assert.equal(fetchImpl.calls[0].url, 'https://api.example.test/v1/tools/fetch');
  assert.deepEqual(fetchImpl.calls[0].body, { url: 'https://example.com/article' });
  assert.equal(fetchImpl.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.deepEqual(page, {
    url: 'https://example.com/article',
    title: 'Example article',
    content: '# Example\n\nBody.',
  });
});

test('redirects are rejected without following them', async () => {
  const fetchImpl = fakeFetch(
    () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } }),
  );
  const provider = new WebToolsProvider({ config: makeConfig(), fetch: fetchImpl });

  const err = await rejectWith(provider.search('q'));
  assert.ok(err instanceof WebToolsError);
  assert.equal(err.kind, 'http');
  assert.equal(err.httpStatus, 302);
  assert.equal(err.retryable, false);
  assert.match(err.message, /重定向/);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].init.redirect, 'manual');
});

test('documented error codes become readable messages without echoing the response', async () => {
  const cases = [
    [401, '401002', /API Key/, false],
    [403, '403001', /访问权限/, false],
    [403, '403006', /插件/, false],
    [404, '404001', /网页正文不可用/, false],
    [429, '429002', /稍后再试/, true],
    [503, '503001', /稍后再试/, true],
  ];
  for (const [status, code, pattern, retryable] of cases) {
    const fetchImpl = fakeFetch(() =>
      Response.json(
        { error: { code, message: 'RAW-BODY-SENTINEL' }, request_id: 'req_abc-123' },
        { status },
      ),
    );
    const provider = new WebToolsProvider({ config: makeConfig(), fetch: fetchImpl });
    const err = await rejectWith(provider.search('q'));

    assert.ok(err instanceof WebToolsError, `${code} must be a WebToolsError`);
    assert.equal(err.kind, 'http');
    assert.equal(err.code, code);
    assert.equal(err.httpStatus, status);
    assert.equal(err.requestId, 'req_abc-123');
    assert.equal(err.retryable, retryable);
    assert.match(err.message, pattern);
    assert.match(err.message, /req_abc-123/);
    assert.ok(!err.message.includes('RAW-BODY-SENTINEL'), 'raw response must not be echoed');
    assert.ok(!err.message.includes(KEY), 'api key must not leak');
  }
});

test('an unknown error code and a non-JSON error body still map to a clear failure', async () => {
  const unknown = new WebToolsProvider({
    config: makeConfig(),
    fetch: fakeFetch(() =>
      Response.json({ error: { code: '499999' }, request_id: 'req-1' }, { status: 418 }),
    ),
  });
  const err = await rejectWith(unknown.search('q'));
  assert.match(err.message, /HTTP 418/);
  assert.match(err.message, /499999/);
  assert.match(err.message, /req-1/);
  assert.equal(err.retryable, false);

  const nonJson = new WebToolsProvider({
    config: makeConfig(),
    fetch: fakeFetch(() => new Response('RAW-PLAIN-BODY', { status: 502 })),
  });
  const err2 = await rejectWith(nonJson.fetchPage('https://example.com/'));
  assert.match(err2.message, /网页抓取失败/);
  assert.match(err2.message, /HTTP 502/);
  assert.ok(!err2.message.includes('RAW-PLAIN-BODY'));
  assert.equal(err2.retryable, true);
});

test('malformed responses fail as provider errors without echoing the payload', async () => {
  const badSearchBodies = [
    'not json at all RAW-SENTINEL',
    JSON.stringify({ results: 'nope RAW-SENTINEL' }),
    JSON.stringify({ results: [{ title: 'no url RAW-SENTINEL' }] }),
    JSON.stringify({ results: [{ title: 'x', url: 'https://x.test', summary: { bad: 'RAW-SENTINEL' } }] }),
  ];
  for (const body of badSearchBodies) {
    const provider = new WebToolsProvider({
      config: makeConfig(),
      fetch: fakeFetch(() => new Response(body, { status: 200 })),
    });
    const err = await rejectWith(provider.search('q'));
    assert.ok(err instanceof WebToolsError);
    assert.equal(err.kind, 'response');
    assert.equal(err.retryable, false);
    assert.ok(!err.message.includes('RAW-SENTINEL'), `must not echo: ${err.message}`);
  }

  const badFetchBodies = [
    JSON.stringify({ title: 'x RAW-SENTINEL' }),
    JSON.stringify({ content: 123, title: 'RAW-SENTINEL' }),
  ];
  for (const body of badFetchBodies) {
    const provider = new WebToolsProvider({
      config: makeConfig(),
      fetch: fakeFetch(() => new Response(body, { status: 200 })),
    });
    const err = await rejectWith(provider.fetchPage('https://example.com/'));
    assert.ok(err instanceof WebToolsError);
    assert.equal(err.kind, 'response');
    assert.ok(!err.message.includes('RAW-SENTINEL'));
  }

  const emptyPage = new WebToolsProvider({
    config: makeConfig(),
    fetch: fakeFetch(() => Response.json({ title: 'Empty', content: '   ' })),
  });
  const err = await rejectWith(emptyPage.fetchPage('https://example.com/'));
  assert.equal(err.kind, 'response');
  assert.match(err.message, /没有可提取的正文/);
});

test('a request that outlives the timeout fails as retryable and aborts fetch', async () => {
  let aborted = false;
  const provider = new WebToolsProvider({
    config: makeConfig({ search: { timeoutMs: 100 } }),
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        });
      }),
  });

  const err = await rejectWith(provider.search('slow'));
  assert.ok(err instanceof WebToolsError);
  assert.equal(err.kind, 'timeout');
  assert.equal(err.retryable, true);
  assert.match(err.message, /超时/);
  assert.equal(aborted, true);
});

test('caller cancellation aborts the request and is reported as cancelled', async () => {
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const fetchImpl = (_url, init) =>
    new Promise((_resolve, reject) => {
      started();
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  const provider = new WebToolsProvider({ config: makeConfig(), fetch: fetchImpl });

  const controller = new AbortController();
  const pending = provider.search('q', controller.signal);
  await startedPromise;
  controller.abort();

  const err = await rejectWith(pending);
  assert.ok(err instanceof WebToolsError);
  assert.equal(err.kind, 'aborted');
  assert.equal(err.retryable, false);
  assert.match(err.message, /取消/);

  // An already-aborted signal never reaches the network.
  let called = false;
  const provider2 = new WebToolsProvider({
    config: makeConfig(),
    fetch: async () => {
      called = true;
      return Response.json({ results: [] });
    },
  });
  const pre = new AbortController();
  pre.abort();
  const err2 = await rejectWith(provider2.search('q', pre.signal));
  assert.equal(err2.kind, 'aborted');
  assert.equal(called, false);
});

test('consecutive searches are spaced by the deployment rate limit', async () => {
  let now = 1_000;
  const waits = [];
  const provider = new WebToolsProvider({
    config: makeConfig({ search: { minIntervalMs: 200 } }),
    fetch: fakeFetch(() => Response.json({ results: [] })),
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  });

  await provider.search('a');
  await provider.search('b');
  await provider.search('c');
  assert.deepEqual(waits, [200, 200]);
});

test('network errors scrub the api key from their message', async () => {
  const provider = new WebToolsProvider({
    config: makeConfig(),
    fetch: async () => {
      throw new Error(`connection reset while sending Bearer ${KEY}`);
    },
  });
  const err = await rejectWith(provider.search('q'));
  assert.ok(err instanceof WebToolsError);
  assert.equal(err.kind, 'network');
  assert.equal(err.retryable, true);
  assert.ok(!err.message.includes(KEY));
  assert.match(err.message, /\[REDACTED\]/);
});

test('a custom endpoint path and base URL replace the provider by configuration', async () => {
  const fetchImpl = fakeFetch((url) =>
    url.includes('fetch') || url.includes('/page')
      ? Response.json({ title: 'T', content: 'Body' })
      : Response.json({ results: [] }),
  );
  const config = createWebToolsConfig({
    apiKey: KEY,
    baseUrl: 'https://my-gateway.example.com/tools/',
    search: { endpoint: '/search-v2', minIntervalMs: 0 },
    fetch: { endpoint: 'https://fetch.other.example.com/page' },
  });
  const provider = new WebToolsProvider({ config, fetch: fetchImpl });
  await provider.search('q');
  await provider.fetchPage('https://example.com/');
  assert.equal(fetchImpl.calls[0].url, 'https://my-gateway.example.com/tools/search-v2');
  assert.equal(fetchImpl.calls[1].url, 'https://fetch.other.example.com/page');
});

test('real fetch path: posts JSON, rejects redirects and honours the timeout (loopback server)', async (t) => {
  const { createServer } = await import('node:http');
  const received = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      received.push({
        url: req.url,
        auth: req.headers.authorization,
        contentType: req.headers['content-type'],
        body: raw ? JSON.parse(raw) : null,
      });
      if (req.url === '/v1/tools/search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [{ title: 'Local', url: 'https://local.test/page', summary: 'ok' }],
          }),
        );
      } else if (req.url === '/v1/tools/fetch') {
        res.writeHead(302, { Location: 'https://example.com/' });
        res.end();
      } else if (req.url === '/hang') {
        // Never answer: the client must time out on its own.
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const provider = new WebToolsProvider({
    config: createWebToolsConfig({
      apiKey: KEY,
      baseUrl: base,
      search: { timeoutMs: 400, minIntervalMs: 0 },
      fetch: { timeoutMs: 100 },
    }),
  });

  const out = await provider.search('local');
  assert.equal(out.results[0].title, 'Local');
  assert.equal(received[0].url, '/v1/tools/search');
  assert.equal(received[0].auth, `Bearer ${KEY}`);
  assert.equal(received[0].contentType, 'application/json');
  assert.deepEqual(received[0].body, { query: 'local', count: 5 });

  const redirect = await rejectWith(provider.fetchPage('https://example.com/'));
  assert.ok(redirect instanceof WebToolsError);
  assert.equal(redirect.kind, 'http');
  assert.equal(redirect.httpStatus, 302);
  assert.match(redirect.message, /重定向/);
  // A redirect must not have caused a second request.
  assert.equal(received.filter((entry) => entry.url === '/v1/tools/fetch').length, 1);

  const hanging = new WebToolsProvider({
    config: createWebToolsConfig({
      apiKey: KEY,
      baseUrl: base,
      fetch: { endpoint: '/hang', timeoutMs: 100 },
    }),
  });
  const timedOut = await rejectWith(hanging.fetchPage('https://example.com/'));
  assert.ok(timedOut instanceof WebToolsError);
  assert.equal(timedOut.kind, 'timeout');
  assert.equal(timedOut.retryable, true);
});


test('a provider base URL with /v1 maps to the API root for the web tools', () => {
  assert.equal(
    webBaseUrlFromProviderBaseUrl('https://tokenhub.tencentmaas.com/v1'),
    'https://tokenhub.tencentmaas.com',
  );
  assert.equal(
    webBaseUrlFromProviderBaseUrl('https://tokenhub.tencentmaas.com/v1/'),
    'https://tokenhub.tencentmaas.com',
  );
  assert.equal(
    webBaseUrlFromProviderBaseUrl('https://gateway.example.com/api/v1'),
    'https://gateway.example.com/api',
  );
  assert.equal(webBaseUrlFromProviderBaseUrl('https://gateway.example.com'), 'https://gateway.example.com');
  assert.equal(webBaseUrlFromProviderBaseUrl('ftp://bad'), null);
});

test('the configured TokenHub model provider supplies the key when the env var is unset', async () => {
  const models = [
    { provider: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
    { provider: 'TokenHub', baseUrl: 'https://tokenhub.tencentmaas.com/v1' },
    { provider: 'tokenhub-proxy', baseUrl: 'https://tokenhub.tencentmaas.cn/v1' },
  ];
  const keys = {
    OpenAI: 'sk-openai',
    TokenHub: 'sk-tokenhub-provider-key',
    'tokenhub-proxy': 'sk-proxy',
  };
  const source = {
    getAll: () => models,
    getApiKeyForProvider: async (provider) => keys[provider],
  };
  const credential = await resolveTokenHubProviderCredential(source);
  assert.deepEqual(credential, {
    provider: 'TokenHub',
    apiKey: 'sk-tokenhub-provider-key',
    baseUrl: 'https://tokenhub.tencentmaas.com/v1',
  });

  // The provider preference is deterministic: exact TokenHub name first.
  const byHostOnly = await resolveTokenHubProviderCredential({
    getAll: () => [
      { provider: 'custom-gateway', baseUrl: 'https://tokenhub.tencentmaas.cn/v1' },
      { provider: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
    ],
    getApiKeyForProvider: async (provider) => (provider === 'custom-gateway' ? 'sk-host' : 'sk-other'),
  });
  assert.equal(byHostOnly.provider, 'custom-gateway');
  assert.equal(byHostOnly.apiKey, 'sk-host');

  // A non-TokenHub provider is never borrowed from.
  assert.equal(
    await resolveTokenHubProviderCredential({
      getAll: () => [{ provider: 'OpenAI', baseUrl: 'https://api.openai.com/v1' }],
      getApiKeyForProvider: async () => 'sk-openai',
    }),
    null,
  );

  // A malformed key is skipped instead of producing broken headers.
  assert.equal(
    await resolveTokenHubProviderCredential({
      getAll: () => [{ provider: 'TokenHub', baseUrl: 'https://tokenhub.tencentmaas.com/v1' }],
      getApiKeyForProvider: async () => 'key\nX-Evil: 1',
    }),
    null,
  );
});

test('deployment config prefers the env key and falls back to the TokenHub provider', async () => {
  const credential = () =>
    Promise.resolve({
      provider: 'TokenHub',
      apiKey: 'sk-provider',
      baseUrl: 'https://tokenhub.tencentmaas.com/v1',
    });

  // Env key wins over the provider; the provider resolver is not consulted.
  let consulted = false;
  const envWins = await resolveWebToolsDeploymentConfig({
    env: { TOKENHUB_API_KEY: 'sk-env' },
    resolveProviderCredential: async () => {
      consulted = true;
      return credential();
    },
  });
  assert.equal(envWins.apiKey, 'sk-env');
  assert.equal(envWins.baseUrl, DEFAULT_WEB_BASE_URL);
  assert.equal(consulted, false);

  // Provider key + provider-derived base URL (the /v1 suffix is stripped).
  const fromProvider = await resolveWebToolsDeploymentConfig({
    env: {},
    resolveProviderCredential: credential,
  });
  assert.equal(fromProvider.apiKey, 'sk-provider');
  assert.equal(fromProvider.baseUrl, 'https://tokenhub.tencentmaas.com');

  // An explicit base URL override still wins with a provider key.
  const withBase = await resolveWebToolsDeploymentConfig({
    env: { TOKENHUB_WEB_BASE_URL: 'https://tokenhub.tencentmaas.cn' },
    resolveProviderCredential: credential,
  });
  assert.equal(withBase.baseUrl, 'https://tokenhub.tencentmaas.cn');
  assert.equal(withBase.apiKey, 'sk-provider');

  // No source at all -> tools stay unregistered.
  assert.equal(await resolveWebToolsDeploymentConfig({ env: {} }), null);
  assert.equal(
    await resolveWebToolsDeploymentConfig({
      env: {},
      resolveProviderCredential: async () => {
        throw new Error('registry unavailable');
      },
    }),
    null,
  );
  assert.equal(
    await resolveWebToolsDeploymentConfig({
      env: {},
      resolveProviderCredential: async () => ({ provider: 'TokenHub', apiKey: 'bad\nkey' }),
    }),
    null,
  );
});
