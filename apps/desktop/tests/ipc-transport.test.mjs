/**
 * Renderer-side streaming transport (`pi:sdk:stream`).
 *
 * The regression these guard: the adapter reports every failed request
 * attempt as an `error` chunk while the SDK auto-retries inside the same run.
 * Treating the first chunk as terminal ends the UI's stream while the agent
 * is still working — the error card offers 重试, and clicking it hits the
 * "上一轮还在进行中" guard. Only a settled run may end the stream.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IPCTransport } from '../../../packages/sdk-wrapper/src/transport/ipc.ts';

function makeBridge() {
  const handlers = new Map();
  const calls = [];
  let stream;
  const bridge = {
    invoke(channel, payload) {
      calls.push({ channel, payload });
      if (channel === 'pi:sdk:stream') {
        return new Promise((resolve, reject) => {
          stream = { resolve, reject };
        });
      }
      return Promise.resolve();
    },
    on(channel, callback) {
      handlers.set(channel, callback);
    },
    removeListener(channel, callback) {
      if (handlers.get(channel) === callback) handlers.delete(channel);
    },
  };
  return {
    bridge,
    calls,
    stream: () => stream,
    emit(chunk) {
      for (const [channel, callback] of handlers) {
        if (channel.startsWith('pi:stream:chunk:')) callback(chunk);
      }
    },
  };
}

async function connectTransport() {
  const fake = makeBridge();
  globalThis.window = { electronAPI: fake.bridge };
  const transport = new IPCTransport();
  await transport.connect();
  return { transport, fake };
}

test('a per-attempt error chunk does not end the stream', async () => {
  const { transport, fake } = await connectTransport();
  const seen = [];
  const stream = transport.streamRequest(
    'chat.sendMessageStream',
    { sessionId: 's1' },
    (chunk) => seen.push(chunk),
  );

  fake.emit({ type: 'error', error: 'ECONNREFUSED 127.0.0.1:7897' });
  await Promise.resolve();

  assert.deepEqual(seen, [{ type: 'error', error: 'ECONNREFUSED 127.0.0.1:7897' }]);
  let settled = false;
  stream.then(
    () => { settled = true; },
    () => { settled = true; },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(settled, false, 'the stream must stay open while the SDK retries');

  fake.emit({ type: 'done' });
  await stream;
  assert.equal(settled, true);
});

test('a settled failure rejects the stream', async () => {
  const { transport, fake } = await connectTransport();
  const stream = transport.streamRequest(
    'chat.sendMessageStream',
    { sessionId: 's2' },
    () => {},
  );

  // Main sends the last attempt's error chunk, then rejects the invoke once
  // the run has settled and cannot be retried any further.
  fake.emit({ type: 'error', error: 'Connection error.' });
  fake.stream().reject(new Error('Connection error.: connect ECONNREFUSED'));

  await assert.rejects(stream, /ECONNREFUSED/);
});

test('abort targets the conversation, not the random stream id', async () => {
  const { transport, fake } = await connectTransport();
  const controller = new AbortController();
  const stream = transport.streamRequest(
    'chat.sendMessageStream',
    { sessionId: 's3' },
    () => {},
    controller.signal,
  );

  controller.abort();

  await assert.rejects(stream, (err) => err.name === 'AbortError');
  const abortCall = fake.calls.find((call) => call.channel === 'pi:sdk:stream:abort');
  assert.ok(abortCall, 'abort must reach main');
  assert.equal(abortCall.payload.sessionId, 's3');
  assert.ok(abortCall.payload.streamId, 'the stream id still rides along');
});
