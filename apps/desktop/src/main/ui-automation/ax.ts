import type { UiAxNode } from '@pi/types';

/**
 * Chrome DevTools Protocol accessibility nodes, pruned into something a model
 * can read and act on.
 *
 * The AX tree is the same interface a screen reader uses: roles, names,
 * states, and an opaque node id that can be mapped back to a DOM node. That is
 * what makes this automation objective and stable — no CSS selectors, no
 * pixel coordinates, no per-button mapping.
 */

/** The subset of `Accessibility.getFullAXTree`'s node this module reads. */
export interface RawAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  description?: { value?: string };
  value?: { value?: unknown };
  properties?: Array<{ name?: string; value?: { value?: unknown } }>;
  childIds?: string[];
  backendDOMNodeId?: number;
}

/** A ref that survived into this snapshot, for `ui_act` resolution. */
export interface AxRefTarget {
  backendNodeId: number;
  role: string;
  name: string;
  disabled: boolean;
  value?: string;
}

export interface AxSnapshot {
  /** Compact indented tree; what the model reads. */
  tree: string;
  /** Structured tree, for tooling/details. */
  nodes: UiAxNode[];
  /** Refs present in this snapshot. */
  refs: Map<string, AxRefTarget>;
  lines: string[];
  truncated: boolean;
  /** Stable text of the tree, used to wait for the UI to settle. */
  signature: string;
}

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'treeitem',
  'gridcell',
  'cell',
  'columnheader',
  'rowheader',
  'scrollbar',
]);

const SEMANTIC_ROLES = new Set([
  'dialog',
  'alertdialog',
  'heading',
  'navigation',
  'main',
  'banner',
  'complementary',
  'form',
  'search',
  'menu',
  'menubar',
  'tablist',
  'list',
  'listitem',
  'table',
  'row',
  'tree',
  'toolbar',
  'status',
  'alert',
  'tooltip',
  'progressbar',
]);

const MAX_TREE_CHARS = 8_000;
const MAX_NAME_CHARS = 160;

interface WalkOptions {
  interactiveOnly: boolean;
  maxNodes: number;
  refFor: (backendNodeId: number) => string;
}

function prop(node: RawAxNode, name: string): unknown {
  return node.properties?.find((entry) => entry.name === name)?.value?.value;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function trimmedName(node: RawAxNode): string {
  const name = stringValue(node.name?.value) ?? stringValue(node.description?.value) ?? '';
  return name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_CHARS);
}

function redactedValue(node: RawAxNode, role: string, name: string): string | undefined {
  const value = stringValue(node.value?.value);
  if (value === undefined) return undefined;
  // Never send a password/credential field's value to the model. AX exposes a
  // `protected` property for password inputs; the name heuristic covers older
  // renderers that omit it.
  const protectedField =
    prop(node, 'protected') === true || /密码|口令|密钥|password|passwd|secret|token/i.test(name);
  if (protectedField && (role === 'textbox' || role === 'searchbox')) return '•••';
  return value;
}

function shouldInclude(node: RawAxNode, options: WalkOptions): boolean {
  if (node.ignored === true) return false;
  const role = stringValue(node.role?.value) ?? '';
  if (!role || role === 'generic' || role === 'none' || role === 'InlineTextBox') return false;
  if (INTERACTIVE_ROLES.has(role) || SEMANTIC_ROLES.has(role)) return true;
  if (!options.interactiveOnly && role === 'StaticText') {
    return trimmedName(node).length > 0;
  }
  return role === 'heading';
}

function isActionable(role: string): boolean {
  return INTERACTIVE_ROLES.has(role);
}

function lineFor(
  node: RawAxNode,
  role: string,
  name: string,
  ref: string | null,
  value: string | undefined,
): string {
  const bits = [`${ref ? `[${ref}] ` : ''}${role}`];
  if (name) bits.push(JSON.stringify(name));
  if (value !== undefined) bits.push(`value=${JSON.stringify(value)}`);

  const checked = prop(node, 'checked');
  if (checked === true) bits.push('[checked]');
  else if (checked === 'mixed') bits.push('[mixed]');
  if (prop(node, 'disabled') === true) bits.push('[disabled]');
  if (prop(node, 'focused') === true) bits.push('[focused]');
  const selected = prop(node, 'selected');
  if (selected === true && (role === 'tab' || role === 'option')) bits.push('[current]');
  const expanded = prop(node, 'expanded');
  if (expanded === true) bits.push('[expanded]');
  else if (expanded === false) bits.push('[collapsed]');
  return bits.join(' ');
}

/**
 * Build the pruned tree.
 *
 * `refFor` is supplied by the service so a ref stays tied to the same DOM
 * backend node across snapshots until navigation — a ref the model saw in one
 * observation keeps meaning the same element in the next action.
 */
