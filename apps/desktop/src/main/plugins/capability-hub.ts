import { app, BrowserWindow, dialog, Notification, net, shell } from 'electron';
import type { OpenDialogOptions, SaveDialogOptions } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join, isAbsolute } from 'path';
import type { CapabilityMethod, Message, PluginEvent, PluginPanelStatus, PluginMessageData, PluginMessageFile, PluginMessagePatch, PluginMessageSource, PluginMessageStatus, UiNode } from '@pi/types';
import { PLUGIN_PROTOCOL_VERSION } from '@pi/types';
import { deleteFileWithMtimeGuard, writeFileWithMtimeGuard } from '@pi/sdk-wrapper/adapters';
import type { PluginRegistry } from './registry';
import type { BrowserManager } from '@main/browser/browser-manager';
import type { VlmAnalyzer } from '@main/browser/vlm-analyzer';
import type { TextModelClient } from '@main/ai/text-model-client';
import { TabRegistry } from '@main/browser/tab-registry';
import { extractOfficeText } from './office-extract';
import {
  deleteWorkspaceFile,
  listWorkspaceDir,
  readWorkspaceFile,
  statWorkspaceFile,
  writeWorkspaceFile,
} from '@main/files/workspace-io';
import { assertInsideWorkspace } from '@main/files/path-utils';
import { collectAgentChanges } from '@main/checkpoints/agent-changes';
import { withVisionFallback } from './browser-vision-fallback.js';
import {
  keepSessionFile,
  keepSessionFileCurrent,
  listSessionCheckpoints,
  listSessionPendingChanges,
  revertSessionCheckpoint,
  undoSessionFile,
} from '@main/checkpoints';
import type { GitDiffResult, HostGit } from '@main/ipc/git';

/**
 * One window's browser engine: the manager that owns the tab views plus the
 * conversation buckets that live in that window.
 */
export interface BrowserTarget {
  windowId: number;
  manager: BrowserManager;
  tabRegistry: TabRegistry;
}

/**
 * Picks the window a `browser.*` call runs against. Plugin backends are
 * process-global, so they cannot name a window directly: the host resolves it
 * from the tab id (unambiguous) or the conversation (the window that owns the
 * session), falling back to the focused window.
 */
export interface BrowserRouter {
  resolve(params: Record<string, unknown>): BrowserTarget | undefined;
}

export interface CapabilityDeps {
  registry: PluginRegistry;
  emitEvent: (evt: PluginEvent) => void;
  /**
   * Workspace id → canonical root for `workspace.file.*` (protocol 11).
   * Returns null for an unknown workspace; the capability never accepts an
   * arbitrary directory as its root.
   */
  resolveWorkspaceRoot?: (workspaceId: string) => Promise<string | null> | string | null;
  /** Managed child processes (`subprocess.*`, protocol 12). */
  processes?: {
    spawn(pluginId: string, params: Record<string, unknown>): Promise<unknown>;
    write(pluginId: string, params: Record<string, unknown>): unknown;
    kill(pluginId: string, params: Record<string, unknown>): void;
    list(pluginId: string): unknown;
  };
  /** Window-aware resolver for the per-window browser engines. */
  browserRouter?: BrowserRouter;
  /** Screenshot-based planner for browser.walk (needs a configured VLM model). */
  vlmAnalyzer?: VlmAnalyzer;
  /** One-shot text completions for plugins (whole-page translation). */
  aiClient?: TextModelClient;
  /** Push a message to the renderer (used by chat.send). */
  sendToRenderer?: (channel: string, payload: unknown) => void;
  /** The conversation's permission mode (默认 / 完全访问), for dialog policy. */
  getPermissionMode?: (sessionId: string) => 'default' | 'full';
  /** Whether a TTS provider is ready; plugins get the error text when not. */
  voiceReady?: () => { ok: boolean; error?: string };
  /**
   * Called after a plugin write/delete lands. The host decides whether the
   * path is part of an agent's standing context and rebuilds the affected
   * live session — saving `.pi/SYSTEM.md` from the file viewer must apply to
   * the next turn, not wait for a new session.
   */
  onContextFileWrite?: (filePath: string) => void;
  /**
   * Persist a plugin-originated message in a conversation (assigned once the
   * chat service exists, like onContextFileWrite). The host owns the session
   * file; a plugin never writes it directly.
   */
  appendPluginMessage?: (
    sessionId: string,
    data: PluginMessageData,
  ) => Promise<{ entryId: string }>;
  /** Append a revision of a plugin message (ownership/merge in the chat service). */
  updatePluginMessage?: (
    sessionId: string,
    messageId: string,
    pluginId: string,
    patch: PluginMessagePatch,
  ) => Promise<{ entryId: string; revision: number }>;
  /** Append a tombstone revision for a plugin message. */
  removePluginMessage?: (
    sessionId: string,
    messageId: string,
    pluginId: string,
  ) => Promise<{ entryId: string; revision: number }>;
  /** Deliver a session-scoped signal to the window(s) showing that session. */
  sendToSession?: (sessionId: string, channel: string, payload: unknown) => void;
  /**
   * One conversation's transcript, for `changes.agent` (protocol 13). The
   * review surface moved from a host panel into the editor plugin, so a plugin
   * now needs the agent's edit history — but only summarised per file; the
   * messages themselves never cross the boundary.
   */
  sessionMessages?: (sessionId: string) => Promise<Message[]>;
  /** Working-tree diff for `changes.git` (protocol 13). */
  workspaceDiff?: (workspaceId: string) => Promise<GitDiffResult>;
  /** Git status / commit / push for `git.*` (protocol 15). */
  git?: HostGit;
  /** Logical panel-tab ledger (protocol 14). */
  panelTabs?: {
    setTabState(pluginId: string, params: Record<string, unknown>): { ok: boolean; revision?: number };
    listTabs(pluginId: string): unknown[];
  };
}

interface CapabilitySpec {
  /** Manifest permission required to invoke; omit for always-allowed. */
  permission?: string;
  handler: (ctx: { pluginId: string; dataDir: string; params: Record<string, unknown> }) => Promise<unknown> | unknown;
}

/** The declarative component vocabulary the chat card renderer understands. */
const DECLARATIVE_COMPONENTS = new Set([
  'Column',
  'Row',
  'Text',
  'Button',
  'Card',
  'Badge',
  'List',
  'Separator',
  'Spinner',
  'EmptyState',
  'Input',
  'Image',
  'KeyValue',
]);

const MAX_CARD_BYTES = 64 * 1024;
const MAX_CARD_DEPTH = 24;

/** New plugin messages allowed per plugin+conversation per minute. Updates do not count. */
const MAX_MESSAGE_POSTS_PER_MINUTE = 60;
const MESSAGE_POST_WINDOW_MS = 60_000;

/**
 * How much of a quoted passage a `chat.send` request card stores for display.
 * The full instruction still reaches the model through `agentText`; this is
 * only the excerpt the card shows, and a selection can be very long.
 */
const MAX_CHAT_SEND_QUOTE = 4000;

/**
 * Validate a plugin card tree before it enters a transcript: bounded size,
 * bounded depth, known components and well-formed event ids. A malformed tree
 * would fail far from the cause (deep in a renderer) and be persisted forever.
 */
