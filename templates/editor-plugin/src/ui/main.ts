import { basicSetup } from 'codemirror';
import { indentWithTab } from '@codemirror/commands';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { tags } from '@lezer/highlight';
import { setDiagnostics } from '@codemirror/lint';
import { lspExtensions, lspLanguageFor, mapLspDiagnostics } from './lsp';
import './style.css';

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

const nameEl = byId<HTMLSpanElement>('name');
const dirtyEl = byId<HTMLSpanElement>('dirty');
const saveBtn = byId<HTMLButtonElement>('save');
const reloadBtn = byId<HTMLButtonElement>('reload');
const changesBtn = byId<HTMLButtonElement>('changes');
const bannerEl = byId<HTMLDivElement>('banner');
const bannerText = byId<HTMLSpanElement>('banner-text');
const bannerReload = byId<HTMLButtonElement>('banner-reload');
const bannerOverwrite = byId<HTMLButtonElement>('banner-overwrite');
const statusEl = byId<HTMLSpanElement>('status');
const lspEl = byId<HTMLSpanElement>('lsp');
const hostEl = byId<HTMLDivElement>('editor');

const languageConf = new Compartment();

const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'transparent',
    color: 'hsl(var(--foreground, 0 0% 5%))',
  },
  '.cm-content': {
    caretColor: 'hsl(var(--foreground, 0 0% 5%))',
    padding: '4px 0',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'hsl(var(--muted-foreground, 0 0% 45%))',
    borderRight: '1px solid hsl(var(--border, 0 0% 91%))',
  },
  '.cm-activeLine': { backgroundColor: 'hsl(var(--accent, 0 0% 94%) / 0.5)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'hsl(var(--accent, 0 0% 94%))',
  },
  '.cm-cursor': { borderLeftColor: 'hsl(var(--foreground, 0 0% 5%))' },
});

const highlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'hsl(var(--cm-keyword, 265 45% 42%))' },
  { tag: [tags.name, tags.propertyName], color: 'hsl(var(--cm-name, 0 0% 22%))' },
  {
    tag: [tags.function(tags.variableName), tags.labelName],
    color: 'hsl(var(--cm-function, 210 60% 40%))',
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace],
    color: 'hsl(var(--cm-type, 185 50% 32%))',
  },
  {
    tag: [tags.number, tags.bool, tags.atom, tags.constant(tags.name)],
    color: 'hsl(var(--cm-number, 25 65% 38%))',
  },
  {
    tag: [tags.string, tags.inserted, tags.special(tags.string)],
    color: 'hsl(var(--cm-string, 145 45% 30%))',
  },
  {
    tag: [tags.comment, tags.meta],
    color: 'hsl(var(--cm-comment, 0 0% 52%))',
    fontStyle: 'italic',
  },
  {
    tag: [tags.operator, tags.operatorKeyword, tags.escape, tags.regexp],
    color: 'hsl(var(--cm-operator, 0 0% 28%))',
  },
  { tag: tags.heading, color: 'hsl(var(--cm-heading, 0 0% 10%))', fontWeight: 'bold' },
  { tag: tags.link, color: 'hsl(var(--cm-link, 210 60% 40%))', textDecoration: 'underline' },
  { tag: tags.invalid, color: 'hsl(var(--cm-invalid, 0 0% 45%))' },
]);

let file: string | null = null;
let workspaceId: string | null = null;
let baseline = '';
let mtime: number | undefined;
let dirty = false;
let saving = false;
let view: EditorView | null = null;
let languageName = '纯文本';
let eol: 'LF' | 'CRLF' = 'LF';
let pendingLine = 1;
let lspLanguage: string | null = null;
let lspStarted = false;
let lspTimer: ReturnType<typeof setTimeout> | null = null;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setBanner(text: string | null, isError = false): void {
  bannerEl.classList.toggle('error', isError);
  bannerText.textContent = text ?? '';
  bannerEl.hidden = !text;
}