export function buildAxSnapshot(raw: RawAxNode[], options: WalkOptions): AxSnapshot {
  const byId = new Map<string, RawAxNode>();
  for (const node of raw) byId.set(node.nodeId, node);

  const childIds = new Set<string>();
  for (const node of raw) for (const id of node.childIds ?? []) childIds.add(id);
  const roots = raw.filter((node) => !childIds.has(node.nodeId));

  const lines: string[] = [];
  const nodes: UiAxNode[] = [];
  const refs = new Map<string, AxRefTarget>();
  let count = 0;
  let chars = 0;
  let truncated = false;

  const walk = (nodeId: string, depth: number, parent: UiAxNode | null): void => {
    if (truncated) return;
    const node = byId.get(nodeId);
    if (!node) return;

    const included = shouldInclude(node, options);
    let nextDepth = depth;
    let nextParent = parent;

    if (included) {
      if (count >= options.maxNodes) {
        truncated = true;
        return;
      }
      const role = stringValue(node.role?.value) ?? 'unknown';
      const name = trimmedName(node);
      const value = redactedValue(node, role, name);
      const backendNodeId = node.backendDOMNodeId;

      let ref: string | null = null;
      if (isActionable(role) && typeof backendNodeId === 'number') {
        ref = options.refFor(backendNodeId);
        refs.set(ref, {
          backendNodeId,
          role,
          name,
          disabled: prop(node, 'disabled') === true,
          ...(value !== undefined ? { value } : {}),
        });
      }

      const ui: UiAxNode = {
        ref: ref ?? '',
        role,
        name,
        ...(value !== undefined ? { value } : {}),
        ...(prop(node, 'checked') === true ? { checked: true } : {}),
        ...(prop(node, 'disabled') === true ? { disabled: true } : {}),
        ...(prop(node, 'focused') === true ? { focused: true } : {}),
        ...(prop(node, 'selected') === true ? { current: true } : {}),
        ...(prop(node, 'expanded') === true
          ? { expanded: true }
          : prop(node, 'expanded') === false
            ? { expanded: false }
            : {}),
        ...(node.description?.value ? { description: stringValue(node.description.value) } : {}),
        ...(parent ? {} : {}),
      };

      if (parent) {
        parent.children = parent.children ?? [];
        parent.children.push(ui);
      } else {
        nodes.push(ui);
      }

      const line = lineFor(node, role, name, ref, value);
      if (chars + line.length > MAX_TREE_CHARS) {
        truncated = true;
        return;
      }
      chars += line.length;
      lines.push(`${'  '.repeat(depth)}${line}`);
      count += 1;
      nextDepth = depth + 1;
      nextParent = ui;
    }

    for (const child of node.childIds ?? []) {
      walk(child, nextDepth, nextParent);
      if (truncated) return;
    }
  };

  const rootsToWalk = roots.length > 0 ? roots : raw.slice(0, 1);
  for (const root of rootsToWalk) {
    walk(root.nodeId, 0, null);
    if (truncated) break;
  }

  return {
    tree: lines.join('\n'),
    nodes,
    refs,
    lines,
    truncated,
    signature: lines.map((line) => line.replace(/^\[[^\]]+\]\s*/, '')).join('\n'),
  };
}

function normalize(line: string): string {
  return line.trim();
}

function lineName(line: string): string {
  const match = /"[^"]*"/.exec(line);
  return match ? match[0] : line;
}

/** The value= payload of a line, quoted, or undefined. */
function lineValue(line: string): string | undefined {
  const match = /value=("(?:[^"\\]|\\.)*")/.exec(line);
  return match?.[1];
}

/** A short, model-readable account of what changed between two snapshots. */
export function diffAxTrees(before: string[], after: string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of after) {
    const n = counts.get(line) ?? 0;
    if (n > 0) counts.set(line, n - 1);
    else added.push(line);
  }
  for (const line of before) {
    const n = counts.get(line) ?? 0;
    if (n > 0) {
      removed.push(line);
      counts.set(line, n - 1);
    }
  }

  const messages: string[] = [];
  const push = (message: string): void => {
    if (!messages.includes(message) && messages.length < 6) messages.push(message);
  };

  for (const line of added) {
    if (/^(dialog|alertdialog)\b/.test(normalize(line))) {
      push(`出现对话框 ${lineName(line)}`);
    }
  }
  for (const line of added) {
    if (line.includes('[focused]')) {
      push(`焦点在 ${lineName(line)}`);
    }
  }
  const addedValueLines = added.filter((line) => line.includes('value='));
  for (const line of addedValueLines) {
    push(`值变为 ${lineValue(line) ?? lineName(line)}`);
  }
  for (const line of removed) {
    if (!line.includes('value=')) continue;
    const name = lineName(line);
    const replaced = addedValueLines.some((candidate) => lineName(candidate) === name);
    if (replaced) continue;
    const stillThere = after.some((candidate) => lineName(candidate) === name);
    if (stillThere) {
      push(`值已清空（原 ${lineValue(line) ?? name}）`);
    }
  }
  for (const line of added) {
    if (line.includes('[current]')) {
      push(`当前选中 ${lineName(line)}`);
    }
  }
  if (messages.length === 0) {
    if (added.length === 0 && removed.length === 0) push('界面没有可见变化');
    else push(`界面更新：新增 ${added.length} 项，消失 ${removed.length} 项`);
  }
  return messages;
}