function validateCardTree(value: unknown, method = 'messages.post'): asserts value is UiNode {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${method}: card must be a declarative UI node`);
  }
  let size = 0;
  try {
    size = Buffer.byteLength(JSON.stringify(value), 'utf-8');
  } catch {
    throw new Error(`${method}: card must be JSON-serializable`);
  }
  if (size > MAX_CARD_BYTES) {
    throw new Error(`${method}: card is too large (${size} bytes > ${MAX_CARD_BYTES})`);
  }

  const visit = (node: unknown, depth: number): void => {
    if (depth > MAX_CARD_DEPTH) throw new Error(`${method}: card is nested too deeply`);
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      throw new Error(`${method}: every card child must be a node`);
    }
    const n = node as { component?: unknown; children?: unknown; events?: unknown };
    if (typeof n.component !== 'string' || !DECLARATIVE_COMPONENTS.has(n.component)) {
      throw new Error(
        `${method}: unknown card component "${String(n.component)}" — see the declarative vocabulary`,
      );
    }
    if (n.children !== undefined) {
      if (!Array.isArray(n.children)) throw new Error(`${method}: card children must be an array`);
      for (const child of n.children) visit(child, depth + 1);
    }
    if (n.events !== undefined) {
      if (!n.events || typeof n.events !== 'object' || Array.isArray(n.events)) {
        throw new Error(`${method}: card events must be an object`);
      }
    }
  };
  visit(value, 0);
}

function pluginMessageStatus(
  value: unknown,
  method = 'messages.post',
): PluginMessageStatus | undefined {
  if (value === undefined) return undefined;
  if (
    value === 'info' ||
    value === 'success' ||
    value === 'warning' ||
    value === 'error' ||
    value === 'loading'
  ) {
    return value;
  }
  throw new Error(
    `${method}: status must be info, success, warning, error or loading`,
  );
}

const MAX_MESSAGE_FILES = 20;

/**
 * Validate files the message should render as file-attachment cards.
 *
 * Absolute paths only (a plugin backend's cwd is not the user's workspace),
 * and the file must exist. The host renders the card; the click goes through
 * the same filePreview chain as the file tree.
 */
function pluginMessageFiles(value: unknown, method = 'messages'): PluginMessageFile[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${method}: files must be an array`);
  if (value.length > MAX_MESSAGE_FILES) {
    throw new Error(`${method}: at most ${MAX_MESSAGE_FILES} files per message`);
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${method}: files[${index}] must be an object`);
    }
    const raw = entry as { path?: unknown; label?: unknown };
    const path = typeof raw.path === 'string' ? raw.path.trim() : '';
    if (!path) throw new Error(`${method}: files[${index}].path is required`);
    if (!isAbsolute(path)) throw new Error(`${method}: files[${index}].path must be absolute`);
    let info: ReturnType<typeof statSync> | null = null;
    try {
      info = statSync(path);
    } catch {
      /* reported below */
    }
    if (!info?.isFile()) {
      throw new Error(`${method}: files[${index}] is not an existing file: ${path}`);
    }
    return {
      path,
      ...(typeof raw.label === 'string' && raw.label.trim() ? { label: raw.label.trim() } : {}),
    };
  });
}

/**
 * Validate a request card's provenance line (`chat.send`): one short origin
 * the user can read, not a place to smuggle extra prompt text.
 */
function pluginMessageSource(
  value: unknown,
  method = 'chat.send',
): PluginMessageSource | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${method}: source must be an object`);
  }
  const raw = value as { label?: unknown; url?: unknown };
  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 200) : '';
  const url = typeof raw.url === 'string' ? raw.url.trim().slice(0, 2000) : '';
  if (!label && !url) return undefined;
  return { ...(label ? { label } : {}), ...(url ? { url } : {}) };
}

/**
 * Routes host.* capability calls from plugin backends, enforcing the
 * permissions declared in each plugin's manifest.
 */
export class CapabilityHub {
  private readonly registry: PluginRegistry;
  private readonly emitEvent: (evt: PluginEvent) => void;
  private readonly resolveWorkspaceRoot?: (
    workspaceId: string,
  ) => Promise<string | null> | string | null;
  private readonly processes?: CapabilityDeps['processes'];
  private readonly browserRouter?: BrowserRouter;
  private readonly vlmAnalyzer?: VlmAnalyzer;
  private readonly aiClient?: TextModelClient;
  private readonly sendToRenderer?: (channel: string, payload: unknown) => void;
  private readonly getPermissionMode?: (sessionId: string) => 'default' | 'full';
  private readonly voiceReady?: () => { ok: boolean; error?: string };
  private readonly onContextFileWrite?: (filePath: string) => void;
  private readonly appendPluginMessage?: (
    sessionId: string,
    data: PluginMessageData,
  ) => Promise<{ entryId: string }>;
  private readonly updatePluginMessage?: (
    sessionId: string,
    messageId: string,
    pluginId: string,
    patch: PluginMessagePatch,
  ) => Promise<{ entryId: string; revision: number }>;
  private readonly removePluginMessage?: (
    sessionId: string,
    messageId: string,
    pluginId: string,
  ) => Promise<{ entryId: string; revision: number }>;
  private readonly sendToSession?: (sessionId: string, channel: string, payload: unknown) => void;
  private readonly sessionMessages?: (sessionId: string) => Promise<Message[]>;
  private readonly git?: HostGit;
  private readonly workspaceDiff?: (workspaceId: string) => Promise<GitDiffResult>;
  private readonly panelTabs?: CapabilityDeps['panelTabs'];
  private readonly capabilities = new Map<string, CapabilitySpec>();
  /**
   * New-message timestamps per `${pluginId}:${sessionId}`, for the post rate
   * limit. Updates and removes do not append here — a plugin revising one
   * message must not be throttled as if it were spamming new ones.
   */
  private readonly messagePosts = new Map<string, number[]>();
  /**
   * In-flight `ai.complete` calls per plugin. Two is what the translation loop
   * uses; the cap keeps a buggy plugin from fanning out over one page.
   */
  private readonly aiInflight = new Map<string, number>();

  constructor(deps: CapabilityDeps) {
    this.registry = deps.registry;
    this.emitEvent = deps.emitEvent;
    this.resolveWorkspaceRoot = deps.resolveWorkspaceRoot;
    this.processes = deps.processes;
    this.browserRouter = deps.browserRouter;
    this.vlmAnalyzer = deps.vlmAnalyzer;
    this.aiClient = deps.aiClient;
    this.sendToRenderer = deps.sendToRenderer;
    this.getPermissionMode = deps.getPermissionMode;
    this.voiceReady = deps.voiceReady;
    this.onContextFileWrite = deps.onContextFileWrite;
    this.appendPluginMessage = deps.appendPluginMessage;
    this.updatePluginMessage = deps.updatePluginMessage;
    this.removePluginMessage = deps.removePluginMessage;
    this.sendToSession = deps.sendToSession;
    this.sessionMessages = deps.sessionMessages;
    this.workspaceDiff = deps.workspaceDiff;
    this.git = deps.git;
    this.panelTabs = deps.panelTabs;

    this.registerCapabilities();
  }

  private async workspaceRootFor(workspaceId: unknown): Promise<string> {
    if (typeof workspaceId !== 'string' || !workspaceId) {
      throw new Error('workspace.file: missing workspaceId');
    }
    const resolve = this.resolveWorkspaceRoot;
    if (!resolve) throw new Error('workspace.file: workspace resolution is not available');
    const root = await resolve(workspaceId);
    if (!root) throw new Error(`workspace.file: unknown workspace: ${workspaceId}`);
    return root;
  }

