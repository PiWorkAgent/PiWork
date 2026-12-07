import { app, type WebContents } from 'electron';
import type {
  UiActRequest,
  UiActResult,
  UiActTargetInfo,
  UiObserveRequest,
  UiObserveResult,
} from '@pi/types';
import {
  buildAxSnapshot,
  diffAxTrees,
  type AxRefTarget,
  type AxSnapshot,
  type RawAxNode,
} from './ax';
import {
  attributesOf,
  clearSelection,
  clickAt,
  hoverAt,
  insertText,
  isWithinTarget,
  nodeAt,
  prepareTargetScript,
  pressKey,
  scrollAt,
  selectAll,
  viewportSize,
  type CdpSend,
} from './input';
import { resolveUiTarget, type ResolvedUiTarget } from './targets';

/**
 * General UI automation over the app's own web contents.
 *
 * The runtime observes a target through Chrome DevTools Protocol's
 * accessibility tree, then acts with CDP `Input.*` events. That combination is
 * the objective interface for a web UI: roles/names the way a screen reader
 * sees them, and input a real mouse/keyboard would produce. It works on any
 * control, not only the ones a semantic tool was written for.
 *
 * Scope is deliberately narrow: the shell renderer and plugin panel pages.
 * The browser panel's engine page is never attached — anti-bot scripts watch
 * for a debugger (see browser-manager.ts), so that page stays on the native,
 * CDP-free path and is driven by browser_* tools.
 */

const CDP_IDLE_DETACH_MS = 15_000;
const CDP_TIMEOUT_MS = 10_000;
const ATTACH_TIMEOUT_MS = 5_000;

interface Session {
  wc: WebContents;
  attached: boolean;
  idleTimer: NodeJS.Timeout | null;
  messageHandler:
    | ((_event: unknown, method: string, params?: Record<string, unknown>) => void)
    | null;
  /** DOM backend node → stable ref. Survives snapshots; cleared on navigation. */
  refByBackend: Map<number, string>;
  refSeq: number;
  /** CDP commands for this target are serialized. */
  queue: Promise<unknown>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

export class UiAutomation {
  private readonly sessions = new Map<number, Session>();

  async observe(
    sessionId: string | null | undefined,
    request: UiObserveRequest,
  ): Promise<UiObserveResult> {
    const target = resolveUiTarget(sessionId, request.target);
    if (!target.ok) {
      return this.emptyResult(request.target, target.error);
    }
    try {
      return await this.withSession(target, async (session) => {
        const snapshot = await this.snapshot(session, {
          scope: request.scope,
          interactiveOnly: request.interactiveOnly !== false,
          maxNodes: request.maxNodes,
        });
        let screenshot: UiObserveResult['screenshot'];
        if (request.includeScreenshot) {
          try {
            const image = await session.wc.capturePage();
            if (!image.isEmpty()) {
              const size = image.getSize();
              screenshot = {
                data: image.toPNG().toString('base64'),
                width: size.width,
                height: size.height,
              };
            }
          } catch {
            /* hidden or unpainted views have no capture; observe still works */
          }
        }
        return {
          ok: true,
          target: target.label,
          url: session.wc.getURL(),
          title: session.wc.getTitle(),
          visible: target.visible,
          tree: snapshot.tree || '(没有可读的无障碍节点；可以换 scope 或改用截图)',
          nodes: snapshot.nodes,
          ...(screenshot ? { screenshot } : {}),
          ...(snapshot.truncated ? { truncated: true } : {}),
        };
      });
    } catch (err) {
      return this.emptyResult(request.target, messageOf(err));
    }
  }

