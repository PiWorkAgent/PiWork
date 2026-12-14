import { pathToFileURL, fileURLToPath } from 'node:url';
import type { PluginContext } from '@pi/plugin-sdk';

/**
 * Language-server client for the editor plugin.
 *
 * The host owns the process (protocol 12); this module speaks LSP over the
 * `subprocess.*` capabilities. One client per (workspace, language), shared by
 * every tab editing a file of that language.
 */

export interface LspPosition {
  line: number;
  character: number;
}

const SERVER_FOR: Record<string, string> = {
  typescript: 'ts-lsp',
  typescriptreact: 'ts-lsp',
  javascript: 'ts-lsp',
  javascriptreact: 'ts-lsp',
  python: 'py-lsp',
  rust: 'rust-lsp',
  go: 'go-lsp',
  java: 'java-lsp',
};

export function serverForLanguage(languageId: string): string | null {
  return SERVER_FOR[languageId] ?? null;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function fileUriToPath(uri: unknown): string | null {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

export class LspClient {
  private sessionId: string | null = null;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private documents = new Map<string, { version: number; languageId: string }>();
  private ready: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private readonly ctx: PluginContext,
    private readonly workspaceId: string,
    private readonly languageId: string,
    private readonly onDiagnostics: (path: string, diagnostics: unknown[]) => void,
  ) {}

  matchesSession(sessionId: string): boolean {
    return this.sessionId === sessionId;
  }

  ensure(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = this.start().catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  private async start(): Promise<void> {
    const processId = SERVER_FOR[this.languageId];
    if (!processId) throw new Error(`lsp: no server for language "${this.languageId}"`);
    const spawned = await this.ctx.call<{ sessionId: string; pid: number }>('subprocess.spawn', {
      processId,
      workspaceId: this.workspaceId,
    });
    this.sessionId = spawned.sessionId;

    const rootUri = pathToFileURL(this.workspaceId).href;
    await this.request('initialize', {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: this.workspaceId.split(/[\\/]/).pop() }],
      capabilities: {
        textDocument: {
          synchronization: {},
          hover: { contentFormat: ['markdown', 'plaintext'] },
          completion: {
            completionItem: {
              snippetSupport: false,
              documentationFormat: ['markdown', 'plaintext'],
            },
            contextSupport: true,
          },
          definition: {},
          rename: {},
          publishDiagnostics: { relatedInformation: true },
        },
        workspace: { workspaceFolders: true, configuration: true },
      },
    });
    this.notify('initialized', {});
  }

  async open(path: string, content: string, languageId: string): Promise<void> {
    await this.ensure();
    const version = (this.documents.get(path)?.version ?? 0) + 1;
    this.documents.set(path, { version, languageId });
    this.notify('textDocument/didOpen', {
      textDocument: { uri: pathToFileURL(path).href, languageId, version, text: content },
    });
  }

  change(path: string, content: string): void {
    const document = this.documents.get(path);
    if (!document || !this.sessionId) return;
    document.version += 1;
    this.notify('textDocument/didChange', {
      textDocument: { uri: pathToFileURL(path).href, version: document.version },
      contentChanges: [{ text: content }],
    });
  }

  close(path: string): void {
    if (!this.documents.delete(path) || !this.sessionId) return;
    this.notify('textDocument/didClose', { textDocument: { uri: pathToFileURL(path).href } });
  }

  request(method: string, params: unknown, timeoutMs = 15_000): Promise<unknown> {
    if (!this.sessionId) return Promise.reject(new Error('lsp: server is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  private write(message: unknown): void {
    if (!this.sessionId) return;
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    const frame = Buffer.concat([
      Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'),
      body,
    ]);
    void this.ctx
      .call('subprocess.write', { sessionId: this.sessionId, dataB64: frame.toString('base64') })
      .catch(() => {});
  }

  handleOutput(sessionId: string, data: Buffer): void {
    if (sessionId !== this.sessionId) return;
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;
      const header = this.buffer.subarray(0, headerEnd).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (!Number.isFinite(length) || length < 0) {
        this.buffer = this.buffer.subarray(start);
        continue;
      }
      if (this.buffer.length < start + length) break;
      const body = this.buffer.subarray(start, start + length).toString('utf8');
      this.buffer = this.buffer.subarray(start + length);
      try {
        this.handleMessage(JSON.parse(body));
      } catch {
        // Malformed frame: ignore, the stream stays usable.
      }
    }
  }

  handleExit(sessionId: string): void {
    if (sessionId !== this.sessionId) return;
    this.sessionId = null;
    this.ready = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('lsp: server exited'));
    }
    this.pending.clear();
  }

  private handleMessage(message: any): void {
    if (message?.id !== undefined && message.method === undefined) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(Number(message.id));
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
      return;
    }
    if (message?.id !== undefined && message.method) {
      // Server → client request. The editor has no configuration to give.
      this.write({
        jsonrpc: '2.0',
        id: message.id,
        result: message.method === 'workspace/configuration' ? (message.params?.items ?? []).map(() => ({})) : null,
      });
      return;
    }
    if (message?.method === 'textDocument/publishDiagnostics') {
      const path = fileUriToPath(message.params?.uri);
      if (path) this.onDiagnostics(path, message.params?.diagnostics ?? []);
    }
  }
}