  private registerCapabilities(): void {
    // ── chat.send (always allowed, but attributed) ──
    // Deliberately unpermissioned: this is precisely what the user typing in
    // the composer does, and the plugin already runs with the user's
    // authority. The renderer owns the composer, so the message is relayed
    // there and sent through the same path as a keystroke — streaming, tool
    // calls and persistence behave identically. The plugin owns the input UI;
    // the host only provides the ability to reach the conversation.
    //
    // What a plugin does NOT get is the user's VOICE. The message is prefixed
    // with an attribution line before it reaches the conversation, so the
    // agent and the transcript can tell a plugin-sent message from a typed
    // one. Without this, a misbehaving plugin could inject instructions that
    // read as the user's own intent — the one trust boundary the rest of this
    // permissioned architecture cannot afford to leave open.
    //
    // It is also not the user's BUBBLE. The renderer delivers the turn as a
    // plugin message (pi custom_message) and the transcript shows a request
    // card: plugin icon and name, a short title, the passage it is about and
    // where that came from. `text` is the copy the user reads; `agentText` is
    // the instruction, prefixed with the attribution line for the model only.
    // Structured fields are optional — a plain one-liner still renders as a
    // plugin card instead of a fake user message.
    this.capabilities.set('chat.send', {
      handler: ({ pluginId, params }) => {
        const text = String(params.text ?? '').trim();
        const instruction =
          typeof params.agentText === 'string' ? params.agentText.trim() : '';
        if (!text && !instruction) {
          throw new Error('chat.send: text (or agentText) is required');
        }
        if (!this.sendToRenderer) throw new Error('chat.send: no renderer attached');
        // Whether the shell should pop a folded chat column open for this
        // request. Default true: most requests are answered in the
        // conversation. A plugin that renders the answer itself (the browser
        // selection popup) passes false so the request does not resize the
        // panel the user is reading.
        const openChat = params.openChat;
        if (openChat !== undefined && typeof openChat !== 'boolean') {
          throw new Error('chat.send: openChat must be a boolean');
        }
        const plugin = this.registry.get(pluginId);
        const name = plugin?.manifest.name ?? pluginId;

        const title = typeof params.title === 'string' ? params.title.trim().slice(0, 200) : '';
        const quote =
          typeof params.quote === 'string' ? params.quote.trim().slice(0, MAX_CHAT_SEND_QUOTE) : '';
        const source = pluginMessageSource(params.source);
        const card = params.card;
        if (card !== undefined) validateCardTree(card, 'chat.send');
        const status = pluginMessageStatus(params.status, 'chat.send');
        const files = pluginMessageFiles(params.files, 'chat.send');

        const data: PluginMessageData = {
          id: randomUUID(),
          pluginId,
          sessionId: typeof params.sessionId === 'string' ? params.sessionId.trim() : '',
          revision: 1,
          ...(text ? { text } : {}),
          agentText: `[插件消息 · 来自 ${name}（${pluginId}）]\n${instruction || text}`,
          ...(title ? { title } : {}),
          ...(quote ? { quote } : {}),
          ...(source ? { source } : {}),
          ...(card !== undefined ? { card: card as UiNode } : {}),
          ...(files?.length ? { files } : {}),
          ...(status ? { status } : {}),
          agentVisible: true,
          triggered: true,
          createdAt: Date.now(),
        };

        // `workspaceId` is routing, not content: the shell delivers the message
        // to the window showing that workspace. A scheduled job must reach the
        // conversation it was scheduled from, not whichever window is focused.
        const workspaceId =
          typeof params.workspaceId === 'string' && params.workspaceId ? params.workspaceId : undefined;
        this.sendToRenderer('pi:chat:send', {
          // A renderer that predates plugin request cards still sends this as a
          // typed turn — degraded, but the agent gets the attributed text.
          text: data.agentText,
          pluginMessage: data,
          pluginId,
          openChat: openChat !== false,
          ...(workspaceId ? { workspaceId } : {}),
        });
        return { ok: true, messageId: data.id };
      },
    });

    // ── ai.complete (permission: ai) ──
    // Whole-page translation needs many small independent model calls. Routing
    // them through the agent would cost a chat turn (and a tool-permission
    // gate) per batch, so plugins get a narrow one-shot completion instead.
    // The prompt cap and the per-plugin concurrency limit live here, not in the
    // caller: a plugin cannot spend more than the user grant implies.
    this.capabilities.set('ai.complete', {
      permission: 'ai',
      handler: async ({ pluginId, params }) => {
        if (!this.aiClient) throw new Error('ai.complete: 未配置模型');
        const inflight = this.aiInflight.get(pluginId) ?? 0;
        if (inflight >= 2) throw new Error('ai.complete: 并发请求过多（每个插件上限 2）');
        this.aiInflight.set(pluginId, inflight + 1);
        try {
          return await this.aiClient.complete({
            prompt: String(params.prompt ?? ''),
            system: params.system ? String(params.system) : undefined,
            maxTokens: typeof params.maxTokens === 'number' ? params.maxTokens : undefined,
            temperature: typeof params.temperature === 'number' ? params.temperature : undefined,
            timeoutMs: typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined,
          });
        } finally {
          const left = (this.aiInflight.get(pluginId) ?? 1) - 1;
          if (left <= 0) this.aiInflight.delete(pluginId);
          else this.aiInflight.set(pluginId, left);
        }
      },
    });

    // ── voice.speak / voice.stop (permission: voice) ──
    // Audio playback lives in the shell renderer, so the capability only
    // relays the request there. Plugins cannot stream their own audio into the
    // player; text is capped like the composer path.
    this.capabilities.set('voice.speak', {
      permission: 'voice',
      handler: ({ pluginId, params }) => {
        const raw = String(params.text ?? '');
        const text = raw.trim().slice(0, 8000);
        if (!text) throw new Error('voice.speak: text is required');
        const ready = this.voiceReady?.() ?? { ok: true };
        if (!ready.ok) throw new Error(ready.error ?? '语音合成未配置');
        if (!this.sendToRenderer) throw new Error('voice.speak: no renderer attached');
        this.sendToRenderer('pi:voice:speak', {
          text,
          key: `plugin:${pluginId}`,
          toggle: params.toggle !== false,
          pluginId,
        });
        return { ok: true };
      },
    });

    this.capabilities.set('voice.stop', {
      permission: 'voice',
      handler: () => {
        if (!this.sendToRenderer) throw new Error('voice.stop: no renderer attached');
        this.sendToRenderer('pi:voice:stop', {});
        return { ok: true };
      },
    });

    // ── app.info (always allowed) ──
    this.capabilities.set('app.info', {
      handler: ({ pluginId }) => ({
        pluginId,
        apiVersion: PLUGIN_PROTOCOL_VERSION,
        appVersion: app.getVersion(),
        platform: process.platform,
        /** Let a plugin degrade when a host in range has a feature off. */
        features: [
          'editorContribution',
          'workspaceFiles',
          'fileChanged',
          'beforeClose',
          'panelTabState',
          'tabLifecycle',
          'tabContext',
          'managedSubprocess',
          'reviewChanges',
        ],
      }),
    });

    // ── storage.* (permission: storage) ──
    this.capabilities.set('storage.get', {
      permission: 'storage',
      handler: ({ dataDir, params }) => this.readStorage(dataDir)[String(params.key)],
    });
    this.capabilities.set('storage.set', {
      permission: 'storage',
      handler: ({ dataDir, params }) => {
        const store = this.readStorage(dataDir);
        store[String(params.key)] = params.value;
        this.writeStorage(dataDir, store);
        return { ok: true };
      },
    });
    this.capabilities.set('storage.delete', {
      permission: 'storage',
      handler: ({ dataDir, params }) => {
        const store = this.readStorage(dataDir);
        delete store[String(params.key)];
        this.writeStorage(dataDir, store);
        return { ok: true };
      },
    });

    // ── notify.show (permission: notify) ──
    this.capabilities.set('notify.show', {
      permission: 'notify',
      handler: ({ params }) => {
        const title = String(params.title ?? '插件通知');
        const body = String(params.body ?? '');
        if (Notification.isSupported()) {
          new Notification({ title, body }).show();
        }
        return { ok: true };
      },
    });

    // ── messages.post (permission: messages) ──
    // A plugin-originated message in a conversation timeline. Persisted as a
    // pi `custom` entry: part of the transcript, never sent to the model. The
    // plugin must name the conversation — "current session" is ambiguous in a
    // process-global backend with several windows.
    this.capabilities.set('messages.post', {
      permission: 'messages',
      handler: async ({ pluginId, params }) => {
        if (!this.appendPluginMessage) {
          throw new Error('messages.post: the host has no conversation store attached yet');
        }
        const sessionId = String(params.sessionId ?? '').trim();
        if (!sessionId) throw new Error('messages.post: sessionId is required');
        const text = typeof params.text === 'string' ? params.text : undefined;
        const card = params.card;
        const files = pluginMessageFiles(params.files);
        if (!text && !card && !files?.length) {
          throw new Error('messages.post: text, card or files is required');
        }
        if (card !== undefined) validateCardTree(card);
        const status = pluginMessageStatus(params.status);
        if (
          params.agentVisible !== undefined &&
          typeof params.agentVisible !== 'boolean'
        ) {
          throw new Error('messages.post: agentVisible must be a boolean');
        }
        const agentVisible = params.agentVisible === true;

        const rateKey = `${pluginId}:${sessionId}`;
        const now = Date.now();
        const recent = (this.messagePosts.get(rateKey) ?? []).filter(
          (at) => now - at < MESSAGE_POST_WINDOW_MS,
        );
        if (recent.length >= MAX_MESSAGE_POSTS_PER_MINUTE) {
          throw new Error(
            `messages.post: rate limit exceeded (${MAX_MESSAGE_POSTS_PER_MINUTE}/min in this conversation)`,
          );
        }
        recent.push(now);
        this.messagePosts.set(rateKey, recent);

        const data: PluginMessageData = {
          id: randomUUID(),
          pluginId,
          sessionId,
          revision: 1,
          ...(card !== undefined ? { card: card as UiNode } : {}),
          ...(text ? { text } : {}),
          ...(files?.length ? { files } : {}),
          ...(status ? { status } : {}),
          ...(agentVisible ? { agentVisible: true } : {}),
          createdAt: Date.now(),
        };

        const { entryId } = await this.appendPluginMessage(sessionId, data);
        // The renderer reloads the conversation from the transcript; this is
        // just "something changed", not a second source of truth.
        this.sendToSession?.(sessionId, 'pi:plugin:message', { sessionId });
        return { messageId: data.id, entryId };
      },
    });

    // ── messages.update / messages.remove (permission: messages) ──
    // Append a new revision (or a tombstone) of a message this plugin already
    // posted. Omitted patch fields keep their value; `card: null` / `text: ''`
    // clear them. Ownership is verified by the chat service, which can see the
    // stored data.
    this.capabilities.set('messages.update', {
      permission: 'messages',
      handler: async ({ pluginId, params }) => {
        if (!this.updatePluginMessage) {
          throw new Error('messages.update: the host has no conversation store attached yet');
        }
        const sessionId = String(params.sessionId ?? '').trim();
        const messageId = String(params.messageId ?? '').trim();
        if (!sessionId) throw new Error('messages.update: sessionId is required');
        if (!messageId) throw new Error('messages.update: messageId is required');

        const patch: PluginMessagePatch = {};
        if (Object.prototype.hasOwnProperty.call(params, 'card')) {
          if (params.card === null) patch.card = null;
          else {
            validateCardTree(params.card);
            patch.card = params.card;
          }
        }
        if (Object.prototype.hasOwnProperty.call(params, 'text')) {
          if (typeof params.text !== 'string') throw new Error('messages.update: text must be a string');
          patch.text = params.text;
        }
        if (Object.prototype.hasOwnProperty.call(params, 'status')) {
          patch.status = params.status === null ? undefined : pluginMessageStatus(params.status);
        }
        if (Object.prototype.hasOwnProperty.call(params, 'files')) {
          patch.files = params.files === null ? null : (pluginMessageFiles(params.files) ?? []);
        }
        if (Object.prototype.hasOwnProperty.call(params, 'agentVisible')) {
          if (typeof params.agentVisible !== 'boolean') {
            throw new Error('messages.update: agentVisible must be a boolean');
          }
          patch.agentVisible = params.agentVisible;
        }
        if (Object.keys(patch).length === 0) {
          throw new Error('messages.update: nothing to update (card, text, status, files or agentVisible)');
        }

        const updated = await this.updatePluginMessage(sessionId, messageId, pluginId, patch);
        this.sendToSession?.(sessionId, 'pi:plugin:message', { sessionId });
        return { messageId, ...updated };
      },
    });

    this.capabilities.set('messages.remove', {
      permission: 'messages',
      handler: async ({ pluginId, params }) => {
        if (!this.removePluginMessage) {
          throw new Error('messages.remove: the host has no conversation store attached yet');
        }
        const sessionId = String(params.sessionId ?? '').trim();
        const messageId = String(params.messageId ?? '').trim();
        if (!sessionId) throw new Error('messages.remove: sessionId is required');
        if (!messageId) throw new Error('messages.remove: messageId is required');
        const removed = await this.removePluginMessage(sessionId, messageId, pluginId);
        this.sendToSession?.(sessionId, 'pi:plugin:message', { sessionId });
        return { messageId, ...removed };
      },
    });

    // ── panel.setStatus (requires contributing the panel) ──
    this.capabilities.set('panel.setStatus', {
      handler: ({ pluginId, params }) => {
        const plugin = this.registry.get(pluginId);
        const panels = plugin?.manifest.contributes?.panels ?? [];
        const panelId = params.panelId ? String(params.panelId) : panels[0]?.id;
        if (!panelId || !panels.some((p: { id: string }) => p.id === panelId)) {
          throw new Error(`plugin "${pluginId}" does not contribute panel "${panelId}"`);
        }
        const status: PluginPanelStatus = {
          pluginId,
          panelId,
          badge: params.badge as number | string | undefined,
          activity: params.activity as PluginPanelStatus['activity'],
          detail: params.detail ? String(params.detail) : undefined,
        };
        this.emitEvent({ type: 'status', status });
        return { ok: true };
      },
    });

    // ── panel.open (requires contributing the panel) ──
    // focus=false (default) follows the no-focus-steal principle: the rail
    // shows a pending badge and the active panel is NOT switched.
    this.capabilities.set('panel.open', {
      handler: ({ pluginId, params }) => {
        const plugin = this.registry.get(pluginId);
        const panels = plugin?.manifest.contributes?.panels ?? [];
        const panelId = params.panelId ? String(params.panelId) : panels[0]?.id;
        if (!panelId || !panels.some((p: { id: string }) => p.id === panelId)) {
          throw new Error(`plugin "${pluginId}" does not contribute panel "${panelId}"`);
        }
        const focus = params.focus === true;
        const split = params.split === true;
        // `params` ride the open (the viewer pane's `{ file }`) and merge into
        // the tab's restore token.
        const openParams =
          params.params && typeof params.params === 'object' && !Array.isArray(params.params)
            ? (params.params as Record<string, unknown>)
            : undefined;
        // Stable document identity (canonical URL / absolute path). The shell
        // focuses an open tab with the same identity instead of duplicating it.
        const identity =
          typeof params.identity === 'string' && params.identity.trim()
            ? params.identity.trim()
            : undefined;
        this.emitEvent({
          type: 'panel-open',
          pluginId,
          panelId,
          focus,
          params: openParams,
          identity,
          ...(split ? { split: true } : {}),
        });
        return { ok: true, panelId, focus };
      },
    });

    // ── panel.close (requires contributing the panel) ──
    // The closing counterpart of panel.open: a plugin collapsing its own
    // split pane (the viewer's 取消拆分) has no other way back.
    this.capabilities.set('panel.close', {
      handler: ({ pluginId, params }) => {
        const plugin = this.registry.get(pluginId);
        const panels = plugin?.manifest.contributes?.panels ?? [];
        const panelId = params.panelId ? String(params.panelId) : panels[0]?.id;
        if (!panelId || !panels.some((p: { id: string }) => p.id === panelId)) {
          throw new Error(`plugin "${pluginId}" does not contribute panel "${panelId}"`);
        }
        const tabId = params.tabId ? String(params.tabId) : undefined;
        if (tabId) {
          // A plugin may only close tabs of its own panels. The tab key is the
          // panel entry id, optionally suffixed with `##<instance>`.
          const prefix = `plugin:${pluginId}:${panelId}`;
          if (tabId !== prefix && !tabId.startsWith(`${prefix}##`)) {
            throw new Error(`panel.close: "${tabId}" is not a tab of "${prefix}"`);
          }
        }
        this.emitEvent({ type: 'panel-close', pluginId, panelId, tabId });
        return { ok: true, panelId, tabId };
      },
    });

    // ── panel.updateTab (requires contributing the panel) ──
    // A panel can change its own host tab's label/params — the viewer's file
    // tree opens a document inside an already-empty tab, the browser's page
    // title changes on navigation. Main only relays; the shell owns the state.
    this.capabilities.set('panel.updateTab', {
      handler: ({ pluginId, params }) => {
        const plugin = this.registry.get(pluginId);
        const panels = plugin?.manifest.contributes?.panels ?? [];
        const tabId = params.tabId ? String(params.tabId) : '';
        if (!tabId) throw new Error('panel.updateTab needs a tabId');
        const panelId = params.panelId ? String(params.panelId) : undefined;
        if (panelId && !panels.some((p: { id: string }) => p.id === panelId)) {
          throw new Error(`plugin "${pluginId}" does not contribute panel "${panelId}"`);
        }
        const prefix = panelId ? `plugin:${pluginId}:${panelId}` : `plugin:${pluginId}:`;
        if (!tabId.startsWith(prefix)) {
          throw new Error(`panel.updateTab: "${tabId}" does not belong to plugin "${pluginId}"`);
        }
        // null clears the override, a non-empty string sets it, '' means "no
        // title yet" and is ignored — a fresh backend must not wipe the label
        // the tab was restored with before it has read the page.
        const title =
          params.title === null
            ? null
            : typeof params.title === 'string'
              ? params.title
              : undefined;
        const openParams =
          params.params && typeof params.params === 'object' && !Array.isArray(params.params)
            ? (params.params as Record<string, unknown>)
            : undefined;
        // Params merge by default; a plugin that means "this tab is now empty"
        // opts into a replace.
        const replaceParams = params.replaceParams === true;
        const identity =
          params.identity === null
            ? null
            : typeof params.identity === 'string' && params.identity.trim()
              ? params.identity.trim()
              : undefined;
        this.emitEvent({
          type: 'tab-update',
          pluginId,
          tabId,
          title,
          params: openParams,
          ...(openParams !== undefined ? { replaceParams } : {}),
          ...(identity !== undefined ? { identity } : {}),
        });
        return { ok: true, tabId };
      },
    });

    // ── panel.focusTab (requires contributing the panel) ──
    // Focus a host tab by its key. Distinct from panel.open: the tab is
    // already open and its params may not identify it (a browser favorites
    // tab keeps `{}` until its first navigation).
    this.capabilities.set('panel.focusTab', {
      handler: ({ pluginId, params }) => {
        const tabId = params.tabId ? String(params.tabId) : '';
        if (!tabId) throw new Error('panel.focusTab needs a tabId');
        if (!tabId.startsWith(`plugin:${pluginId}:`)) {
          throw new Error(`panel.focusTab: "${tabId}" does not belong to plugin "${pluginId}"`);
        }
        const focus = params.focus !== false;
        const split = params.split === true;
        this.emitEvent({ type: 'tab-focus', pluginId, tabId, focus, ...(split ? { split: true } : {}) });
        return { ok: true, tabId };
      },
    });

    // ── dialog.openFile / dialog.saveFile (always allowed) ──
    //
    // Deliberately unpermissioned, for the same reason `chat.send` is: the user
    // is the one who answers. A plugin cannot name a path — it can only put a
    // native picker in front of the user and receive what the user picks, which
    // is exactly the authorization. There is nothing here for a manifest to
    // pre-approve.
    //
    // Without this, a plugin had no way at all to ask for a path: the panel-side
    // shim (`com.pi.files/src/ui/docx/desktop-shim.ts`) has always called
    // `file.pickOpenPath` / `file.pickSavePath`, and the plugin backend answered
    // `unknown ui request` — so "open" and "save as" silently did nothing.
    this.capabilities.set('dialog.openFile', {
      handler: async ({ params }) => {
        // `directory: true` is the folder picker. It is the same authorization
        // shape as the file picker — the user answers a native dialog — and
        // plugins need it for exports ("choose where to put these pages").
        const options: OpenDialogOptions = {
          properties:
            params.directory === true
              ? ['openDirectory', 'createDirectory']
              : params.multi === true
                ? ['openFile', 'multiSelections']
                : ['openFile'],
          ...(typeof params.title === 'string' ? { title: params.title.slice(0, 120) } : {}),
          ...(sanitizeFilters(params.filters) ? { filters: sanitizeFilters(params.filters) } : {}),
        };
        const window = dialogParentWindow();
        const result = window
          ? await dialog.showOpenDialog(window, options)
          : await dialog.showOpenDialog(options);
        return {
          canceled: result.canceled,
          path: result.canceled ? null : (result.filePaths[0] ?? null),
          paths: result.canceled ? [] : result.filePaths,
        };
      },
    });
    this.capabilities.set('dialog.saveFile', {
      handler: async ({ params }) => {
        const defaultName =
          typeof params.defaultName === 'string' ? params.defaultName.slice(0, 200) : '';
        const options: SaveDialogOptions = {
          ...(typeof params.title === 'string' ? { title: params.title.slice(0, 120) } : {}),
          ...(defaultName ? { defaultPath: defaultName } : {}),
          ...(typeof params.defaultPath === 'string'
            ? { defaultPath: params.defaultPath.slice(0, 1000) }
            : {}),
          ...(sanitizeFilters(params.filters) ? { filters: sanitizeFilters(params.filters) } : {}),
        };
        const window = dialogParentWindow();
        const result = window
          ? await dialog.showSaveDialog(window, options)
          : await dialog.showSaveDialog(options);
        return { canceled: result.canceled, path: result.canceled ? null : (result.filePath ?? null) };
      },
    });

    // ── filesystem.read (permission: filesystem) ──
    this.capabilities.set('filesystem.read', {
      permission: 'filesystem',
      handler: ({ params }) => {
        const path = String(params.path ?? '');
        if (!path) throw new Error('missing path');
        if (!existsSync(path)) throw new Error(`file not found: ${path}`);
        const ext = path.toLowerCase().split('.').pop() ?? '';
        if (ext === 'docx' || ext === 'xlsx' || ext === 'pptx') {
          throw new Error(`office file (${ext}) — use office.read instead`);
        }
        const size = (() => {
          try { return statSync(path).size; } catch { return 0; }
        })();
        if (size > 2 * 1024 * 1024) throw new Error('file too large (>2MB) for filesystem.read');
        return { path, content: readFileSync(path, 'utf-8'), size };
      },
    });

    // ── filesystem.write (permission: filesystem) — plugin write-back with
    // conflict detection: an expectedMtime older than the on-disk mtime means
    // the file changed since the plugin last read it; refuse to clobber. ──
    this.capabilities.set('filesystem.write', {
      permission: 'filesystem',
      handler: ({ params }) => {
        const path = String(params.path ?? '');
        if (!path) throw new Error('missing path');
        const expectedMtime = typeof params.expectedMtime === 'number' ? params.expectedMtime : undefined;
        // Binary write: contentB64 (base64) — zip-based formats (docx/xlsx/
        // pptx) must not round-trip through utf-8 strings.
        const content =
          typeof params.contentB64 === 'string'
            ? Buffer.from(params.contentB64, 'base64')
            : String(params.content ?? '');
        const written = writeFileWithMtimeGuard(path, content, expectedMtime);
        // No-op for ordinary files; rebuilds a live session when this was one
        // of its prompt/context files.
        this.onContextFileWrite?.(path);
        return written;
      },
    });

    // ── filesystem.delete (permission: filesystem) ──
    // Same conflict check as write: refusing to delete a file that changed
    // underneath the caller is the whole point of passing the expected mtime.
    this.capabilities.set('filesystem.delete', {
      permission: 'filesystem',
      handler: ({ params }) => {
        const path = String(params.path ?? '');
        const deleted = deleteFileWithMtimeGuard(
          path,
          typeof params.expectedMtime === 'number' ? params.expectedMtime : undefined,
        );
        this.onContextFileWrite?.(path);
        return deleted;
      },
    });

    // ── office.read (permission: filesystem) — text-level office extraction ──
    this.capabilities.set('office.read', {
      permission: 'filesystem',
      handler: ({ params }) => {
        const path = String(params.path ?? '');
        if (!path) throw new Error('missing path');
        if (!existsSync(path)) throw new Error(`file not found: ${path}`);
        const size = (() => {
          try { return statSync(path).size; } catch { return 0; }
        })();
        if (size > 20 * 1024 * 1024) throw new Error('file too large (>20MB)');
        const result = extractOfficeText(path, readFileSync(path));
        return { path, size, type: result.type, text: result.text, meta: result.meta };
      },
    });

    // ── workspace.file.* (permission: workspace.files) — the editor's file
    // API. Unlike filesystem.*, every path is confined to a real workspace. ──
    this.capabilities.set('workspace.file.read', {
      permission: 'workspace.files',
      handler: async ({ params }) => {
        const root = await this.workspaceRootFor(params.workspaceId);
        return readWorkspaceFile(root, {
          workspaceId: String(params.workspaceId),
          path: String(params.path ?? ''),
          maxBytes: typeof params.maxBytes === 'number' ? params.maxBytes : undefined,
        });
      },
    });
    this.capabilities.set('workspace.file.write', {
      permission: 'workspace.files',
      handler: async ({ params }) => {
        const root = await this.workspaceRootFor(params.workspaceId);
        const source =
          params.source === 'editor' || params.source === 'rename' ? params.source : 'plugin';
        return writeWorkspaceFile(root, {
          workspaceId: String(params.workspaceId),
          path: String(params.path ?? ''),
          content: String(params.content ?? ''),
          expectedMtime:
            typeof params.expectedMtime === 'number' ? params.expectedMtime : undefined,
          source,
        });
      },
    });
    this.capabilities.set('workspace.file.stat', {
      permission: 'workspace.files',
      handler: async ({ params }) => {
        const root = await this.workspaceRootFor(params.workspaceId);
        return statWorkspaceFile(root, {
          workspaceId: String(params.workspaceId),
          path: String(params.path ?? ''),
        });
      },
    });
    this.capabilities.set('workspace.dir.list', {
      permission: 'workspace.files',
      handler: async ({ params }) => {
        const root = await this.workspaceRootFor(params.workspaceId);
        return listWorkspaceDir(root, {
          workspaceId: String(params.workspaceId),
          path: typeof params.path === 'string' ? params.path : '',
        });
      },
    });
    this.capabilities.set('workspace.file.delete', {
      permission: 'workspace.files',
      handler: async ({ params }) => {
        const root = await this.workspaceRootFor(params.workspaceId);
        return deleteWorkspaceFile(root, {
          workspaceId: String(params.workspaceId),
          path: String(params.path ?? ''),
          expectedMtime:
            typeof params.expectedMtime === 'number' ? params.expectedMtime : undefined,
        });
      },
    });

    // ── workspace.file.open (protocol 15) — hand a file to the host's open
    // routing. Unpermissioned: the plugin learns nothing about the file, the
    // user sees it in whichever editor/viewer claims it. Still confined to the
    // workspace so a plugin cannot pop arbitrary paths in front of the user. ──
    this.capabilities.set('workspace.file.open', {
      handler: async ({ pluginId, params }) => {
        const root = await this.workspaceRootFor(params.workspaceId);
        const path = assertInsideWorkspace(root, String(params.path ?? ''));
        const line =
          typeof params.line === 'number' && params.line > 0 ? Math.floor(params.line) : undefined;
        this.emitEvent({ type: 'file-open', pluginId, path, ...(line ? { line } : {}) });
        return { ok: true, path };
      },
    });

    // ── changes.show (protocol 15) — open the 改动 panel, whichever plugin
    // contributes it. Navigation only, so no permission; the renderer explains
    // itself when no plugin provides the panel. ──
    this.capabilities.set('changes.show', {
      handler: ({ pluginId, params }) => {
        const file = typeof params.file === 'string' && params.file ? params.file : undefined;
        this.emitEvent({ type: 'changes-open', pluginId, ...(file ? { file } : {}) });
        return { ok: true };
      },
    });

    // ── changes.* (permission: workspace.changes, protocol 13) — the review
    // surface. The agent-edit history and its revertability live in main; a
    // plugin that contributes a 改动 panel renders them but never sees the
    // transcript. `changes.revert` publishes `file.changed` exactly like the
    // host IPC does, so open editor buffers update on both paths. ──
    this.capabilities.set('changes.agent', {
      permission: 'workspace.changes',
      handler: async ({ params }) => {
        const sessionId = String(params.sessionId ?? '');
        if (!sessionId) throw new Error('changes.agent: missing sessionId');
        if (!this.sessionMessages) {
          throw new Error('changes.agent: session access is not available');
        }
        const messages = await this.sessionMessages(sessionId);
        const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
        const root =
          workspaceId && this.resolveWorkspaceRoot ? await this.resolveWorkspaceRoot(workspaceId) : null;
        // `root` travels along so the page can resolve a git-baseline path to
        // an absolute one for "open in editor" without a second capability.
        return { files: collectAgentChanges(messages, root), root };
      },
    });
    this.capabilities.set('changes.checkpoints', {
      permission: 'workspace.changes',
      handler: ({ params }) => {
        const sessionId = String(params.sessionId ?? '');
        if (!sessionId) throw new Error('changes.checkpoints: missing sessionId');
        return { entries: listSessionCheckpoints(sessionId) };
      },
    });
    this.capabilities.set('changes.git', {
      permission: 'workspace.changes',
      handler: async ({ params }) => {
        const workspaceId = String(params.workspaceId ?? '');
        if (!workspaceId) throw new Error('changes.git: missing workspaceId');
        if (!this.workspaceDiff) throw new Error('changes.git: git is not available');
        const result = await this.workspaceDiff(workspaceId);
        const root = this.resolveWorkspaceRoot ? await this.resolveWorkspaceRoot(workspaceId) : null;
        return { ...result, root };
      },
    });
    // ── Git (protocol 15). Status is read-only like the diffs; committing and
    // pushing write to the repository and the remote, so they need their own
    // permission. The host never force-pushes. ──
    const gitWorkspace = (method: string, params: Record<string, unknown>): string => {
      const workspaceId = String(params.workspaceId ?? '');
      if (!workspaceId) throw new Error(`${method}: missing workspaceId`);
      if (!this.git) throw new Error(`${method}: git is not available`);
      return workspaceId;
    };
    this.capabilities.set('git.status', {
      permission: 'workspace.changes',
      handler: ({ params }) => this.git!.status(gitWorkspace('git.status', params)),
    });
    this.capabilities.set('git.commit', {
      permission: 'workspace.git',
      handler: ({ params }) => {
        const workspaceId = gitWorkspace('git.commit', params);
        if (typeof params.message !== 'string') throw new Error('git.commit: message must be a string');
        return this.git!.commit(workspaceId, params.message);
      },
    });
    this.capabilities.set('git.push', {
      permission: 'workspace.git',
      handler: ({ params }) => this.git!.push(gitWorkspace('git.push', params)),
    });
    this.capabilities.set('git.pull', {
      permission: 'workspace.git',
      handler: ({ params }) => this.git!.pull(gitWorkspace('git.pull', params)),
    });
    this.capabilities.set('git.log', {
      permission: 'workspace.changes',
      handler: ({ params }) =>
        this.git!.log(
          gitWorkspace('git.log', params),
          typeof params.limit === 'number' ? params.limit : undefined,
        ),
    });
    this.capabilities.set('git.branches', {
      permission: 'workspace.changes',
      handler: ({ params }) => this.git!.branches(gitWorkspace('git.branches', params)),
    });
    this.capabilities.set('git.switch', {
      permission: 'workspace.git',
      handler: ({ params }) => {
        const workspaceId = gitWorkspace('git.switch', params);
        const branch = typeof params.branch === 'string' ? params.branch : undefined;
        const remote = typeof params.remote === 'string' ? params.remote : undefined;
        if (!branch && !remote) throw new Error('git.switch: missing branch');
        return this.git!.switchBranch(workspaceId, { branch, remote, create: params.create === true });
      },
    });
    this.capabilities.set('changes.revert', {
      permission: 'workspace.changes',
      handler: ({ params }) => {
        const sessionId = String(params.sessionId ?? '');
        const callId = String(params.callId ?? '');
        if (!sessionId || !callId) throw new Error('changes.revert: missing sessionId/callId');
        return revertSessionCheckpoint(sessionId, callId, params.force === true);
      },
    });

    // ── Review state (permission: workspace.changes, protocol 15) — the
    // keep/undo model: a file is pending while it differs from its baseline
    // (pre-agent content, or what the user last kept). ──
    this.capabilities.set('changes.pending', {
      permission: 'workspace.changes',
      handler: ({ params }) => {
        const sessionId = String(params.sessionId ?? '');
        if (!sessionId) throw new Error('changes.pending: missing sessionId');
        return { files: listSessionPendingChanges(sessionId) };
      },
    });
    this.capabilities.set('changes.keepFile', {
      permission: 'workspace.changes',
      handler: ({ params }) => {
        const sessionId = String(params.sessionId ?? '');
        const path = String(params.path ?? '');
        if (!sessionId || !path) throw new Error('changes.keepFile: missing sessionId/path');
        return keepSessionFileCurrent(sessionId, path);
      },
    });
    this.capabilities.set('changes.setBaseline', {
      permission: 'workspace.changes',
      handler: ({ params }) => {
        const sessionId = String(params.sessionId ?? '');
        const path = String(params.path ?? '');
        if (!sessionId || !path) throw new Error('changes.setBaseline: missing sessionId/path');
        if (typeof params.content !== 'string' && params.content !== null) {
          throw new Error('changes.setBaseline: content must be a string or null');
        }
        const content = params.content as string | null;
        return keepSessionFile(sessionId, path, content);
      },
    });
    this.capabilities.set('changes.undoFile', {
      permission: 'workspace.changes',
      handler: ({ params }) => {
        const sessionId = String(params.sessionId ?? '');
        const path = String(params.path ?? '');
        if (!sessionId || !path) throw new Error('changes.undoFile: missing sessionId/path');
        return undoSessionFile(sessionId, path);
      },
    });

    // ── panel.setTabState (protocol 11) — pin a dirty editor buffer ──
    this.capabilities.set('panel.setTabState', {
      handler: ({ pluginId, params }) => {
        const panelId = String(params.panelId ?? '');
        const tabId = String(params.tabId ?? '');
        if (!panelId || !tabId) throw new Error('panel.setTabState: missing panelId/tabId');
        const prefix = `plugin:${pluginId}:${panelId}`;
        if (tabId !== prefix && !tabId.startsWith(`${prefix}##`)) {
          throw new Error("panel.setTabState: not one of this plugin's tabs");
        }
        const keepAlive =
          params.keepAlive === 'always' ||
          params.keepAlive === 'lru' ||
          params.keepAlive === 'never'
            ? params.keepAlive
            : null;
        this.emitEvent({ type: 'tab-state', pluginId, tabId, keepAlive });
        return { ok: true };
      },
    });

    // ── panel.setState (protocol 14) — publish model-visible tab state ──
    this.capabilities.set('panel.setState', {
      handler: ({ pluginId, params }) => {
        if (!this.panelTabs) throw new Error('panel.setState: panel tab ledger is unavailable');
        if (!params.tabId) throw new Error('panel.setState: tabId is required');
        const panelId = params.panelId ? String(params.panelId) : undefined;
        if (panelId) {
          const plugin = this.registry.get(pluginId);
          const panels = plugin?.manifest.contributes?.panels ?? [];
          if (!panels.some((p: { id: string }) => p.id === panelId)) {
            throw new Error(`plugin "${pluginId}" does not contribute panel "${panelId}"`);
          }
        }
        return this.panelTabs.setTabState(pluginId, params);
      },
    });

    // ── panel.listTabs (protocol 14) — this plugin's open logical tabs ──
    this.capabilities.set('panel.listTabs', {
      handler: ({ pluginId, params }) => {
        if (!this.panelTabs) return [];
        const tabs = this.panelTabs.listTabs(pluginId) as Array<{ panelId?: string }>;
        const panelId = params.panelId ? String(params.panelId) : undefined;
        if (!panelId) return tabs;
        return tabs.filter((tab) => tab.panelId === `plugin:${pluginId}:${panelId}` || tab.panelId === panelId);
      },
    });

    // ── subprocess.* (permission: subprocess) — only manifest-declared
    // processes, supervised by the host; output/exit go back as host events. ──
    const requireProcesses = () => {
      if (!this.processes) throw new Error('subprocess: process management is unavailable');
      return this.processes;
    };
    this.capabilities.set('subprocess.spawn', {
      permission: 'subprocess',
      handler: ({ pluginId, params }) => requireProcesses().spawn(pluginId, params),
    });
    this.capabilities.set('subprocess.write', {
      permission: 'subprocess',
      handler: ({ pluginId, params }) => requireProcesses().write(pluginId, params),
    });
    this.capabilities.set('subprocess.kill', {
      permission: 'subprocess',
      handler: ({ pluginId, params }) => {
        requireProcesses().kill(pluginId, params);
        return { ok: true };
      },
    });
    this.capabilities.set('subprocess.list', {
      permission: 'subprocess',
      handler: ({ pluginId }) => requireProcesses().list(pluginId),
    });

    // ── network.fetch (permission: network:<host-pattern>) ──
    // Connector egress channel: every call is checked against the host
    // patterns the plugin declared in its manifest.
    this.capabilities.set('network.fetch', {
      handler: async ({ pluginId, params }) => {
        const plugin = this.registry.get(pluginId);
        const url = String(params.url ?? '');
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new Error(`invalid url: ${url}`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`unsupported protocol: ${parsed.protocol}`);
        }
        const granted = (plugin?.manifest.permissions ?? [])
          .filter((p) => p.startsWith('network:'))
          .map((p) => p.slice('network:'.length))
          .some((pattern) => hostMatches(parsed.hostname, pattern));
        if (!granted) {
          throw new Error(
            `network access to "${parsed.hostname}" not granted — declare "network:${parsed.hostname}" in the manifest`,
          );
        }
        const init: RequestInit = { method: String(params.method ?? 'GET').toUpperCase() };
        if (params.headers && typeof params.headers === 'object') init.headers = params.headers as Record<string, string>;
        if (params.body != null) init.body = String(params.body);
        const res = await net.fetch(url, init);
        const text = await res.text();
        if (text.length > 2 * 1024 * 1024) throw new Error('response too large (>2MB)');
        return { ok: res.ok, status: res.status, body: text };
      },
    });

