import type { EditorState, Extension } from '@codemirror/state';
import { EditorView, hoverTooltip, keymap } from '@codemirror/view';
import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import type { Diagnostic } from '@codemirror/lint';

/**
 * Editor-side LSP features. The backend owns the server and the protocol;
 * this module only translates positions, completion items and hover text.
 */

interface PiSDK {
  request(method: string, params?: Record<string, unknown>): Promise<any>;
}

const sdk = (): PiSDK => (window as unknown as { piSDK: PiSDK }).piSDK;

export interface LspPosition {
  line: number;
  character: number;
}

export function lspLanguageFor(file: string | null): string | null {
  if (!file) return null;
  const lower = file.toLowerCase();
  if (lower.endsWith('.tsx')) return 'typescriptreact';
  if (/\.(ts|mts|cts)$/.test(lower)) return 'typescript';
  if (lower.endsWith('.jsx')) return 'javascriptreact';
  if (/\.(js|mjs|cjs)$/.test(lower)) return 'javascript';
  if (/\.pyi?$/.test(lower)) return 'python';
  if (lower.endsWith('.rs')) return 'rust';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.java')) return 'java';
  return null;
}

export function lspPosition(state: EditorState, pos: number): LspPosition {
  const clamped = Math.min(Math.max(pos, 0), state.doc.length);
  const line = state.doc.lineAt(clamped);
  return { line: line.number - 1, character: clamped - line.from };
}

/**
 * Ask for a new name in the page.
 *
 * Electron does not implement `window.prompt` (it throws), so the dialog is a
 * small in-page form. It replaces the selection with the current word and
 * resolves null when the user backs out.
 */
function askName(current: string): Promise<string | null> {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'lsp-backdrop';
    const card = document.createElement('form');
    card.className = 'lsp-dialog';
    const label = document.createElement('label');
    label.textContent = '输入新名称';
    const input = document.createElement('input');
    input.value = current;
    input.spellcheck = false;
    input.autocomplete = 'off';
    const actions = document.createElement('div');
    actions.className = 'lsp-dialog-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    const ok = document.createElement('button');
    ok.type = 'submit';
    ok.textContent = '确定';
    actions.append(cancel, ok);
    card.append(label, input, actions);
    backdrop.append(card);

    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      resolve(value);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
      }
    };
    card.addEventListener('submit', (event) => {
      event.preventDefault();
      finish(input.value);
    });
    cancel.addEventListener('click', () => finish(null));
    backdrop.addEventListener('mousedown', (event) => {
      if (event.target === backdrop) finish(null);
    });
    document.addEventListener('keydown', onKey, true);
    document.body.append(backdrop);
    input.focus();
    input.select();
  });
}

interface MenuItem {
  label: string;
  hint?: string;
  run: () => void;
}

/**
 * A right-click menu drawn inside this plugin page.
 *
 * The page is its own native view, so an absolutely positioned menu cannot be
 * covered by anything and needs no host freeze. It closes on any press outside
 * it, Escape, window blur or resize.
 */
function showMenu(items: MenuItem[], x: number, y: number): void {
  document.querySelector('.lsp-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'lsp-menu';
  menu.setAttribute('role', 'menu');
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    document.removeEventListener('pointerdown', onPointer, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', close);
    window.removeEventListener('resize', close);
    menu.remove();
  };
  const onPointer = (event: Event): void => {
    if (event.target instanceof Node && menu.contains(event.target)) return;
    close();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') close();
  };
  for (const item of items) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'lsp-menu-item';
    row.setAttribute('role', 'menuitem');
    const label = document.createElement('span');
    label.textContent = item.label;
    row.append(label);
    if (item.hint) {
      const hint = document.createElement('span');
      hint.className = 'lsp-menu-hint';
      hint.textContent = item.hint;
      row.append(hint);
    }
    // Keep the editor's selection and focus: the action needs the position
    // the click resolved into, not wherever focus would land.
    row.addEventListener('mousedown', (event) => event.preventDefault());
    row.addEventListener('click', () => {
      close();
      item.run();
    });
    menu.append(row);
  }
  menu.style.left = '0px';
  menu.style.top = '0px';
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', close);
  window.addEventListener('resize', close);
}

function offsetFor(state: EditorState, position: LspPosition): number {
  const lineNumber = Math.min(Math.max(position.line + 1, 1), state.doc.lines);
  const line = state.doc.line(lineNumber);
  return Math.min(line.from + Math.max(position.character, 0), line.to);
}

function severityOf(value?: number): Diagnostic['severity'] {
  if (value === 1) return 'error';
  if (value === 2) return 'warning';
  if (value === 3) return 'info';
  if (value === 4) return 'hint';
  return 'info';
}

export function mapLspDiagnostics(state: EditorState, diagnostics: unknown): Diagnostic[] {
  if (!Array.isArray(diagnostics)) return [];
  return diagnostics
    .flatMap((raw): Diagnostic[] => {
      const diagnostic = raw as {
        range?: { start?: LspPosition; end?: LspPosition };
        severity?: number;
        message?: unknown;
        source?: unknown;
      };
      if (!diagnostic?.range?.start || !diagnostic.range.end) return [];
      const from = offsetFor(state, diagnostic.range.start);
      const to = Math.max(offsetFor(state, diagnostic.range.end), from);
      return [
        {
          from,
          to,
          severity: severityOf(diagnostic.severity),
          message: String(diagnostic.message ?? ''),
          source: typeof diagnostic.source === 'string' ? diagnostic.source : 'lsp',
        },
      ];
    })
    .slice(0, 200);
}

interface LspCompletionItem {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: string | { value: string };
  insertText?: string;
  textEdit?: {
    newText: string;
    range?: { start?: LspPosition; end?: LspPosition };
  };
  filterText?: string;
}

