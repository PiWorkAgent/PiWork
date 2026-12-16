/**
 * "从服务商拉取模型列表" parsing across mainstream providers.
 *
 * Each provider exposes its own listing shape: OpenAI/Anthropic `{data:[…]}`,
 * Google `{models:[…]}` with `inputTokenLimit`/`outputTokenLimit`, OpenRouter
 * with `context_length` + `top_provider`, Mistral `max_context_length`, Groq
 * `context_window`, vLLM `max_model_len`, Tencent MaaS `context_length` +
 * `max_output_tokens`, Together a bare array. The list feeds the model form,
 * and those values end up in models.json — where contextWindow is what the
 * usage bar divides by.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchRemoteModels } from '../../../packages/sdk-wrapper/src/utils/remote-models.ts';

function stubFetch(t, payload) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers ?? {} });
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

const list = async (input) => {
  const result = await fetchRemoteModels({ apiKey: 'sk-test', ...input });
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.error}`);
  return result.models;
};

test('OpenAI: /models list with Bearer auth, no window in the payload', async (t) => {
  const calls = stubFetch(t, {
    object: 'list',
    data: [
      { id: 'gpt-5', object: 'model', created: 1, owned_by: 'openai' },
      { id: 'gpt-4o-mini', object: 'model', created: 1, owned_by: 'openai' },
    ],
  });
  const models = await list({ baseUrl: 'https://api.openai.com/v1', api: 'openai-completions' });

  assert.equal(calls[0].url, 'https://api.openai.com/v1/models');
  assert.equal(calls[0].headers.Authorization, 'Bearer sk-test');
  assert.deepEqual(models, [
    { id: 'gpt-4o-mini', name: 'gpt-4o-mini' },
    { id: 'gpt-5', name: 'gpt-5' },
  ]);
});

test('Anthropic: /v1/models, x-api-key header, display_name', async (t) => {
  const calls = stubFetch(t, {
    data: [
      { type: 'model', id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', created_at: '2026-01-01' },
    ],
    has_more: false,
  });
  // A base that already carries /v1 must not become /v1/v1/models.
  const models = await list({ baseUrl: 'https://api.anthropic.com/v1', api: 'anthropic-messages' });

  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/models');
  assert.equal(calls[0].headers['x-api-key'], 'sk-test');
  assert.equal(calls[0].headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(models, [{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5' }]);
});

test('Google Gemini: models[] with input/outputTokenLimit, non-chat models filtered', async (t) => {
  const calls = stubFetch(t, {
    models: [
      {
        name: 'models/gemini-2.5-pro',
        displayName: 'Gemini 2.5 Pro',
        inputTokenLimit: 1048576,
        outputTokenLimit: 65536,
        supportedGenerationMethods: ['generateContent', 'countTokens'],
      },
      {
        name: 'models/text-embedding-004',
        displayName: 'Text Embedding 004',
        inputTokenLimit: 2048,
        supportedGenerationMethods: ['embedContent'],
      },
    ],
  });
  const models = await list({
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    api: 'google-generative-ai',
  });

  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal(calls[0].headers['x-goog-api-key'], 'sk-test');
  assert.deepEqual(models, [
    {
      id: 'gemini-2.5-pro',
      name: 'Gemini 2.5 Pro',
      contextWindow: 1048576,
      maxTokens: 65536,
    },
  ]);
});

test('OpenRouter: name, context_length, top_provider limits, input_modalities', async (t) => {
  stubFetch(t, {
    data: [
      {
        id: 'openai/gpt-4o',
        name: 'OpenAI: GPT-4o',
        context_length: 128000,
        top_provider: { context_length: 128000, max_completion_tokens: 16384 },
        architecture: { input_modalities: ['text', 'image', 'file'] },
      },
      {
        id: 'meta-llama/llama-4',
        name: 'Meta: Llama 4',
        top_provider: { context_length: 1000000, max_completion_tokens: 8192 },
      },
    ],
  });
  const models = await list({ baseUrl: 'https://openrouter.ai/api/v1', api: 'openai-completions' });

  assert.deepEqual(models, [
    {
      id: 'meta-llama/llama-4',
      name: 'Meta: Llama 4',
      contextWindow: 1000000,
      maxTokens: 8192,
    },
    {
      id: 'openai/gpt-4o',
      name: 'OpenAI: GPT-4o',
      contextWindow: 128000,
      maxTokens: 16384,
      input: ['text', 'image'],
    },
  ]);
});

test('Mistral: max_context_length', async (t) => {
  stubFetch(t, {
    object: 'list',
    data: [
      { id: 'mistral-large-latest', object: 'model', max_context_length: 131072, capabilities: {} },
    ],
  });
  const models = await list({ baseUrl: 'https://api.mistral.ai/v1', api: 'mistral-conversations' });
  assert.equal(models[0].contextWindow, 131072);
});

test('Groq: context_window and max_completion_tokens', async (t) => {
  stubFetch(t, {
    object: 'list',
    data: [
      {
        id: 'llama-3.3-70b-versatile',
        object: 'model',
        context_window: 131072,
        max_completion_tokens: 32768,
        active: true,
      },
    ],
  });
  const models = await list({ baseUrl: 'https://api.groq.com/openai/v1', api: 'openai-completions' });
  assert.equal(models[0].contextWindow, 131072);
  assert.equal(models[0].maxTokens, 32768);
});

test('Tencent MaaS: name, context_length, max_output_tokens', async (t) => {
  stubFetch(t, {
    data: [
      {
        id: 'deepseek/deepseek-flash',
        object: 'model',
        name: 'DeepSeek-V4.1-Flash-1214',
        status: 'online',
        context_length: 1024000,
        max_output_tokens: 384000,
      },
    ],
  });
  const models = await list({ baseUrl: 'https://example.test/v1', api: 'openai-completions' });
  assert.deepEqual(models, [
    {
      id: 'deepseek/deepseek-flash',
      name: 'DeepSeek-V4.1-Flash-1214',
      contextWindow: 1024000,
      maxTokens: 384000,
    },
  ]);
});

test('vLLM / local OpenAI-compatible servers: max_model_len', async (t) => {
  stubFetch(t, {
    object: 'list',
    data: [{ id: 'Qwen/Qwen3-32B', object: 'model', max_model_len: 32768 }],
  });
  const models = await list({ baseUrl: 'http://localhost:8000/v1', api: 'openai-completions' });
  assert.deepEqual(models, [
    { id: 'Qwen/Qwen3-32B', name: 'Qwen/Qwen3-32B', contextWindow: 32768 },
  ]);
});

test('Together: a bare array with display_name and context_length', async (t) => {
  stubFetch(t, [
    {
      id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
      display_name: 'Llama 3.3 70B Instruct Turbo',
      context_length: 131072,
    },
  ]);
  const models = await list({ baseUrl: 'https://api.together.xyz/v1', api: 'openai-completions' });
  assert.deepEqual(models, [
    {
      id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
      name: 'Llama 3.3 70B Instruct Turbo',
      contextWindow: 131072,
    },
  ]);
});

test('providers that cannot list from an API key stay unsupported', async (t) => {
  let called = false;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    called = true;
    throw new Error('should not be called');
  };
  t.after(() => {
    globalThis.fetch = original;
  });

  for (const api of ['azure-openai-responses', 'google-vertex', 'bedrock-converse-stream']) {
    const result = await fetchRemoteModels({ baseUrl: 'https://example.test', api, apiKey: 'k' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'unsupported');
  }
  assert.equal(called, false);
});

test('missing base url or key is rejected before any request', async () => {
  const noKey = await fetchRemoteModels({ baseUrl: 'https://api.openai.com/v1', api: 'openai-completions', apiKey: '' });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.code, 'invalid');
  const noBase = await fetchRemoteModels({ baseUrl: '', api: 'openai-completions', apiKey: 'k' });
  assert.equal(noBase.ok, false);
  assert.equal(noBase.code, 'invalid');
});
