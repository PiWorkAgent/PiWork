import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { plugin, type PanelMeta, type PluginContext } from '@pi/plugin-sdk';
import {
  LspClient,
  applyWorkspaceEditText,
  pickDefinition,
  serverForLanguage,
  workspaceEditFiles,
} from './lsp';

/**
 * Editor plugin backend.
 *
 * It owns per-tab state (which file, dirty, a pending close decision) and is
 * the only side allowed to call the host's `workspace.file.*` capabilities.
 * The page is a dumb editor view: it asks for a file, saves bytes back, and
 * reports dirtiness.
 */

const PANEL = 'editor';
/** The review surface: a second panel of this plugin (protocol 13). */
const CHANGES_PANEL = 'changes';
const MAX_BYTES = 8 * 1024 * 1024;

interface TabState {
  file?: string;
  line?: number;
  workspaceId?: string;
  dirty: boolean;
  /** Set while the host is waiting for a beforeClose decision. */
  resolveClose?: (allow: boolean) => void;
}

const tabs = new Map<string, TabState>();

/**
 * What the 改动 panel is looking at. One panel, one active conversation: the
 * host re-reports `panel.mounted` when the session or workspace changes, and
 * the page asks for `changes.state` at boot, so a missed push only costs a
 * stale view until the next reload.
 *
 * `requestedFile` is a preselection from the caller (an edit card in the chat
 * opens the panel with `{ file }`); it is sticky — a later mount without
 * params must not throw away the selection the user made.
 */
interface ChangesState {
  sessionId?: string;
  workspaceId?: string;
  root?: string | null;
  requestedFile?: string;
}

const changes: ChangesState = {};

/** file.changed coalescing: a multi-file agent edit fires many events. */
let changesRefreshTimer: ReturnType<typeof setTimeout> | null = null;

/** One LSP client per (workspace, language), shared by that language's tabs. */
const lspClients = new Map<string, LspClient>();

function lspClientFor(
  ctx: PluginContext,
  workspaceId: string,
  languageId: string,
): LspClient {
  const key = `${workspaceId}::${languageId}`;
  let client = lspClients.get(key);
  if (!client) {
    client = new LspClient(ctx, workspaceId, languageId, (path, diagnostics) => {
      for (const [tabId, state] of tabs) {
        if (state.file === path) {
          ctx.send(PANEL, 'lsp.diagnostics', { file: path, diagnostics }, tabId);
        }
      }
    });
    lspClients.set(key, client);
  }
  return client;
}

function readString(params: Record<string, unknown>, key: string): string {
  return String(params[key] ?? '');
}

function lspPosition(params: Record<string, unknown>): { line: number; character: number } {
  const position = params.position as { line?: unknown; character?: unknown } | undefined;
  return {
    line: typeof position?.line === 'number' ? position.line : 0,
    character: typeof position?.character === 'number' ? position.character : 0,
  };
}

/** Coalesce the burst of file.changed events a multi-file edit produces. */
function scheduleChangesRefresh(ctx: PluginContext, delay = 400): void {
  if (changesRefreshTimer) clearTimeout(changesRefreshTimer);
  changesRefreshTimer = setTimeout(() => {
    changesRefreshTimer = null;
    ctx.send(CHANGES_PANEL, 'changes.reload', {});
  }, delay);
}

function tabState(meta?: PanelMeta): [string, TabState] {
  const tabId = meta?.tabId ?? PANEL;
  let state = tabs.get(tabId);
  if (!state) {
    state = { dirty: false };
    tabs.set(tabId, state);
  }
  return [tabId, state];
}

function paramsFile(params: unknown): { file?: string; line?: number } {
  if (!params || typeof params !== 'object') return {};
  const value = params as { file?: unknown; line?: unknown };
  return {
    file: typeof value.file === 'string' && value.file ? value.file : undefined,
    line: typeof value.line === 'number' && value.line > 0 ? Math.floor(value.line) : undefined,
  };
}