/**
 * How the item replaces text.
 *
 * `insertText` means "replace what the user typed" — CodeMirror's string apply
 * already replaces `result.from..cursor`, which is the word we matched on. A
 * `textEdit` instead names an exact range, and servers use that to replace
 * *less* than the word (member access after a dot, a template suffix). Ignoring
 * it leaves the prefix in place and produces `foo.foo`-style duplicates, so
 * the range wins whenever the server sent one.
 */
function completionApply(
  item: LspCompletionItem,
): string | ((view: EditorView) => void) {
  const edit = item.textEdit;
  if (!edit) return item.insertText ?? item.label;
  const text = edit.newText ?? item.insertText ?? item.label;
  const start = edit.range?.start;
  const end = edit.range?.end;
  if (!start || !end) return text;
  return (view) => {
    const from = offsetFor(view.state, start);
    const to = Math.max(offsetFor(view.state, end), from);
    view.dispatch({ changes: { from, to, insert: text } });
  };
}

function completionType(kind?: number): Completion['type'] {
  switch (kind) {
    case 2:
      return 'method';
    case 3:
    case 4:
      return 'function';
    case 5:
      return 'property';
    case 6:
      return 'variable';
    case 7:
      return 'class';
    case 8:
    case 13:
    case 22:
      return 'type';
    case 9:
      return 'namespace';
    case 14:
      return 'keyword';
    default:
      return 'text';
  }
}

function hoverText(result: unknown): string {
  const contents = (result as { contents?: unknown } | null | undefined)?.contents;
  if (!contents) return '';
  const one = (entry: unknown): string => {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object' && 'value' in entry) {
      return String((entry as { value: unknown }).value);
    }
    return '';
  };
  const text = Array.isArray(contents) ? contents.map(one).filter(Boolean).join('\n\n') : one(contents);
  return text
    .replace(/```[a-zA-Z0-9+#-]*\n?/g, '')
    .replace(/```/g, '')
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function lspExtensions(input: {
  file: string;
  workspaceId: string;
  languageId: string;
  onError: (message: string) => void;
}): Extension[] {
  const { file, workspaceId, languageId, onError } = input;
  const request = (method: string, params: Record<string, unknown>) =>
    sdk().request(method, { file, workspaceId, languageId, ...params });

  const completionSource = async (
    context: CompletionContext,
  ): Promise<CompletionResult | null> => {
    const word = context.matchBefore(/[\w$]*/);
    if (!word) return null;
    if (word.from === word.to && !context.explicit) return null;
    try {
      const result = await request('lsp.completion', {
        position: lspPosition(context.state, context.pos),
      });
      const items: LspCompletionItem[] = Array.isArray(result) ? result : (result?.items ?? []);
      if (items.length === 0) return null;
      return {
        from: word.from,
        options: items.slice(0, 500).map((item) => ({
          label: item.label,
          detail: item.detail,
          info:
            typeof item.documentation === 'string'
              ? item.documentation
              : item.documentation?.value,
          type: completionType(item.kind),
          apply: completionApply(item),
          filterText: item.filterText,
        })),
        validFor: /^[\w$]*$/,
      };
    } catch {
      return null;
    }
  };

  const goToDefinition = async (view: EditorView, pos: number): Promise<void> => {
    try {
      await request('lsp.definition', { position: lspPosition(view.state, pos) });
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };

  const rename = async (view: EditorView, pos: number): Promise<void> => {
    const word = view.state.wordAt(pos);
    const current = word ? view.state.sliceDoc(word.from, word.to) : '';
    const newName = await askName(current);
    if (newName === null || !newName.trim() || newName === current) return;
    try {
      const result = await request('lsp.rename', {
        position: lspPosition(view.state, pos),
        newName: newName.trim(),
      });
      if (!result?.ok) onError('重命名失败');
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };

  return [
    hoverTooltip(
      async (view, pos) => {
        let text = '';
        try {
          const result = await request('lsp.hover', {
            position: lspPosition(view.state, pos),
          });
          text = hoverText(result);
        } catch {
          return null;
        }
        if (!text) return null;
        return {
          pos,
          end: pos,
          above: true,
          create() {
            const dom = document.createElement('div');
            dom.className = 'lsp-hover';
            dom.textContent = text;
            return { dom };
          },
        };
      },
      { hideOnChange: true },
    ),
    // basicSetup already installs `autocompletion()`; the completion config is
    // a facet, so this later `override` replaces its default (word-based)
    // source instead of adding a second UI. Keep it after basicSetup.
    autocompletion({ override: [completionSource] }),
    keymap.of([
      {
        key: 'F12',
        run: (view) => {
          void goToDefinition(view, view.state.selection.main.head);
          return true;
        },
      },
      {
        key: 'F2',
        run: (view) => {
          void rename(view, view.state.selection.main.head);
          return true;
        },
      },
    ]),
    EditorView.domEventHandlers({
      mousedown: (event, view) => {
        if (event.button !== 0 || !(event.metaKey || event.ctrlKey)) return false;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos == null) return false;
        void goToDefinition(view, pos);
        return true;
      },
      // Reachable without knowing the shortcuts; the native menu offers
      // nothing this editor's users need.
      contextmenu: (event, view) => {
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos == null) return false;
        event.preventDefault();
        showMenu(
          [
            {
              label: '转到定义',
              hint: 'F12',
              run: () => void goToDefinition(view, pos),
            },
            {
              label: '重命名',
              hint: 'F2',
              run: () => void rename(view, pos),
            },
          ],
          event.clientX,
          event.clientY,
        );
        return true;
      },
    }),
  ];
}