    // ── browser.* (permission: browser) — host-owned BrowserManager ──
    // Page-level calls take an optional `tabId` (default: the manager's
    // active tab — the backend resolves the conversation's focused tab and
    // passes it explicitly). The four tab-management capabilities are the
    // ones that need the CONVERSATION: the bucket mapping lives in the host.
    const tabIdOf = (params: Record<string, unknown>): string | undefined =>
      typeof params.tabId === 'string' && params.tabId ? params.tabId : undefined;
    const targetOf = (params: Record<string, unknown>): BrowserTarget => {
      const target = this.browserRouter?.resolve(params ?? {});
      if (!target) throw new Error('browser capability unavailable (no window)');
      return target;
    };
    // Only the two CDP-bound operations still go through bm(): file upload
    // (Chromium's file-chooser interception) and full-page screenshots
    // (captureBeyondViewport). Everything else — evaluation, snapshots,
    // clicks, fills, frames, viewport screenshots — runs on Electron's native
    // APIs and never attaches a debugger (see BrowserManager.exec et al).
    // `reason` still names the caller in the display-tab warning.
    const bm = async (params: Record<string, unknown> = {}, reason?: string) => {
      const { manager } = targetOf(params);
      const tabId = tabIdOf(params);
      // Attach to the tab THIS call operates on. The old
      // `connect(undefined)` attached to the manager's active tab even when
      // the caller named a different one — which put a debugger on whatever
      // page the user was looking at (usually the visible tab) while
      // automation worked elsewhere. Anti-bot pages (zhipin.com) treat that
      // debugger as "DevTools open" and reload themselves in a loop, so a
      // background call could break the page the user was reading.
      // A stale/unknown tabId is left alone: the operation reports it, and
      // there is no tab to attach to.
      if (!manager.isConnected(tabId) && (!tabId || manager.knowsTab(tabId))) {
        await manager.connect(tabId, reason).catch(() => {});
      }
      return manager;
    };
    // Toolbar-only actions never read or execute page script, so they must not
    // attach CDP. The manager method alone is the whole job.
    const displayManagerOf = (params: Record<string, unknown>) => targetOf(params).manager;
    this.capabilities.set('browser.navigate', {
      permission: 'browser',
      handler: async ({ params }) => {
        const url = String(params.url ?? '');
        if (!url) throw new Error('missing url');
        // Analysis (wait, snapshot, page classification) is native now, so an
        // agent navigation no longer needs a debugger either.
        return displayManagerOf(params).navigate(url, undefined, tabIdOf(params));
      },
    });
    // Panel address-bar navigation: load for display only — no CDP attach, no
    // helper injection (see BrowserManager.openUrl). The AI's browser.navigate
    // above adds page analysis, but both paths are debugger-free. Two callers,
    // two capabilities: the panel and the agent both end up here as one plugin
    // id, so the split has to be at the capability the plugin calls.
    this.capabilities.set('browser.openUrl', {
      permission: 'browser',
      handler: async ({ params }) => {
        const url = String(params.url ?? '');
        if (!url) throw new Error('missing url');
        return targetOf(params).manager.openUrl(url, tabIdOf(params));
      },
    });
    // Escape hatch for pages the embedded engine cannot get through (an
    // interactive anti-bot check, a login flow that refuses embedded clients):
    // hand the link to the user's real browser. http(s) only — this must not
    // become a way to launch arbitrary protocols from a web page.
    this.capabilities.set('browser.openExternal', {
      permission: 'browser',
      handler: async ({ params }) => {
        const url = String(params.url ?? '');
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new Error('invalid url');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('only http(s) links can open in the system browser');
        }
        await shell.openExternal(url);
        return { ok: true };
      },
    });
    this.capabilities.set('browser.back', {
      permission: 'browser',
      handler: async ({ params }) => { displayManagerOf(params).navigateBack(tabIdOf(params)); return { ok: true }; },
    });
    this.capabilities.set('browser.forward', {
      permission: 'browser',
      handler: async ({ params }) => { displayManagerOf(params).navigateForward(tabIdOf(params)); return { ok: true }; },
    });
    this.capabilities.set('browser.reload', {
      permission: 'browser',
      handler: async ({ params }) => { displayManagerOf(params).reload(tabIdOf(params)); return { ok: true }; },
    });
    this.capabilities.set('browser.getUrl', {
      permission: 'browser',
      // Native read — deliberately NOT via bm(), which would attach CDP just to
      // report the panel's current location.
      handler: async ({ params }) => targetOf(params).manager.getUrl(tabIdOf(params)),
    });
    this.capabilities.set('browser.getState', {
      permission: 'browser',
      handler: async ({ params }) => {
        // Snapshot + URL are native reads; no debugger needed.
        const manager = displayManagerOf(params);
        const state = await manager.getUrl(tabIdOf(params));
        // The interactive-element snapshot is what makes the page actionable —
        // without it the agent has a URL but no idea what to click. Failure to
        // snapshot (odd page, cross-origin frame) must not fail the whole call.
        const snapshot = await manager.getSnapshot(tabIdOf(params)).catch(() => '(unavailable)');
        return { ...state, snapshot };
      },
    });
    this.capabilities.set('browser.screenshot', {
      permission: 'browser',
      handler: async ({ params }) => {
        const fullPage = params?.fullPage === true;
        // Viewport capture uses capturePage (native). Only the full-page
        // capture beyond the viewport still needs CDP's Page.captureScreenshot.
        const manager = fullPage
          ? await bm(params, 'browser.screenshot')
          : displayManagerOf(params);
        return manager.screenshot({ fullPage }, tabIdOf(params));
      },
    });
    this.capabilities.set('browser.click', {
      permission: 'browser',
      handler: async ({ params }) => {
        const explicit =
          params.dialog === 'accept' || params.dialog === 'dismiss' ? params.dialog : undefined;
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        // 完全访问 means the user already handed over the whole session, so a
        // page's confirm() is answered instead of bouncing back for an explicit
        // retry. In 默认 the dialog stays dismissed — the approval card is
        // where the user says yes.
        const fallback =
          sessionId && this.getPermissionMode?.(sessionId) === 'full' ? 'accept' : 'dismiss';
        const selector = String(params.selector ?? '');
        const manager = displayManagerOf(params);
        const tabId = tabIdOf(params);
        const result = await manager.click(selector, tabId, explicit ?? fallback);
        return withVisionFallback(
          this.vlmAnalyzer,
          manager,
          tabId,
          result,
          { action: '点击', selector },
          (candidate) => manager.click(candidate, tabId, explicit ?? fallback),
        );
      },
    });
    this.capabilities.set('browser.describe', {
      permission: 'browser',
      handler: async ({ params }) =>
        displayManagerOf(params).describe(String(params.selector ?? ''), tabIdOf(params)),
    });
    this.capabilities.set('browser.upload', {
      permission: 'browser',
      handler: async ({ params }) =>
        (await bm(params, 'browser.upload')).upload(
          String(params.selector ?? ''),
          Array.isArray(params.files) ? (params.files as unknown[]).map(String) : [],
          tabIdOf(params),
        ),
    });
    this.capabilities.set('browser.getText', {
      permission: 'browser',
      handler: async ({ params }) =>
        displayManagerOf(params).getText(params.selector ? String(params.selector) : undefined, tabIdOf(params)),
    });
    this.capabilities.set('browser.evaluate', {
      permission: 'browser',
      // Read-only evaluation runs through webContents.executeJavaScript, not
      // CDP (see BrowserManager.evaluate): translation, read-aloud, collection
      // scraping and the selection poll all read pages constantly, and a
      // debugger session attached just for that is what anti-bot pages
      // (zhipin.com) detect and reload themselves over. Actions that need CDP
      // (click/fill/screenshot/refs) still attach it — and detach when idle.
      handler: async ({ params }) =>
        displayManagerOf(params).evaluate(String(params.expression ?? ''), tabIdOf(params)),
    });
    this.capabilities.set('browser.findInPage', {
      permission: 'browser',
      // Native webContents.findInPage — highlights and scrolls to matches like
      // the browser's own Ctrl+F, without touching the page's JS or CDP.
      handler: async ({ params }) => {
        const text = String(params.text ?? '');
        if (!text) return { ok: true, matches: 0, activeMatchOrdinal: 0 };
        const manager = displayManagerOf(params);
        const requestId = manager.findInPage(
          text,
          { forward: params.forward !== false, findNext: params.findNext === true },
          tabIdOf(params),
        );
        return { ok: true, requestId };
      },
    });
    this.capabilities.set('browser.stopFindInPage', {
      permission: 'browser',
      handler: async ({ params }) => {
        const action =
          params.action === 'keepSelection' || params.action === 'activateSelection'
            ? params.action
            : 'clearSelection';
        displayManagerOf(params).stopFindInPage(action, tabIdOf(params));
        return { ok: true };
      },
    });
    this.capabilities.set('browser.fill', {
      permission: 'browser',
      handler: async ({ params }) => {
        const selector = String(params.selector ?? '');
        const value = String(params.value ?? '');
        const manager = displayManagerOf(params);
        const tabId = tabIdOf(params);
        const result = await manager.fill(selector, value, tabId);
        return withVisionFallback(
          this.vlmAnalyzer,
          manager,
          tabId,
          result,
          { action: '填写', selector, value },
          (candidate) => manager.fill(candidate, value, tabId),
        );
      },
    });
    this.capabilities.set('browser.hover', {
      permission: 'browser',
      handler: async ({ params }) => {
        const selector = String(params.selector ?? '');
        const manager = displayManagerOf(params);
        const tabId = tabIdOf(params);
        const result = await manager.hover(selector, tabId);
        return withVisionFallback(
          this.vlmAnalyzer,
          manager,
          tabId,
          result,
          { action: '悬停', selector },
          (candidate) => manager.hover(candidate, tabId),
        );
      },
    });
    this.capabilities.set('browser.select', {
      permission: 'browser',
      handler: async ({ params }) => {
        const selector = String(params.selector ?? '');
        const value = String(params.value ?? '');
        const manager = displayManagerOf(params);
        const tabId = tabIdOf(params);
        const result = await manager.selectOption(selector, value, tabId);
        return withVisionFallback(
          this.vlmAnalyzer,
          manager,
          tabId,
          result,
          { action: '选择', selector, value },
          (candidate) => manager.selectOption(candidate, value, tabId),
        );
      },
    });
    this.capabilities.set('browser.scroll', {
      permission: 'browser',
      handler: async ({ params }) => {
        const direction = params.direction === 'up' ? 'up' : 'down';
        const amount = typeof params.amount === 'number' ? params.amount : undefined;
        return amount !== undefined
          ? displayManagerOf(params).scroll(direction, amount, tabIdOf(params))
          : displayManagerOf(params).scroll(direction, 500, tabIdOf(params));
      },
    });
    this.capabilities.set('browser.find', {
      permission: 'browser',
      handler: async ({ params }) => displayManagerOf(params).find(String(params.query ?? ''), tabIdOf(params)),
    });
    this.capabilities.set('browser.walk', {
      permission: 'browser',
      handler: async ({ params }) => {
        if (!this.vlmAnalyzer) {
          throw new Error('browser.walk unavailable: no VLM model configured');
        }
        const maxSteps = typeof params.maxSteps === 'number' ? params.maxSteps : undefined;
        return maxSteps !== undefined
          ? displayManagerOf(params).walk(String(params.goal ?? ''), this.vlmAnalyzer, maxSteps, tabIdOf(params))
          : displayManagerOf(params).walk(String(params.goal ?? ''), this.vlmAnalyzer, 5, tabIdOf(params));
      },
    });
    // ── tab management: the conversation-scoped view of the engine ──
    this.capabilities.set('browser.tabList', {
      permission: 'browser',
      handler: async ({ params }) =>
        targetOf(params).tabRegistry.list(String(params.sessionId ?? 'default')),
    });
    this.capabilities.set('browser.newTab', {
      permission: 'browser',
      handler: async ({ params }) => {
        const requested = params.url ? String(params.url) : undefined;
        const t = targetOf(params).tabRegistry.newTab(String(params.sessionId ?? 'default'), {
          url: requested,
          activate: params.activate !== false,
        });
        // getURL() stays empty (or about:blank) until the load commits. Echo
        // the requested URL so the caller can tell a tab that is already
        // loading it apart from one that needs a follow-up navigation.
        const loading = !t.url || /^about:blank/i.test(t.url);
        return { tabId: t.id, url: loading && requested ? requested : t.url };
      },
    });
    this.capabilities.set('browser.reorderTab', {
      permission: 'browser',
      handler: async ({ params }) => {
        const tabId = String(params.tabId ?? '');
        if (!tabId) throw new Error('missing tabId');
        targetOf(params).tabRegistry.reorderTab(
          String(params.sessionId ?? 'default'),
          tabId,
          params.beforeTabId ? String(params.beforeTabId) : null,
        );
        return { ok: true };
      },
    });
    this.capabilities.set('browser.setSplitTabs', {
      permission: 'browser',
      handler: async ({ params }) => {
        const tabId = params.tabId ? String(params.tabId) : null;
        displayManagerOf(params).setSplitPartner(tabId);
        return { ok: true };
      },
    });
    this.capabilities.set('browser.activateTab', {
      permission: 'browser',
      handler: async ({ params }) => {
        const tabId = String(params.tabId ?? '');
        if (!tabId) throw new Error('missing tabId');
        targetOf(params).tabRegistry.activateTab(String(params.sessionId ?? 'default'), tabId);
        return { ok: true };
      },
    });
    this.capabilities.set('browser.closeTab', {
      permission: 'browser',
      handler: async ({ params }) => {
        const tabId = String(params.tabId ?? '');
        if (!tabId) throw new Error('missing tabId');
        targetOf(params).tabRegistry.closeTab(tabId);
        return { ok: true };
      },
    });
  }

  /** Validate permissions and dispatch a capability call. */
  async dispatch(pluginId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    const spec = this.capabilities.get(method as CapabilityMethod);
    if (!spec) {
      throw new Error(`unknown capability: ${method}`);
    }

    const plugin = this.registry.get(pluginId);
    if (!plugin) {
      throw new Error(`unknown plugin: ${pluginId}`);
    }

    if (spec.permission && !(plugin.manifest.permissions ?? []).includes(spec.permission)) {
      throw new Error(`permission denied: "${spec.permission}" not granted to ${pluginId}`);
    }

    return spec.handler({
      pluginId,
      dataDir: this.registry.getDataDir(pluginId),
      params: params ?? {},
    });
  }

  // ── Plugin-private JSON storage (plugins-data/<id>/storage.json) ──

  private storagePath(dataDir: string): string {
    return join(dataDir, 'storage.json');
  }

  private readStorage(dataDir: string): Record<string, unknown> {
    try {
      const p = this.storagePath(dataDir);
      if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf-8'));
    } catch (err) {
      console.warn('[plugins] storage read failed:', err);
    }
    return {};
  }

  private writeStorage(dataDir: string, store: Record<string, unknown>): void {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(this.storagePath(dataDir), JSON.stringify(store, null, 2), 'utf-8');
  }
}