function fileAndWorkspace(
  params: Record<string, unknown>,
  state: TabState,
): { file: string; workspaceId: string } {
  const file = String(params.file ?? state.file ?? '');
  const workspaceId = String(params.workspaceId ?? state.workspaceId ?? '');
  if (!file || !workspaceId) throw new Error('editor: missing file or workspace');
  state.file = file;
  state.workspaceId = workspaceId;
  return { file, workspaceId };
}

plugin({
  async onPanelMounted(panelId, params, ctx, meta) {
    if (panelId === CHANGES_PANEL) {
      const requested = paramsFile(params).file;
      const changed =
        meta?.sessionId !== changes.sessionId ||
        meta?.workspaceId !== changes.workspaceId ||
        (requested !== undefined && requested !== changes.requestedFile);
      if (meta?.sessionId) changes.sessionId = meta.sessionId;
      if (meta?.workspaceId) changes.workspaceId = meta.workspaceId;
      if (requested) changes.requestedFile = requested;
      // The page asks for `changes.state` itself at boot. This push covers the
      // live case — the panel is already open and the conversation switched.
      if (changed) ctx.send(CHANGES_PANEL, 'changes.reload', {}, meta?.tabId);
      return;
    }

    const [tabId, state] = tabState(meta);
    const open = paramsFile(params);
    const hadFile = Boolean(state.file);
    if (open.file) state.file = open.file;
    if (open.line) state.line = open.line;
    // The shell re-reports the mount whenever the active workspace changes.
    // A tab is bound to the workspace its file came from: adopting the new
    // id would re-resolve the same absolute path against another project's
    // root (and fail its containment check). Only a tab that has not picked
    // up its file yet may take the reported workspace.
    if (meta?.workspaceId && (!state.workspaceId || (!hadFile && Boolean(open.file)))) {
      state.workspaceId = meta.workspaceId;
    }
    // The host tab strip shows the panel title by default; name each editor
    // tab after its file.
    if (state.file) {
      void ctx
        .call('panel.updateTab', { panelId: PANEL, tabId, title: basename(state.file) })
        .catch(() => {});
    }
  },

  async onPanelActivated(panelId, params, ctx, meta) {
    const [tabId, state] = tabState(meta);
    const open = paramsFile(params);
    if (open.line) state.line = open.line;
    if (state.file && state.line) {
      ctx.send(panelId, 'editor.line', { line: state.line }, tabId);
    }
  },

  async onRequest(_panelId, method, params, ctx, meta) {
    const [tabId, state] = tabState(meta);
    switch (method) {
      case 'editor.state':
        return {
          file: state.file ?? null,
          line: state.line ?? 1,
          workspaceId: state.workspaceId ?? meta?.workspaceId ?? null,
          dirty: state.dirty,
        };

      case 'editor.read': {
        const { file, workspaceId } = fileAndWorkspace(params, state);
        return ctx.call('workspace.file.read', {
          workspaceId,
          path: file,
          maxBytes: MAX_BYTES,
        });
      }

      case 'editor.write': {
        const { file, workspaceId } = fileAndWorkspace(params, state);
        return ctx.call('workspace.file.write', {
          workspaceId,
          path: file,
          content: String(params.content ?? ''),
          expectedMtime:
            typeof params.expectedMtime === 'number' ? params.expectedMtime : undefined,
          source: 'editor',
        });
      }

      case 'editor.setDirty': {
        state.dirty = params.dirty === true;
        // A dirty tab must survive LRU; a clean one can hibernate.
        await ctx
          .call('panel.setTabState', {
            panelId: PANEL,
            tabId,
            keepAlive: state.dirty ? 'always' : 'lru',
          })
          .catch(() => undefined);
        return { ok: true };
      }

      case 'editor.closeDecision': {
        const allow = params.allow === true;
        state.resolveClose?.(allow);
        state.resolveClose = undefined;
        return { ok: true };
      }

      // ── 改动 panel (protocol 13) ──
      // The page never names a session: the backend holds what the host
      // reported at mount time and fills it in here.
      case 'changes.state':
        return {
          sessionId: changes.sessionId ?? null,
          workspaceId: changes.workspaceId ?? null,
          root: changes.root ?? null,
          requestedFile: changes.requestedFile ?? null,
        };

      case 'changes.agent': {
        if (!changes.sessionId) return { files: [], root: changes.root ?? null };
        const result = (await ctx.call('changes.agent', {
          sessionId: changes.sessionId,
          workspaceId: changes.workspaceId,
        })) as { files?: unknown; root?: string | null } | undefined;
        if (typeof result?.root === 'string') changes.root = result.root;
        return { files: result?.files ?? [], root: changes.root ?? null };
      }

      case 'changes.checkpoints': {
        if (!changes.sessionId) return { entries: [] };
        return ctx.call('changes.checkpoints', { sessionId: changes.sessionId });
      }

      case 'changes.git': {
        if (!changes.workspaceId) return { ok: false, error: 'workspace-not-found', root: null };
        const result = (await ctx.call('changes.git', {
          workspaceId: changes.workspaceId,
        })) as { root?: string | null } | undefined;
        if (typeof result?.root === 'string') changes.root = result.root;
        return result;
      }

      case 'changes.revert': {
        if (!changes.sessionId) throw new Error('changes.revert: no conversation');
        return ctx.call('changes.revert', {
          sessionId: changes.sessionId,
          callId: String(params.callId ?? ''),
          force: params.force === true,
        });
      }

      case 'changes.show': {
        // The 改动 view is a hidden sibling panel: it does not show up in the
        // host's `+` picker (one plugin, one entry), so the editor header's
        // 改动 button is how the user reaches it by hand.
        await ctx.call('panel.open', { panelId: CHANGES_PANEL, focus: true });
        return { ok: true };
      }

      case 'changes.open': {
        // Open (or focus) the editor tab for a changed file and scroll to the
        // line. The page resolves the absolute path; identity dedups tabs the
        // same way `lsp.definition` does.
        const target = readString(params, 'file');
        if (!target) throw new Error('changes.open: missing file');
        const line =
          typeof params.line === 'number' && params.line > 0 ? Math.floor(params.line) : undefined;
        // focus: the user asked to open this file, so the editor tab must come
        // to the front instead of quietly opening behind the changes panel.
        await ctx.call('panel.open', {
          panelId: PANEL,
          focus: true,
          params: line ? { file: target, line } : { file: target },
          identity: `file:${target}`,
        });
        return { ok: true };
      }

      case 'lsp.start': {
        const file = readString(params, 'file');
        const workspaceId = readString(params, 'workspaceId');
        const languageId = readString(params, 'languageId');
        if (!file || !workspaceId || !languageId) {
          throw new Error('lsp.start: missing file/workspace/language');
        }
        if (!serverForLanguage(languageId)) return { ok: false, error: 'unsupported-language' };
        const client = lspClientFor(ctx, workspaceId, languageId);
        await client.open(file, String(params.content ?? ''), languageId);
        return { ok: true };
      }

      case 'lsp.change': {
        const file = readString(params, 'file');
        const workspaceId = readString(params, 'workspaceId');
        const languageId = readString(params, 'languageId');
        if (!file || !workspaceId || !languageId) return { ok: false };
        lspClientFor(ctx, workspaceId, languageId).change(file, String(params.content ?? ''));
        return { ok: true };
      }

      case 'lsp.hover':
      case 'lsp.completion':
      case 'lsp.definition':
      case 'lsp.rename': {
        const file = readString(params, 'file');
        const workspaceId = readString(params, 'workspaceId');
        const languageId = readString(params, 'languageId');
        if (!file || !workspaceId || !languageId) {
          throw new Error(`${method}: missing file/workspace/language`);
        }
        const client = lspClientFor(ctx, workspaceId, languageId);
        await client.ensure();
        const textDocument = { uri: pathToFileURL(file).href };
        const position = lspPosition(params);

        if (method === 'lsp.hover') {
          return client.request('textDocument/hover', { textDocument, position });
        }
        if (method === 'lsp.completion') {
          return client.request('textDocument/completion', {
            textDocument,
            position,
            context: { triggerKind: 1 },
          });
        }
        if (method === 'lsp.definition') {
          const result = await client.request('textDocument/definition', {
            textDocument,
            position,
          });
          const target = pickDefinition(result);
          if (target) {
            await ctx.call('panel.open', {
              panelId: PANEL,
              focus: true,
              params: { file: target.path, line: target.line },
              identity: `file:${target.path}`,
            });
          }
          return { ok: true, target };
        }

        // lsp.rename: apply the WorkspaceEdit through the workspace file API;
        // the host's file.changed events reload every open tab.
        const result = await client.request('textDocument/rename', {
          textDocument,
          position,
          newName: String(params.newName ?? ''),
        });
        const changed: string[] = [];
        for (const entry of workspaceEditFiles(result)) {
          const before = (await ctx.call('workspace.file.read', {
            workspaceId,
            path: entry.path,
          })) as { content?: string; mtime?: number };
          const after = applyWorkspaceEditText(
            String(before.content ?? ''),
            entry.edits as Array<{ range?: { start?: { line: number; character: number }; end?: { line: number; character: number } }; newText?: string }>,
          );
          if (after === before.content) continue;
          await ctx.call('workspace.file.write', {
            workspaceId,
            path: entry.path,
            content: after,
            expectedMtime: before.mtime,
            source: 'rename',
          });
          changed.push(entry.path);
        }
        return { ok: true, changed };
      }

      default:
        throw new Error(`unknown method: ${method}`);
    }
  },

  /**
   * The host is asking to close this tab. A clean tab allows immediately; a
   * dirty one asks the page (an in-page confirm), and a timeout vetoes so the
   * buffer is never discarded silently.
   */
  onPanelBeforeClose(panelId, tabId, ctx) {
    const state = tabs.get(tabId);
    if (!state?.dirty) return true;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        state.resolveClose = undefined;
        resolve(false);
      }, 7_000);
      state.resolveClose = (allow) => {
        clearTimeout(timer);
        resolve(allow);
      };
      ctx.send(panelId, 'editor.confirmClose', {}, tabId);
    });
  },

  onEvent(_panelId, event, data, _ctx, meta) {
    if (event === 'panel.closed') {
      const tabId = (data as { tabId?: unknown } | undefined)?.tabId ?? meta?.tabId;
      if (typeof tabId === 'string' && tabId) {
        const file = tabs.get(tabId)?.file;
        tabs.delete(tabId);
        if (file) {
          for (const client of lspClients.values()) client.close(file);
        }
      }
    }
  },

  onHostEvent(event, data, ctx) {
    // Managed process traffic from the host (protocol 12).
    if (event.startsWith('subprocess.')) {
      const payload = data as
        | { sessionId?: unknown; dataB64?: unknown }
        | undefined;
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
      if (!sessionId) return;
      for (const client of lspClients.values()) {
        if (!client.matchesSession(sessionId)) continue;
        if (event === 'subprocess.stdout' && typeof payload?.dataB64 === 'string') {
          client.handleOutput(sessionId, Buffer.from(payload.dataB64, 'base64'));
        } else if (event === 'subprocess.exit') {
          client.handleExit(sessionId);
        }
        return;
      }
      return;
    }

    // A file changed on disk (agent edit, checkpoint revert, rename).
    if (event !== 'file.changed') return;
    // The 改动 panel follows the conversation: an agent run, a revert and a
    // rename all land here, several times per run.
    scheduleChangesRefresh(ctx);
    const path = (data as { path?: unknown } | undefined)?.path;
    if (typeof path !== 'string') return;
    for (const [tabId, state] of tabs) {
      if (state.file === path) ctx.send(PANEL, 'editor.externalChange', data, tabId);
    }
  },
});