/** First definition target from Location / Location[] / LocationLink[]. */
export function pickDefinition(result: unknown): { path: string; line: number } | null {
  const items = Array.isArray(result) ? result : result ? [result] : [];
  const first = items[0] as { uri?: string; range?: { start?: LspPosition }; targetUri?: string; targetRange?: { start?: LspPosition } } | undefined;
  if (!first) return null;
  const uri = first.targetUri ?? first.uri;
  const range = first.targetRange ?? first.range;
  if (!range?.start) return null;
  const path = fileUriToPath(uri);
  if (!path) return null;
  return { path, line: range.start.line + 1 };
}

/** WorkspaceEdit → per-file text edits (changes + documentChanges). */
export function workspaceEditFiles(edit: unknown): Array<{ path: string; edits: unknown[] }> {
  const value = edit as
    | { changes?: Record<string, unknown>; documentChanges?: unknown[] }
    | null
    | undefined;
  const byPath = new Map<string, unknown[]>();
  const add = (uri: unknown, edits: unknown) => {
    const path = fileUriToPath(uri);
    if (path && Array.isArray(edits)) byPath.set(path, edits);
  };
  for (const [uri, edits] of Object.entries(value?.changes ?? {})) add(uri, edits);
  for (const change of value?.documentChanges ?? []) {
    if (!change || typeof change !== 'object') continue;
    const document = (change as { textDocument?: { uri?: unknown } }).textDocument;
    const edits = (change as { edits?: unknown }).edits;
    if (document) add(document.uri, edits);
  }
  return [...byPath.entries()].map(([path, edits]) => ({ path, edits }));
}

/** Apply an LSP WorkspaceEdit as text operations (UTF-16 positions). */
export function applyWorkspaceEditText(
  text: string,
  edits: Array<{ range?: { start?: LspPosition; end?: LspPosition }; newText?: unknown }>,
): string {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1);
  }
  const offset = (position: LspPosition): number => {
    const line = Math.min(Math.max(Math.floor(position.line), 0), starts.length - 1);
    const start = starts[line];
    const next = line + 1 < starts.length ? starts[line + 1] : text.length;
    let end = next;
    if (end > start && text.charCodeAt(end - 1) === 10) end -= 1;
    if (end > start && text.charCodeAt(end - 1) === 13) end -= 1;
    return Math.min(start + Math.max(Math.floor(position.character), 0), end);
  };
  const ranges = edits
    .flatMap((edit) => {
      const start = edit?.range?.start;
      const end = edit?.range?.end;
      if (!start || !end) return [];
      return [
        {
          from: offset(start),
          to: offset(end),
          newText: typeof edit.newText === 'string' ? edit.newText : '',
        },
      ];
    })
    .filter((range) => range.to >= range.from)
    .sort((a, b) => b.from - a.from);
  let output = text;
  for (const range of ranges) {
    output = output.slice(0, range.from) + range.newText + output.slice(range.to);
  }
  return output;
}