  async act(
    sessionId: string | null | undefined,
    request: UiActRequest,
    confirm?: (info: UiActTargetInfo) => Promise<boolean>,
  ): Promise<UiActResult> {
    const target = resolveUiTarget(sessionId, request.target);
    if (!target.ok) return { ok: false, error: target.error };
    try {
      return await this.withSession(target, async (session) => {
        const send: CdpSend = (method, params) => this.send(session, method, params);
        const before = await this.snapshot(session, { interactiveOnly: true, maxNodes: 200 });
        const refTarget = resolveActTarget(before, request);
        if (!refTarget) {
          return {
            ok: false,
            error: request.ref
              ? `ref「${request.ref}」已失效（界面可能刚变化）。请重新 ui_observe 后再操作。`
              : '没有找到匹配 role/name 的可操作元素；请先 ui_observe 确认。',
            visible: target.visible,
          };
        }

        const attributes = await attributesOf(send, refTarget.backendNodeId);
        if (confirm) {
          const allowed = await confirm({
            role: refTarget.role,
            name: refTarget.name,
            attributes,
            backendNodeId: refTarget.backendNodeId,
          });
          if (!allowed) return { ok: false, error: '用户取消了这个操作。', visible: target.visible };
        }
        if (refTarget.disabled) {
          return { ok: false, error: '目标处于 disabled 状态，无法操作。', visible: target.visible };
        }

        // The DOM agent needs the document requested before it will map backend
        // ids to frontend node ids; without this, `setAttributeValue` fails
        // with "Document needs to be requested first" / "Could not find node".
        await send('DOM.getDocument', { depth: 0 });
        const pushed = (await send('DOM.pushNodesByBackendIdsToFrontend', {
          backendNodeIds: [refTarget.backendNodeId],
        })) as { nodeIds?: number[] };
        const nodeId = pushed.nodeIds?.[0];
        if (typeof nodeId !== 'number') {
          return { ok: false, error: '无法定位目标元素的 DOM 节点。', visible: target.visible };
        }

        // Mark the element, then let the page measure itself and draw the cue.
        // The cue follows the element's live rect every frame, so scrolling,
        // layout reflow and menu animations cannot leave it behind.
        const token = `pi-ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await send('DOM.setAttributeValue', {
          nodeId,
          name: 'data-pi-ai-target',
          value: token,
        });
        await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: refTarget.backendNodeId });

        type BoxRect = {
          x: number;
          y: number;
          left: number;
          top: number;
          width: number;
          height: number;
        };
        let box: BoxRect | null = null;
        try {
          box = (await session.wc.executeJavaScript(prepareTargetScript(token), true)) as BoxRect | null;
        } catch {
          box = null;
        }
        if (!box) {
          await send('DOM.removeAttribute', { nodeId, name: 'data-pi-ai-target' }).catch(
            () => undefined,
          );
          return {
            ok: false,
            error: '目标元素不可见或尺寸为 0，无法安全操作。',
            visible: target.visible,
          };
        }

        const viewport = await viewportSize(send);
        if (
          viewport.width > 0 &&
          viewport.height > 0 &&
          (box.x < 0 || box.y < 0 || box.x > viewport.width || box.y > viewport.height)
        ) {
          return {
            ok: false,
            error: '目标滚动后仍不在当前视口内，无法安全点击。',
            visible: target.visible,
          };
        }

        const hit = await nodeAt(send, box.x, box.y);
        const covered =
          hit !== null && !(await isWithinTarget(send, hit, refTarget.backendNodeId));
        const warning = covered ? '目标位置命中的是另一个元素，可能被遮挡。' : undefined;

        switch (request.action) {
          case 'click':
            await clickAt(send, box);
            break;
          case 'hover':
            await hoverAt(send, box);
            break;
          case 'scroll':
            await scrollAt(send, box, request.amount ?? 400);
            break;
          case 'type': {
            if (typeof request.text !== 'string') {
              return { ok: false, error: 'type 需要 text。', visible: target.visible };
            }
            // Focus without clicking: clicking a row may trigger its own action.
            await send('DOM.focus', { backendNodeId: refTarget.backendNodeId }).catch(() => undefined);
            if (request.replace !== false) {
              await selectAll(send, process.platform);
              // `Input.insertText` ignores an empty string, so "clear the field"
              // must delete the selection explicitly.
              if (request.text === '') await clearSelection(send);
              else await insertText(send, request.text);
            } else if (request.text !== '') {
              await insertText(send, request.text);
            }
            break;
          }
          case 'press': {
            if (!request.key) {
              return { ok: false, error: 'press 需要 key。', visible: target.visible };
            }
            await send('DOM.focus', { backendNodeId: refTarget.backendNodeId }).catch(() => undefined);
            await pressKey(send, request.key, request.modifiers);
            break;
          }
          default:
            return { ok: false, error: `不支持的动作：${String(request.action)}` };
        }

        const after = await this.waitForSettled(session, before.signature);
        const changes = diffAxTrees(before.lines, after.lines);
        return {
          ok: true,
          summary: summaryFor(request.action, refTarget),
          changes,
          visible: target.visible,
          ...(warning ? { warning } : {}),
        };
      });
    } catch (err) {
      return { ok: false, error: messageOf(err) };
    }
  }

  // ── sessions / CDP ───────────────────────────────────────────────────

  private emptyResult(target: unknown, error: string): UiObserveResult {
    return {
      ok: false,
      error,
      target: typeof target === 'string' ? target : 'panel',
      url: '',
      title: '',
      visible: false,
      tree: '',
      nodes: [],
    };
  }

  private sessionFor(target: ResolvedUiTarget): Session {
    const existing = this.sessions.get(target.wc.id);
    if (existing) return existing;
    const session: Session = {
      wc: target.wc,
      attached: false,
      idleTimer: null,
      messageHandler: null,
      refByBackend: new Map(),
      refSeq: 0,
      queue: Promise.resolve(),
    };
    this.sessions.set(target.wc.id, session);
    // Registered once per webContents: repeated idle detach/attach cycles must
    // not stack `once` listeners on the same view.
    target.wc.once('destroyed', () => this.dispose(session));
    target.wc.once('devtools-opened', () => this.detach(session));
    return session;
  }

  /**
   * Serialize commands per target. Attaching happens inside the queue so two
   * concurrent tool calls cannot race the debugger or the ref map.
   */
  private withSession<T>(target: ResolvedUiTarget, fn: (session: Session) => Promise<T>): Promise<T> {
    const session = this.sessionFor(target);
    const task = session.queue.then(async () => {
      await this.ensureAttached(session);
      return fn(session);
    });
    session.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async ensureAttached(session: Session): Promise<void> {
    const { wc } = session;
    if (wc.isDestroyed()) throw new Error('目标页面已销毁。');
    if (session.attached && wc.debugger.isAttached()) return;

    if (wc.isDevToolsOpened()) {
      throw new Error('DevTools 已打开，无法同时附加自动化调试器；请先关闭 DevTools。');
    }
    if (wc.debugger.isAttached()) {
      // Attached by someone else: reusing it would steal their session.
      throw new Error('该页面已被另一个调试器附加；请关闭 DevTools 或外部调试工具后重试。');
    }

    await Promise.race([
      Promise.resolve().then(() => wc.debugger.attach('1.3')),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('附加调试器超时。')), ATTACH_TIMEOUT_MS),
      ),
    ]);
    session.attached = true;

    try {
      await this.rawSend(session, 'Accessibility.enable');
      await this.rawSend(session, 'DOM.enable');
      await this.rawSend(session, 'Page.enable');
    } catch (err) {
      this.detach(session);
      throw err;
    }

    const handler = (_event: unknown, method: string): void => {
      if (method === 'Page.frameNavigated') session.refByBackend.clear();
      if (method === 'Inspector.detached') session.attached = false;
    };
    session.messageHandler = handler;
    wc.debugger.on('message', handler as never);
    this.touch(session);
  }

  private touch(session: Session): void {
    if (!session.attached) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => this.detach(session), CDP_IDLE_DETACH_MS);
    (session.idleTimer as { unref?: () => void }).unref?.();
  }

  private detach(session: Session): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.messageHandler) {
      try {
        session.wc.debugger.removeListener('message', session.messageHandler as never);
      } catch {
        /* already gone */
      }
      session.messageHandler = null;
    }
    if (session.attached) {
      try {
        session.wc.debugger.detach();
      } catch {
        /* already detached */
      }
    }
    session.attached = false;
    session.refByBackend.clear();
    // Keep the session object for a later attach. Deleting it here would make
    // a reattach create a new object (and new `once` listeners) on every idle
    // cycle. `dispose` removes it when the webContents is actually gone.
  }

  private dispose(session: Session): void {
    this.detach(session);
    this.sessions.delete(session.wc.id);
  }

  private async rawSend(
    session: Session,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    const result = await Promise.race([
      session.wc.debugger.sendCommand(method, params),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`CDP 命令超时：${method}`)), CDP_TIMEOUT_MS),
      ),
    ]);
    this.touch(session);
    return result;
  }

  private send(
    session: Session,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    return this.rawSend(session, method, params ?? {});
  }

  // ── observe ──────────────────────────────────────────────────────────

  private refFor(session: Session, backendNodeId: number): string {
    const existing = session.refByBackend.get(backendNodeId);
    if (existing) return existing;
    const ref = `e${++session.refSeq}`;
    session.refByBackend.set(backendNodeId, ref);
    return ref;
  }

  private async snapshot(
    session: Session,
    options: { scope?: string; interactiveOnly: boolean; maxNodes?: number },
  ): Promise<AxSnapshot> {
    const raw = await this.readAxTree(session, options.scope);
    return buildAxSnapshot(raw, {
      interactiveOnly: options.interactiveOnly,
      maxNodes: clampInt(options.maxNodes, 20, 400, 200),
      refFor: (backendNodeId) => this.refFor(session, backendNodeId),
    });
  }

  private async readAxTree(session: Session, scope?: string): Promise<RawAxNode[]> {
    const send: CdpSend = (method, params) => this.send(session, method, params);
    const read = async (): Promise<RawAxNode[]> => {
      if (scope) {
        const doc = (await send('DOM.getDocument', { depth: 0 })) as {
          root?: { nodeId?: number };
        };
        const nodeId = doc.root?.nodeId;
        if (typeof nodeId !== 'number') throw new Error('无法读取页面 DOM。');
        const found = (await send('DOM.querySelector', { nodeId, selector: scope })) as {
          nodeId?: number;
        };
        if (!found.nodeId) throw new Error(`scope 没有匹配到元素：${scope}`);
        const described = (await send('DOM.describeNode', { nodeId: found.nodeId })) as {
          node?: { backendNodeId?: number };
        };
        const backendNodeId = described.node?.backendNodeId;
        if (typeof backendNodeId !== 'number') throw new Error('scope 元素不可访问。');
        const partial = (await send('Accessibility.getPartialAXTree', {
          backendNodeId,
          fetchRelatives: false,
        })) as { nodes?: RawAxNode[] };
        return partial.nodes ?? [];
      }
      const full = (await send('Accessibility.getFullAXTree', { depth: 20 })) as {
        nodes?: RawAxNode[];
      };
      return full.nodes ?? [];
    };

    let nodes = await read();
    if (nodes.length === 0) {
      // Some Chromium builds keep the AX tree cold until accessibility support
      // is on. Turn it on for this app and retry once.
      app.setAccessibilitySupportEnabled(true);
      nodes = await read();
    }
    if (nodes.length === 0) {
      throw new Error('页面没有可读的无障碍树（可能还没渲染完成）。');
    }
    return nodes;
  }

  private async waitForSettled(session: Session, beforeSignature: string): Promise<AxSnapshot> {
    let last = beforeSignature;
    let latest: AxSnapshot | null = null;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await sleep(80);
      const snapshot = await this.snapshot(session, {
        interactiveOnly: true,
        maxNodes: 200,
      });
      latest = snapshot;
      if (snapshot.signature === last) return snapshot;
      last = snapshot.signature;
    }
    return (
      latest ??
      (await this.snapshot(session, { interactiveOnly: true, maxNodes: 200 }))
    );
  }
}

function resolveActTarget(
  snapshot: AxSnapshot,
  request: UiActRequest,
): AxRefTarget | null {
  if (request.ref) {
    return snapshot.refs.get(request.ref) ?? null;
  }
  const wantedRole = request.role?.toLowerCase();
  const wantedName = request.name?.trim().toLowerCase();
  if (!wantedRole && !wantedName) return null;
  for (const [ref, target] of snapshot.refs) {
    if (wantedRole && target.role.toLowerCase() !== wantedRole) continue;
    if (wantedName && !target.name.toLowerCase().includes(wantedName)) continue;
    return { ...target };
  }
  return null;
}

function summaryFor(action: UiActRequest['action'], target: AxRefTarget): string {
  const label = target.name ? `「${target.name}」` : `(${target.role})`;
  switch (action) {
    case 'click':
      return `已点击 ${label}。`;
    case 'type':
      return `已在 ${label} 输入文本。`;
    case 'press':
      return `已在 ${label} 上按键。`;
    case 'hover':
      return `已悬停到 ${label}。`;
    case 'scroll':
      return `已在 ${label} 上滚动。`;
  }
}

/** Process-wide automation runtime. */
export const uiAutomation = new UiAutomation();