/** Glob host match: "api.example.com", "*.example.com", "*" patterns. */
function hostMatches(hostname: string, pattern: string): boolean {
  if (!pattern || pattern === '*') return true;
  const parts = hostname.split('.');
  const patternParts = pattern.split('.');
  if (patternParts.length > parts.length) return false;
  const offset = parts.length - patternParts.length;
  return patternParts.every((p, i) => p === '*' || p === parts[offset + i]);
}

/**
 * The window a plugin's dialog should hang off.
 *
 * Parented where possible so the picker is a sheet on the app rather than a
 * free-floating window that can end up behind it — but never required: a dialog
 * with no parent still works, so a plugin calling during startup is not an
 * error.
 */
function dialogParentWindow(): BrowserWindow | undefined {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
}

/**
 * A plugin-supplied filter list, reduced to something Electron will accept.
 *
 * The shapes differ enough to matter: Electron wants `{ name, extensions }`
 * with bare extensions, while a plugin is likely to write what its own file
 * pickers use — `.docx` with the dot, or a bare extension string. A malformed
 * entry makes `showOpenDialog` throw, which would surface to the user as a
 * broken picker, so bad entries are dropped rather than passed through.
 */
function sanitizeFilters(raw: unknown): { name: string; extensions: string[] }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: { name: string; extensions: string[] }[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String((entry as { name?: unknown }).name ?? '').slice(0, 80);
    const extensions = (entry as { extensions?: unknown }).extensions;
    if (!name || !Array.isArray(extensions)) continue;
    const cleaned = extensions
      .filter((e): e is string => typeof e === 'string')
      .map((e) => e.replace(/^\.+/, '').trim())
      .filter(Boolean)
      .slice(0, 30);
    if (cleaned.length > 0) out.push({ name, extensions: cleaned });
    if (out.length >= 12) break;
  }
  return out.length > 0 ? out : undefined;
}
