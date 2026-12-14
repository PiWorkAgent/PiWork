import './changes.css';

/**
 * The 改动 panel: what the agent edited in this conversation (default), or the
 * workspace's uncommitted git changes. Read-only — editing happens in the
 * editor panel this page can open.
 *
 * The data comes from the backend, which holds the session/workspace ids the
 * host reported at mount time and forwards to the `changes.*` host
 * capabilities (protocol 13). The page never names a session itself.
 */

interface PiMessage {
  event?: string;
  data?: unknown;
}

interface PiSDK {
  readonly tabId: string;
  readonly workspace: string | null;
  request(method: string, params?: Record<string, unknown>): Promise<any>;
  onMessage(callback: (message: PiMessage) => void): void;
}

declare global {
  interface Window {
    piSDK: PiSDK;
  }
}

const sdk = window.piSDK;
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const filesEl = byId<HTMLElement>('files');
const detailEl = byId<HTMLElement>('detail');
const statusEl = byId<HTMLSpanElement>('status');
const baselineEl = byId<HTMLElement>('baseline');
const refreshBtn = byId<HTMLButtonElement>('refresh');

type Baseline = 'agent' | 'git';

interface AgentEdit {
  callId: string;
  diff: string;
  added: number;
  removed: number;
  firstChangedLine?: number;
  kind?: 'edit' | 'create';
}

interface AgentFile {
  path: string;
  absPath?: string;
  added: number;
  removed: number;
  edits: AgentEdit[];
}

interface CheckpointEntry {
  callId: string;
  reverted: boolean;
  skipped?: string;
}

interface DiffRow {
  kind: 'added' | 'removed' | 'context' | 'skip' | 'hunk';
  text: string;
}

interface GitFile {
  path: string;
  added: number;
  removed: number;
  rows: DiffRow[];
}

let baseline: Baseline = 'agent';
let selected: string | null = null;
let agentFiles: AgentFile[] = [];
let gitFiles: GitFile[] = [];
let gitError: string | undefined;
let gitTruncated = false;
let checkpoints = new Map<string, CheckpointEntry>();
let root: string | null = null;
let requestedFile: string | null = null;
let reverting: string | null = null;
let loading = false;
/** A reload asked for while one was in flight (session switch, file event). */
let pendingReload = false;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setStatus(text: string | null): void {
  statusEl.textContent = text ?? '改动';
}

/** Same path comparison the host panel used: relative vs absolute tolerated. */
function samePath(a: string, b: string): boolean {
  const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/$/, '');
  const left = normalize(a);
  const right = normalize(b);
  return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

/** pi's `edit` display diff: `+12  added`, `-12  removed`, ` 12  context`. */
function parseDisplayDiff(diff: string): DiffRow[] {
  const lines = diff.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => {
    const marker = line.charAt(0);
    const body = line.slice(1);
    if (body.trim() === '...') return { kind: 'skip', text: line };
    if (marker === '+') return { kind: 'added', text: line };
    if (marker === '-') return { kind: 'removed', text: line };
    return { kind: 'context', text: line };
  });
}

/** `git diff --no-color` output → per-file sections (host parser's port). */
function parseUnifiedDiff(diff: string): GitFile[] {
  const files: GitFile[] = [];
  let current: GitFile | null = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.*?) b\/(.*)$/.exec(line);
      current = {
        path: match ? match[2] : line.slice('diff --git '.length),
        added: 0,
        removed: 0,
        rows: [],
      };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) {
      current.rows.push({ kind: 'hunk', text: line });
      continue;
    }
    if (
      line.startsWith('+++') ||
      line.startsWith('---') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode') ||
      line.startsWith('deleted file mode') ||
      line.startsWith('similarity index') ||
      line.startsWith('rename from') ||
      line.startsWith('rename to') ||
      line.startsWith('Binary files ') ||
      line.startsWith('\\ No newline')
    ) {
      continue;
    }
    if (line.startsWith('+')) {
      current.added += 1;
      current.rows.push({ kind: 'added', text: line });
    } else if (line.startsWith('-')) {
      current.removed += 1;
      current.rows.push({ kind: 'removed', text: line });
    } else if (line.startsWith(' ')) {
      current.rows.push({ kind: 'context', text: line });
    }
  }
  return files;
}