function setDirty(next: boolean): void {
  dirtyEl.style.display = next ? 'block' : 'none';
  saveBtn.disabled = !next || saving;
  if (dirty === next) return;
  dirty = next;
  // Pin a dirty buffer so LRU cannot drop it; release when clean.
  void sdk.request('editor.setDirty', { dirty: next }).catch(() => {});
}

function updateStatus(): void {
  if (!view) return;
  const main = view.state.selection.main;
  const line = view.state.doc.lineAt(main.head);
  const parts = [`行 ${line.number}，列 ${main.head - line.from + 1}`];
  if (main.to > main.from) parts.push(`已选 ${main.to - main.from}`);
  parts.push(languageName);
  parts.push(eol);
  statusEl.textContent = parts.join('  ·  ');
}

function scrollToLine(line: number): void {
  if (!view) return;
  const target = Math.min(Math.max(Math.floor(line), 1), view.state.doc.lines);
  const info = view.state.doc.line(target);
  view.dispatch({ selection: { anchor: info.from }, scrollIntoView: true });
  view.focus();
}

function scheduleLspChange(content: string): void {
  if (!lspStarted || !file || !workspaceId || !lspLanguage) return;
  if (lspTimer) clearTimeout(lspTimer);
  lspTimer = setTimeout(() => {
    void sdk
      .request('lsp.change', { file, workspaceId, languageId: lspLanguage, content })
      .catch(() => {});
  }, 400);
}

function createView(content: string): void {
  view?.destroy();
  const languageLsp =
    lspLanguage && workspaceId && file
      ? lspExtensions({
          file,
          workspaceId,
          languageId: lspLanguage,
          onError: (message) => setBanner(message, true),
        })
      : [];
  view = new EditorView({
    state: EditorState.create({
      doc: content,
      extensions: [
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              void save();
              return true;
            },
          },
          // Tab indents (Shift-Tab outdents) instead of moving focus out of
          // the document. `basicSetup` leaves Tab unbound.
          indentWithTab,
        ]),
        basicSetup,
        EditorView.lineWrapping,
        syntaxHighlighting(highlightStyle),
        editorTheme,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setDirty(true);
            scheduleLspChange(update.state.doc.toString());
          }
          if (update.docChanged || update.selectionSet) updateStatus();
        }),
        ...languageLsp,
        languageConf.of([]),
      ],
    }),
    parent: hostEl,
  });

  const description = file ? LanguageDescription.matchFilename(languages, file) : null;
  languageName = description?.name ?? '纯文本';
  if (description) {
    void description
      .load()
      .then((support) => {
        if (view) view.dispatch({ effects: languageConf.reconfigure(support) });
      })
      .catch(() => {});
  }
  updateStatus();
}

async function load(): Promise<void> {
  if (!file) return;
  try {
    const result = await sdk.request('editor.read', { file, workspaceId });
    baseline = typeof result?.content === 'string' ? result.content : '';
    mtime = typeof result?.mtime === 'number' ? result.mtime : undefined;
    eol = result?.eol === 'CRLF' ? 'CRLF' : 'LF';
    lspLanguage = lspLanguageFor(file);
    createView(baseline);
    setDirty(false);
    setBanner(null);
    scrollToLine(pendingLine);

    if (lspLanguage && workspaceId) {
      if (!lspStarted) {
        void sdk
          .request('lsp.start', {
            file,
            workspaceId,
            languageId: lspLanguage,
            content: baseline,
          })
          .then((started) => {
            lspStarted = started?.ok !== false;
            lspEl.textContent = lspStarted ? 'LSP' : 'LSP 不可用';
          })
          .catch(() => {
            lspStarted = false;
            lspEl.textContent = 'LSP 不可用';
          });
      } else {
        // A reload (external change) reuses the open document; tell the server
        // what the file now contains.
        void sdk
          .request('lsp.change', {
            file,
            workspaceId,
            languageId: lspLanguage,
            content: baseline,
          })
          .catch(() => {});
      }
    }
  } catch (error) {
    setBanner(errorText(error), true);
  }
}

