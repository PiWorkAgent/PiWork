/**
 * Raw HTTP capture for model requests.
 *
 * pi-ai provider adapters accept a custom `fetch` plus `onPayload` /
 * `onResponse` hooks through their request options. The chat adapter wraps
 * `ModelRuntime.streamSimple` and injects a capturing fetch per model request,
 * so we record the actual HTTP exchange (URL, method, redacted headers, request
 * body, status, response headers, raw response body / SSE stream) without
 * altering what the provider receives or returns.
 *
 * Privacy:
 * - credential-shaped headers and URL query parameters are always redacted;
 * - bodies are captured raw up to a byte/char cap; the observability store
 *   applies the user's save/redact settings before persisting them.
 *
 * Failures here are contained: capture errors never fail the model request.
 */

import type {
  ObservabilityHttpAttempt,
  ObservabilityHttpCapture,
  ObservabilityHttpRequest,
  ObservabilityHttpResponse,
} from '@pi/types';

export const DEFAULT_HTTP_BODY_CAP = 1_000_000;
const REDACTED = '[REDACTED]';

const SENSITIVE_HEADER_RE =
  /(authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|x-api-key|x-goog-api-key|anthropic-api-key|token|secret|password|credential|signature|x-amz-security-token)/i;
const SENSITIVE_QUERY_RE = /(key|token|secret|signature|auth|credential|password|sig)/i;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function capText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}

export function redactHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (name: string, value: unknown) => {
    if (!name) return;
    out[name] = SENSITIVE_HEADER_RE.test(name) ? REDACTED : String(value ?? '');
  };
  if (!headers) return out;
  if (typeof (headers as HeadersLike).forEach === 'function' && typeof (headers as HeadersLike).get === 'function') {
    (headers as HeadersLike).forEach((value, name) => add(name, value));
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) add(String(pair[0]), pair[1]);
    }
    return out;
  }
  if (typeof headers === 'object') {
    for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
      if (value === undefined || value === null) continue;
      add(name, value);
    }
  }
  return out;
}

interface HeadersLike {
  forEach(callback: (value: string, name: string) => void): void;
  get(name: string): string | null;
}

export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    let changed = false;
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) {
        url.searchParams.set(key, REDACTED);
        changed = true;
      }
    }
    return changed ? url.toString() : raw;
  } catch {
    return raw;
  }
}

function mergeRequestHeaders(input: unknown, init: RequestInit | undefined): Record<string, string> {
  const combined: Record<string, unknown> = {};
  const addFrom = (headers: unknown) => {
    if (!headers) return;
    if (typeof (headers as HeadersLike).forEach === 'function' && typeof (headers as HeadersLike).get === 'function') {
      (headers as HeadersLike).forEach((value, name) => {
        combined[name] = value;
      });
      return;
    }
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (Array.isArray(pair) && pair.length >= 2) combined[String(pair[0])] = pair[1];
      }
      return;
    }
    if (typeof headers === 'object') {
      for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
        if (value !== undefined && value !== null) combined[name] = value;
      }
    }
  };
  // A Request input carries its own headers/method; init overrides them.
  if (input && typeof input === 'object' && typeof (input as RequestLike).url === 'string') {
    addFrom((input as RequestLike).headers);
  }
  addFrom(init?.headers);
  return redactHeaders(combined);
}

interface RequestLike {
  url: string;
  method?: string;
  headers?: unknown;
  clone?: () => { text: () => Promise<string> };
}

async function extractBodyText(body: unknown): Promise<string | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(body)) return body.toString('utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString('utf8');
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
  }
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
  if (typeof Blob !== 'undefined' && body instanceof Blob) return await body.text();
  if (typeof FormData !== 'undefined' && body instanceof FormData) return '[FormData body]';
  if (typeof body === 'object' && typeof (body as { getReader?: unknown }).getReader === 'function') {
    return '[ReadableStream body]';
  }
  return undefined;
}

async function readResponseBodyCapped(
  response: Response,
  maxChars: number,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const clone = response.clone();
  const body = clone.body;
  if (!body) {
    const text = await clone.text();
    const capped = capText(text, maxChars);
    return { text: capped.text, bytes: Buffer.byteLength(text, 'utf8'), truncated: capped.truncated };
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) bytes += value.byteLength;
    if (value && text.length < maxChars) {
      text += decoder.decode(value, { stream: true });
      if (text.length > maxChars) {
        text = text.slice(0, maxChars);
        truncated = true;
      }
    } else if (value) {
      truncated = true;
    }
  }
  text += decoder.decode();
  return { text, bytes, truncated };
}

export interface PayloadTransform {
  (payload: unknown, model: unknown): unknown | undefined | Promise<unknown | undefined>;
}

export interface ResponseObserver {
  (response: { status?: number; headers?: Record<string, unknown> | Record<string, string> }, model?: unknown): unknown;
}

export interface ModelHttpCaptureRecorder {
  /** Custom fetch to pass into the provider request options. */
  fetch: typeof fetch;
  /** Record the final provider payload passed to onPayload. */
  recordPayload(payload: unknown): void;
  /** Record status/headers from onResponse (fallback for non-fetch transports). */
  recordResponse(response: { status?: number; headers?: unknown }): void;
  /** Record an outer failure (stream creation/request invocation error). */
  fail(error: unknown): void;
  snapshot(): ObservabilityHttpCapture;
}