function statsEl(added: number, removed: number): HTMLElement {
  const node = h('span', 'stats');
  if (added > 0) node.append(h('span', 'added', `+${added}`));
  if (added > 0 && removed > 0) node.append(' ');
  if (removed > 0) node.append(h('span', 'removed', `-${removed}`));
  return node;
}

function emptyEl(text: string): HTMLElement {
  return h('div', 'empty', text);
}

/** An absolute path for "open in editor", from either baseline's data. */
function absolutePath(path: string, absPath?: string): string | null {
  if (absPath) return absPath;
  if (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith('/') || path.startsWith('\\\\')) {
    return path;
  }
  if (!root) return null;
  const sep = !root.includes('/') && root.includes('\\') ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${sep}${path.replace(/^[\\/]+/, '')}`;
}

function currentItems(): { path: string; added: number; removed: number }[] {
  return baseline === 'agent' ? agentFiles : gitFiles;
}

/** Keep a manual selection when it still exists; otherwise preselect. */
function syncSelection(): void {
  const items = currentItems();
  const current = selected;
  if (current && items.some((file) => samePath(file.path, current))) return;
  if (requestedFile) {
    const hit = items.find((file) => samePath(file.path, requestedFile!));
    if (hit) {
      selected = hit.path;
      return;
    }
  }
  selected = items[0]?.path ?? null;
}

function detailHead(title: string, onOpen?: () => void): HTMLElement {
  const head = h('div', 'detail-head');
  head.append(h('span', 'title', title));
  if (onOpen) {
    const button = h('button', 'link', '在编辑器中打开');
    button.addEventListener('click', onOpen);
    head.append(button);
  }
  return head;
}

function diffEl(rows: DiffRow[]): HTMLElement {
  const node = h('div', 'diff');
  for (const row of rows) node.append(h('div', `ln ${row.kind}`, row.text));
  return node;
}

function renderAgentDetail(): HTMLElement {
  const file = agentFiles.find((entry) => entry.path === selected);
  if (!file) return emptyEl('选择文件查看改动');

  const wrap = h('div', 'detail-body');
  wrap.append(
    detailHead(file.path, () => {
      const abs = absolutePath(file.path, file.absPath);
      if (!abs) return;
      const line = file.edits.reduce<number | undefined>(
        (value, edit) => edit.firstChangedLine ?? value,
        undefined,
      );
      void sdk.request('changes.open', { file: abs, line }).catch((error) => {
        setStatus(errorText(error));
      });
    }),
  );

  file.edits.forEach((edit, index) => {
    const checkpoint = checkpoints.get(edit.callId);
    const section = h('div', 'edit');

    const head = h('div', 'edit-head');
    head.append(
      h('span', '', edit.kind === 'create' ? '新建文件' : `第 ${index + 1} 处改动`),
      statsEl(edit.added, edit.removed),
    );
    if (checkpoint?.reverted) {
      head.append(h('span', 'reverted', '已回退'));
    } else if (checkpoint && !checkpoint.skipped) {
      const button = h('button', 'link', reverting === edit.callId ? '回退中…' : '回退');
      button.disabled = reverting === edit.callId;
      button.addEventListener('click', () => {
        if (window.confirm('回退这次修改？')) void revert(edit.callId, false);
      });
      head.append(button);
    }
    section.append(head, diffEl(parseDisplayDiff(edit.diff)));
    wrap.append(section);
  });

  return wrap;
}

function renderGitDetail(): HTMLElement {
  if (gitError) {
    return emptyEl(gitError === 'not-a-repo' ? '当前工作区不是 git 仓库' : '读取 git 失败');
  }
  const file = gitFiles.find((entry) => entry.path === selected);
  if (!file) return emptyEl(gitFiles.length === 0 ? '暂无未提交改动' : '选择文件查看改动');

  const wrap = h('div', 'detail-body');
  wrap.append(
    detailHead(file.path, () => {
      const abs = absolutePath(file.path);
      if (!abs) return;
      void sdk.request('changes.open', { file: abs }).catch((error) => {
        setStatus(errorText(error));
      });
    }),
  );
  if (gitTruncated) wrap.append(h('div', 'notice', '改动已截断，仅显示前一部分'));
  wrap.append(diffEl(file.rows));
  return wrap;
}

function render(): void {
  for (const button of baselineEl.querySelectorAll<HTMLButtonElement>('button[data-baseline]')) {
    button.classList.toggle('active', button.dataset.baseline === baseline);
  }

  const items = currentItems();
  syncSelection();

  filesEl.replaceChildren();
  for (const file of items) {
    const button = h('button', 'file');
    button.classList.toggle('active', file.path === selected);
    button.title = file.path;
    button.append(h('span', 'path', file.path), statsEl(file.added, file.removed));
    button.addEventListener('click', () => {
      selected = file.path;
      render();
    });
    filesEl.append(button);
  }

  detailEl.replaceChildren();
  if (baseline === 'git' && gitError) {
    detailEl.append(renderGitDetail());
  } else if (items.length === 0) {
    detailEl.append(
      emptyEl(baseline === 'agent' ? '本次会话还没有文件改动' : '暂无未提交改动'),
    );
  } else if (baseline === 'agent') {
    detailEl.append(renderAgentDetail());
  } else {
    detailEl.append(renderGitDetail());
  }
}

async function readState(): Promise<void> {
  const state = await sdk.request('changes.state');
  if (typeof state?.root === 'string') root = state.root;
  if (typeof state?.requestedFile === 'string' && state.requestedFile) {
    requestedFile = state.requestedFile;
  }
}

async function loadAgent(): Promise<void> {
  const [agent, checkpointData] = await Promise.all([
    sdk.request('changes.agent'),
    sdk.request('changes.checkpoints'),
  ]);
  agentFiles = Array.isArray(agent?.files) ? (agent.files as AgentFile[]) : [];
  if (typeof agent?.root === 'string') root = agent.root;
  const entries: CheckpointEntry[] = Array.isArray(checkpointData?.entries)
    ? checkpointData.entries
    : [];
  checkpoints = new Map(entries.map((entry) => [entry.callId, entry]));
}

async function loadGit(): Promise<void> {
  const result = await sdk.request('changes.git');
  if (typeof result?.root === 'string') root = result.root;
  gitError = result?.ok ? undefined : (result?.error ?? 'git-failed');
  gitTruncated = result?.truncated === true;
  gitFiles =
    result?.ok && typeof result.diff === 'string' ? parseUnifiedDiff(result.diff) : [];
}

async function reload(): Promise<void> {
  if (loading) {
    pendingReload = true;
    return;
  }
  loading = true;
  setStatus('正在读取改动…');
  try {
    await readState();
    if (baseline === 'agent') await loadAgent();
    else await loadGit();
    setStatus('改动');
  } catch (error) {
    setStatus(errorText(error));
  } finally {
    loading = false;
    render();
    if (pendingReload) {
      pendingReload = false;
      void reload();
    }
  }
}

async function revert(callId: string, force: boolean): Promise<void> {
  reverting = callId;
  render();
  try {
    const result = await sdk.request('changes.revert', { callId, force });
    if (result?.conflict && !force) {
      if (window.confirm('文件在之后又被修改过。仍然回退？')) await revert(callId, true);
      return;
    }
    if (!result?.ok) {
      setStatus('回退失败');
      return;
    }
  } catch (error) {
    setStatus(errorText(error));
  } finally {
    reverting = null;
  }
  await reload();
}

baselineEl.addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-baseline]');
  const value = button?.dataset.baseline;
  if ((value !== 'agent' && value !== 'git') || value === baseline) return;
  baseline = value;
  selected = null;
  void reload();
});
refreshBtn.addEventListener('click', () => void reload());

sdk.onMessage((message) => {
  // The conversation or workspace changed under the panel, a revert landed, or
  // the agent wrote files mid-run.
  if (message?.event === 'changes.reload') void reload();
});

/**
 * `changes.state` can be empty on the first ask for the same reason the editor
 * polls `editor.state`: the page boots before the host's panel-mounted report
 * reaches the backend. Poll briefly rather than showing an empty panel.
 */
async function waitState(): Promise<void> {
  await readState();
  for (let attempt = 0; !root && attempt < 12; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await readState();
  }
}

void (async () => {
  await waitState().catch(() => undefined);
  await reload();
})();