async function save(force = false): Promise<void> {
  if (!file || !workspaceId || saving) return;
  const content = view ? view.state.doc.toString() : baseline;
  saving = true;
  saveBtn.disabled = true;
  try {
    const result = await sdk.request('editor.write', {
      file,
      workspaceId,
      content,
      ...(!force && mtime !== undefined ? { expectedMtime: mtime } : {}),
    });
    baseline = content;
    if (typeof result?.mtime === 'number') mtime = result.mtime;
    setDirty(false);
    setBanner(null);
    if (lspStarted && lspLanguage) {
      void sdk
        .request('lsp.change', { file, workspaceId, languageId: lspLanguage, content })
        .catch(() => {});
    }
  } catch (error) {
    const text = errorText(error);
    if (text.startsWith('conflict:') || text.includes('conflict: file changed')) {
      setBanner('文件已在外部被修改，重新加载或覆盖？', true);
    } else {
      setBanner(text, true);
    }
  } finally {
    saving = false;
    saveBtn.disabled = !dirty;
  }
}

function reload(): void {
  if (dirty && !window.confirm('放弃未保存的更改并重新加载？')) return;
  void load();
}

saveBtn.addEventListener('click', () => void save());
reloadBtn.addEventListener('click', reload);
changesBtn.addEventListener('click', () => {
  void sdk.request('changes.show').catch(() => {});
});
bannerReload.addEventListener('click', reload);
bannerOverwrite.addEventListener('click', () => void save(true));

sdk.onMessage((message) => {
  if (!message || typeof message.event !== 'string') return;
  if (message.event === 'editor.line') {
    const line = (message.data as { line?: unknown } | undefined)?.line;
    if (typeof line === 'number') {
      pendingLine = line;
      scrollToLine(line);
    }
    return;
  }
  if (message.event === 'lsp.diagnostics') {
    const data = message.data as { file?: unknown; diagnostics?: unknown } | undefined;
    if (data?.file !== file || !view) return;
    view.dispatch(setDiagnostics(view.state, mapLspDiagnostics(view.state, data.diagnostics)));
    return;
  }
  if (message.event === 'editor.externalChange') {
    const path = (message.data as { path?: unknown } | undefined)?.path;
    if (typeof path !== 'string' || path !== file) return;
    if (dirty) setBanner('文件已在外部被修改，重新加载或覆盖？', true);
    else void load();
    return;
  }
  if (message.event === 'editor.confirmClose') {
    const allow = window.confirm('有未保存的更改，确定关闭吗？');
    void sdk.request('editor.closeDecision', { allow }).catch(() => {});
  }
});

/**
 * `editor.state` can be empty on the first ask: the page and its request
 * boot before the host's panel-mounted report reaches the backend, and a
 * packaged build reports each mount once (dev's StrictMode reported it
 * twice, which hid this). A tab opened from a cold view was left blank until
 * the page happened to reload. Poll briefly instead of giving up.
 */
async function initialState(): Promise<any> {
  let state = await sdk.request('editor.state');
  for (let attempt = 0; !state?.file && attempt < 12; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    state = await sdk.request('editor.state');
  }
  return state;
}

void (async () => {
  try {
    const state = await initialState();
    file = typeof state?.file === 'string' ? state.file : null;
    workspaceId =
      typeof state?.workspaceId === 'string' ? state.workspaceId : sdk.workspace;
    pendingLine = typeof state?.line === 'number' ? state.line : 1;
    if (!file) {
      nameEl.textContent = '未选择文件';
      setBanner('没有可打开的文件', true);
      return;
    }
    nameEl.textContent = file.split(/[/\\]/).pop() || file;
    nameEl.title = file;
    await load();
  } catch (error) {
    setBanner(errorText(error), true);
  }
})();