export function createModelHttpCaptureRecorder(options: {
  requestId: string;
  provider?: string;
  model?: string;
  api?: string;
  startedAt?: number;
  maxBodyChars?: number;
  baseFetch?: typeof fetch;
  emit: (capture: ObservabilityHttpCapture) => void;
}): ModelHttpCaptureRecorder {
  const maxBodyChars = options.maxBodyChars ?? DEFAULT_HTTP_BODY_CAP;
  const startedAt = options.startedAt ?? Date.now();
  const attempts: ObservabilityHttpAttempt[] = [];
  let payloadText: string | undefined;
  let fallbackResponse: { status?: number; headers: Record<string, string> } | undefined;
  let streamError: string | undefined;
  let finishedAt = startedAt;

  const emit = (): void => {
    try {
      options.emit(snapshot());
    } catch {
      /* capture must never break the request */
    }
  };

  const snapshot = (): ObservabilityHttpCapture => {
    finishedAt = Date.now();
    const capturedVia: ObservabilityHttpCapture['capturedVia'] =
      attempts.length > 0 ? 'fetch' : payloadText !== undefined || fallbackResponse ? 'payload' : 'none';
    const snapshotAttempts = attempts.map((attempt) => ({
      request: { ...attempt.request },
      response: attempt.response ? { ...attempt.response } : undefined,
    }));
    return {
      requestId: options.requestId,
      provider: options.provider,
      model: options.model,
      api: options.api,
      startedAt,
      finishedAt,
      capturedVia,
      attempts: snapshotAttempts,
      requestPayload: attempts.length === 0 ? payloadText : undefined,
      response: attempts.length === 0 ? fallbackResponse : undefined,
      error: streamError,
    };
  };

  const baseFetch: typeof fetch =
    options.baseFetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : (undefined as never));

  const capturingFetch: typeof fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const callStartedAt = Date.now();
    const requestLike =
      input && typeof input === 'object' && typeof (input as RequestLike).url === 'string'
        ? (input as RequestLike)
        : undefined;
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : requestLike?.url ?? String(input);
    const method = String(init?.method ?? requestLike?.method ?? 'GET').toUpperCase();
    const headers = mergeRequestHeaders(input, init);
    let bodyText: string | undefined;
    try {
      if (init && 'body' in init && init.body !== undefined) {
        bodyText = await extractBodyText(init.body);
      } else if (requestLike?.clone) {
        bodyText = await requestLike.clone().text();
      }
    } catch {
      bodyText = undefined;
    }
    const cappedBody = bodyText !== undefined ? capText(bodyText, maxBodyChars) : undefined;
    const requestCapture: ObservabilityHttpRequest = {
      url: redactUrl(url),
      method,
      headers,
      body: cappedBody?.text,
      bodyBytes: bodyText !== undefined ? Buffer.byteLength(bodyText, 'utf8') : undefined,
      bodyTruncated: cappedBody?.truncated,
      contentType: headers['content-type'] ?? headers['Content-Type'],
      startedAt: callStartedAt,
    };
    const attempt: ObservabilityHttpAttempt = { request: requestCapture };
    attempts.push(attempt);
    if (!baseFetch) {
      const error = 'no fetch implementation available';
      attempt.response = { headers: {}, error, completedAt: Date.now(), durationMs: Date.now() - callStartedAt };
      emit();
      throw new Error(error);
    }
    let response: Response;
    try {
      response = await baseFetch(input as RequestInfo, init);
    } catch (error) {
      attempt.response = {
        headers: {},
        error: messageOf(error),
        receivedAt: Date.now(),
        completedAt: Date.now(),
        durationMs: Date.now() - callStartedAt,
      };
      emit();
      throw error;
    }
    const receivedAt = Date.now();
    const responseHeaders = redactHeaders(response.headers);
    const responseCapture: ObservabilityHttpResponse = {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      contentType: responseHeaders['content-type'] ?? responseHeaders['Content-Type'],
      receivedAt,
      durationMs: receivedAt - callStartedAt,
    };
    attempt.response = responseCapture;
    // Emit the request + response headers as soon as they arrive, then emit
    // again with the raw body once the cloned stream finishes.
    emit();
    try {
      const clone = response.clone();
      void readResponseBodyCapped(clone, maxBodyChars)
        .then((result) => {
          responseCapture.body = result.text;
          responseCapture.bodyBytes = result.bytes;
          responseCapture.bodyTruncated = result.truncated;
          responseCapture.completedAt = Date.now();
          responseCapture.durationMs = responseCapture.completedAt - callStartedAt;
          emit();
        })
        .catch((error) => {
          responseCapture.error = messageOf(error);
          responseCapture.completedAt = Date.now();
          responseCapture.durationMs = responseCapture.completedAt - callStartedAt;
          emit();
        });
    } catch (error) {
      responseCapture.error = messageOf(error);
      responseCapture.completedAt = Date.now();
      responseCapture.durationMs = responseCapture.completedAt - callStartedAt;
      emit();
    }
    return response;
  }) as typeof fetch;

  return {
    fetch: capturingFetch,
    recordPayload(payload: unknown): void {
      try {
        const text =
          typeof payload === 'string' ? payload : JSON.stringify(payload ?? null, null, 2);
        const capped = capText(text ?? String(payload), maxBodyChars);
        payloadText = capped.text;
      } catch {
        payloadText = String(payload);
      }
    },
    recordResponse(response): void {
      if (attempts.length > 0) return;
      fallbackResponse = {
        status: response.status,
        headers: redactHeaders(response.headers),
      };
      emit();
    },
    fail(error: unknown): void {
      streamError = messageOf(error);
      if (attempts.length === 0 && payloadText === undefined && !fallbackResponse) {
        // still emitted so UI can show the failure
      }
      emit();
    },
    snapshot,
  };
}
