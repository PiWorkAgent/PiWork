/**
 * Agent tools the host contributes itself.
 *
 * Until now every agent tool came from a plugin, because plugins were the only
 * contributor. The context audit is different: it reports on the agent's own
 * kernel state, and routing it through the plugin trust boundary would mean
 * inventing a capability, a permission and a late-bound bridge so that
 * first-party code could read first-party state. The host may contribute tools
 * directly instead.
 *
 * `pluginId` is absent on these, which is deliberate: in the tool listing they
 * read as built-in, because that is what they are.
 */

import {
  ASK_TOOL_NAME,
  MAX_ASK_QUESTIONS,
  MAX_ASK_QUESTION_CHARS,
  MAX_TODO_ITEMS,
  PANELS_TOOL_NAME,
  TODO_PRIORITIES,
  TODO_STATUSES,
  TODO_TOOL_NAME,
  type AgentContextConfig,
  type AskAnswers,
  type AskOption,
  type AskQuestion,
  type PanelSnapshot,
  type PanelSnapshotTab,
  type TodoSnapshot,
  type TodoStatus,
} from '@pi/types';
import { formatAuditText } from '@pi/sdk-wrapper';
import type { FileIndexService } from './file-index/index';
import type { AskService } from './asks';
import { takeToolSession } from './plugins/session-context';
import { countTodos, type TodoService } from './todos';
import { toolContracts } from './tools/contracts';

/** Agent tool definition shape expected by createAgentSession({ customTools }). */
export interface AgentCustomTool {
  name: string;
  label: string;
  /** The plugin that contributed this tool. Absent for host-contributed tools. */
  pluginId?: string;
  description: string;
  parameters: unknown;
  /** From the manifest contribution — true = the tool only observes state. */
  readOnly?: boolean;
  /**
   * One-line trigger for the SDK's "Available tools" section. Custom tools
   * without this are omitted from that section entirely — only the schema
   * reaches the model — so the host fills it from the tool's contract or
   * description.
   */
  promptSnippet?: string;
  /** Extra behavior rules appended to the system prompt's Guidelines section. */
  promptGuidelines?: string[];
  /**
   * Passed through to the SDK's tool registry. A blocking tool asks for
   * 'sequential' so two calls in one assistant message cannot both paint a
   * question card at once.
   */
  executionMode?: 'sequential' | 'parallel';
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{
    content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType?: string }>;
    details: unknown;
  }>;
}

export interface HostAgentToolDeps {
  readContextConfig: (
    workspacePath: string,
    workspaceId?: string,
    sessionId?: string,
  ) => Promise<AgentContextConfig>;
  todoService: TodoService;
  askService: AskService;
  /**
   * The workspace the calling conversation is shown in. With several windows
   * there is no single "active workspace" any more: each window has its own,
   * so the answer is resolved from the session (or the focused window).
   */
  resolveWorkspace?: (sessionId: string | undefined) => { id: string; path: string } | null;
  /**
   * Ask the window showing the conversation what its right column holds. The
   * shell owns the panel store, so this is a round trip to the renderer; a
   * missing resolver (tests, the web build) makes `panels_list` report the
   * state as unavailable instead of failing the turn.
   */
  readPanelSnapshot?: (sessionId: string | undefined) => Promise<PanelSnapshot | null>;
  /** Workspace file map. Absent in tests and the web build. */
  fileIndex?: FileIndexService;
}

/**
 * The conversation a tool call belongs to.
 *
 * The SDK's custom-tool closure only receives the toolCallId; the permission
 * gate is the one place that sees both the call and its session, so it records
 * the pair on the way through. A miss means the tool ran outside a session
 * (direct invocation in a test) — 'default' is the SDK's own keyless bucket.
 */
function sessionForToolCall(toolCallId: string): string {
  return takeToolSession(toolCallId) ?? 'default';
}

export function createHostAgentTools(deps: HostAgentToolDeps): AgentCustomTool[] {
  const tools: AgentCustomTool[] = [
    createTodoTool(deps.todoService),
    createAskTool(deps.askService),
    {
      name: 'context_audit',
      label: 'context_audit',
      description:
        "Report the agent's standing context — the instruction block sent on every request, before any conversation. " +
        'Returns each part (system prompt, prompt files, context files, plugin docs, skills, tool schemas) with its ' +
        "character cost and the total against the model's context window. Use it when the user asks why the context " +
        'is filling up, what is costing tokens, or which installed plugin is expensive.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (toolCallId, params) => {
        const explicit = typeof params.workspacePath === 'string' ? params.workspacePath.trim() : '';
        // Pin the report to the calling conversation; otherwise a neighbouring
        // session in the same workspace can supply the tool list.
        const sessionId = takeToolSession(toolCallId);
        const workspace = explicit ? null : (deps.resolveWorkspace?.(sessionId) ?? null);
        const target = explicit || workspace?.path;
        if (!target) {
          throw new Error(
            'context_audit: no active workspace — open a workspace in the app, or pass workspacePath',
          );
        }
        const config = await deps.readContextConfig(
          target,
          explicit ? undefined : workspace?.id,
          explicit ? undefined : sessionId,
        );
        return {
          content: [{ type: 'text' as const, text: formatAuditText(config) }],
          details: {
            workspace: config.workspace.path,
            totals: config.totals,
            bySection: {
              base: config.sections.base.chars,
              appended: config.sections.appended.reduce((n, s) => n + s.chars, 0),
              contextFiles: config.sections.contextFiles.reduce((n, f) => n + f.chars, 0),
              skills: config.sections.skills.chars,
              tools: config.sections.tools.reduce((n, t) => n + t.schemaBytes, 0),
            },
            pluginDocs: config.pluginDocs,
          },
        };
      },
    },
    {
      name: PANELS_TOOL_NAME,
      label: PANELS_TOOL_NAME,
      readOnly: true,
      description:
        "List what is open in the app's right column for this conversation: each panel (plugin) and the tabs " +
        'inside it, with the file path or URL each tab is showing and which tab is focused. ' +
        "Open tabs are a strong signal of what the user is about to work on. Call this when they refer to " +
        "something by position instead of by name — '这个文件', '当前页面', '右边那个', 'the one I have open' — " +
        'before asking which one they mean or guessing from the file tree. Also check it before resolving a ' +
        'NAMED file or page with files_search, ls or a guessed path: if the tab is open, the exact path/URL ' +
        'is here and a filesystem search is wasted work. Useful before choosing whether to open a file ' +
        'yourself (files_open) or act in the browser.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (toolCallId) => {
        const sessionId = sessionForToolCall(toolCallId);
        const snapshot = await deps.readPanelSnapshot?.(sessionId);
        if (!snapshot) {
          return {
            content: [
              {
                type: 'text' as const,
                text: '右栏状态不可用：没有显示这个对话的窗口，或窗口没有响应。',
              },
            ],
            details: { available: false, sessionId },
          };
        }
        return {
          content: [{ type: 'text' as const, text: formatPanelSnapshot(snapshot) }],
          details: { available: true, sessionId, snapshot },
        };
      },
    },
    ...(deps.fileIndex
      ? [createWorkspaceSearchTool(deps.fileIndex, deps), createWorkspaceMapTool(deps.fileIndex, deps)]
      : []),
  ];
  for (const tool of tools) {
    tool.promptSnippet = toolContracts.snippetFor(tool.name, tool.description);
    const guidelines = toolContracts.guidelinesFor(tool.name);
    if (guidelines) tool.promptGuidelines = guidelines;
  }
  return tools;
}

// ── todotool ───────────────────────────────────────────────────────────

const TODO_STATUS_LABEL: Record<TodoStatus, string> = {
  pending: '待办',
  in_progress: '进行中',
  completed: '已完成',
  cancelled: '已取消',
};

function createTodoTool(todoService: TodoService): AgentCustomTool {
  return {
    name: TODO_TOOL_NAME,
    label: TODO_TOOL_NAME,
    readOnly: true,
    description:
      'Replace the working checklist for the current task. Use it when a task needs three or more distinct steps, ' +
      'or spans multiple files — write the list before the first step, then keep it current as you go. ' +
      'Do NOT use it for a single-step task, a question, or mere reading. ' +
      'Keep exactly one item in_progress at a time, and mark an item completed only after you have verified ' +
      'its result. Before you finish, leave no item pending or in_progress. ' +
      'This checklist is YOUR working memory for this task. It is not the user\'s planner: when the user asks ' +
      'you to remember, schedule, or be reminded of something, use the planner/reminder tool a plugin provides ' +
      '(if one is available), not this tool.',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: 'The complete list. Every call replaces the previous list wholesale.',
          maxItems: MAX_TODO_ITEMS,
          items: {
            type: 'object',
            properties: {
              content: {
                type: 'string',
                description: 'What the step is, in one short line.',
              },
              status: {
                type: 'string',
                enum: [...TODO_STATUSES],
                description: 'pending | in_progress | completed | cancelled. At most one in_progress.',
              },
              priority: {
                type: 'string',
                enum: [...TODO_PRIORITIES],
                description: 'Optional. low | medium | high.',
              },
            },
            required: ['content', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['todos'],
      additionalProperties: false,
    },
    execute: async (toolCallId, params) => {
      const sessionId = sessionForToolCall(toolCallId);
      const { snapshot, warnings } = todoService.apply(sessionId, params.todos, toolCallId);
      return {
        content: [{ type: 'text' as const, text: formatTodoResult(snapshot, warnings) }],
        details: {
          sessionId,
          todos: snapshot.todos,
          revision: snapshot.revision,
          updatedAt: snapshot.updatedAt,
          warnings,
        },
      };
    },
  };
}

function formatTodoResult(snapshot: TodoSnapshot, warnings: string[]): string {
  const { todos } = snapshot;
  if (todos.length === 0) {
    return warnings.length > 0 ? `任务清单已清空。\n\n注意：${warnings.join('；')}` : '任务清单已清空。';
  }
  const counts = countTodos(todos);
  const summary = [
    counts.in_progress ? `进行中 ${counts.in_progress}` : '',
    counts.pending ? `待办 ${counts.pending}` : '',
    counts.completed ? `已完成 ${counts.completed}` : '',
    counts.cancelled ? `已取消 ${counts.cancelled}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const lines = todos.map(
    (todo) => `- [${TODO_STATUS_LABEL[todo.status]}] ${todo.content}`,
  );
  let text = `任务清单已更新：${todos.length} 项（${summary}）\n${lines.join('\n')}`;
  if (warnings.length > 0) text += `\n\n注意：${warnings.join('；')}`;
  return text;
}

// ── workspace_search / workspace_map ────────────────────────────────────

const WORKSPACE_SEARCH_TOOL = 'workspace_search';
const WORKSPACE_MAP_TOOL = 'workspace_map';

/** The workspace the calling conversation belongs to, or a clear failure. */
function requireWorkspace(deps: HostAgentToolDeps, toolCallId: string, toolName: string) {
  const sessionId = sessionForToolCall(toolCallId);
  const workspace = deps.resolveWorkspace?.(sessionId) ?? null;
  if (!workspace) {
    throw new Error(`${toolName}: 没有活动工作区。请先打开一个工作区。`);
  }
  return workspace;
}

function createWorkspaceSearchTool(fileIndex: FileIndexService, deps: HostAgentToolDeps): AgentCustomTool {
  return {
    name: WORKSPACE_SEARCH_TOOL,
    label: WORKSPACE_SEARCH_TOOL,
    readOnly: true,
    description:
      'Search the workspace file map by meaning or keyword. The map holds one line per file — its path, ' +
      'what the file is, and key names inside it — so this finds files even when the file name does not ' +
      'describe the content, and it covers Office/PDF files that grep cannot read. Returns paths plus ' +
      'summaries only: call read on a result to see the actual content. Prefer this when the user describes ' +
      'what a file is about; use grep/find when they give an exact symbol, string or file name.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural-language description ("启明的报价表", "处理登录的代码") or keywords.',
        },
        limit: {
          type: 'number',
          minimum: 1,
          maximum: 20,
          description: 'Maximum results; default 8.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    execute: async (toolCallId, params) => {
      const workspace = requireWorkspace(deps, toolCallId, WORKSPACE_SEARCH_TOOL);
      const query = typeof params.query === 'string' ? params.query.trim() : '';
      if (!query) throw new Error('workspace_search: query 不能为空');
      const limit =
        typeof params.limit === 'number' && Number.isFinite(params.limit)
          ? Math.max(1, Math.min(20, Math.round(params.limit)))
          : 8;

      const hits = await fileIndex.search(workspace.path, query, limit);
      const status = fileIndex.status(workspace.path);
      const footer =
        status.state === 'indexing'
          ? `\n\n（索引仍在建立：${status.indexed}/${status.total}，稍后结果会更完整。）`
          : '';
      const text =
        hits.length === 0
          ? `文件地图里没有找到与「${query}」匹配的文件。可以换个说法，或用 find/grep 按文件名和内容查找。${footer}`
          : [
              `文件地图命中 ${hits.length} 个（路径相对工作区）：`,
              ...hits.map((hit) => `- ${hit.path} — ${hit.summary}`),
              '',
              '下一步：用 read 读取需要的文件，再用 edit/write 修改。',
            ].join('\n') + footer;

      return {
        content: [{ type: 'text' as const, text }],
        details: {
          query,
          workspace: workspace.path,
          hits,
          indexState: status.state,
        },
      };
    },
  };
}

function createWorkspaceMapTool(fileIndex: FileIndexService, deps: HostAgentToolDeps): AgentCustomTool {
  return {
    name: WORKSPACE_MAP_TOOL,
    label: WORKSPACE_MAP_TOOL,
    readOnly: true,
    description:
      'List files in the workspace (or one directory) with a one-line description of each, without reading ' +
      'their contents. Use it at the start of a task to see what exists, or before asking the user where a ' +
      'file lives. Prefer workspace_search when you already know what you are looking for.',
    parameters: {
      type: 'object',
      properties: {
        directory: {
          type: 'string',
          description: 'Workspace-relative directory (e.g. "src/auth"). Omit for the whole workspace.',
        },
        depth: {
          type: 'number',
          minimum: 1,
          maximum: 6,
          description: 'Path segments below `directory` to include; default 6 (all).',
        },
      },
      additionalProperties: false,
    },
    execute: async (toolCallId, params) => {
      const workspace = requireWorkspace(deps, toolCallId, WORKSPACE_MAP_TOOL);
      const directory = typeof params.directory === 'string' ? params.directory : undefined;
      const depth =
        typeof params.depth === 'number' && Number.isFinite(params.depth)
          ? Math.max(1, Math.min(6, Math.round(params.depth)))
          : 6;
      const text = await fileIndex.map(workspace.path, { directory, depth });
      return {
        content: [{ type: 'text' as const, text }],
        details: { workspace: workspace.path, directory: directory ?? '', depth },
      };
    },
  };
}

// ── panels_list ─────────────────────────────────────────────────────────

function paramString(params: Record<string, unknown> | undefined, key: string): string {
  const value = params?.[key];
  return typeof value === 'string' ? value : '';
}

/** The tab's human label: its own title, else the file/URL it holds. */
function tabLabel(tab: PanelSnapshotTab): string {
  const title = (tab.tabTitle ?? '').trim();
  if (title) return title;
  const file = paramString(tab.params, 'file');
  if (file) return file.split(/[\\/]/).pop() || file;
  const url = paramString(tab.params, 'url');
  if (url) return url;
  return tab.panelTitle;
}

/** Params the host uses internally; they mean nothing to a model. */
const INTERNAL_PARAM_KEYS = new Set(['engineTabId']);

/** The actionable target — the path/URL the tab is showing. */
function tabDetail(tab: PanelSnapshotTab): string {
  const file = paramString(tab.params, 'file');
  if (file) return file;
  const url = paramString(tab.params, 'url');
  if (url) return url;
  if (!tab.params) return '';
  const visible = Object.fromEntries(
    Object.entries(tab.params).filter(([key]) => !INTERNAL_PARAM_KEYS.has(key)),
  );
  if (Object.keys(visible).length === 0) return '';
  try {
    const json = JSON.stringify(visible);
    if (!json || json === '{}') return '';
    return json.length > 300 ? `${json.slice(0, 299)}…` : json;
  } catch {
    return '';
  }
}

/**
 * The model-facing text: one block per panel, one line per tab, the focused
 * tab marked. Paths are full so a later read/open needs no guessing.
 */
function formatPanelSnapshot(snapshot: PanelSnapshot): string {
  const away = snapshot.onScreen
    ? ''
    : '\n（这个对话目前不在屏幕上；下面是它离开时右栏保留的标签。）';

  if (snapshot.tabs.length === 0) {
    return (
      (snapshot.columnOpen ? '右栏没有打开任何面板。' : '右栏已收起，没有打开任何面板。') + away
    );
  }

  const groups = new Map<string, PanelSnapshotTab[]>();
  for (const tab of snapshot.tabs) {
    const list = groups.get(tab.panelId);
    if (list) list.push(tab);
    else groups.set(tab.panelId, [tab]);
  }

  const lines = [`右栏打开了 ${groups.size} 个面板 / ${snapshot.tabs.length} 个标签：`];
  for (const [panelId, tabs] of groups) {
    const first = tabs[0]!;
    const plugin = first.pluginId ? `（${first.pluginId}）` : '';
    lines.push(`- ${first.panelTitle || panelId}${plugin}`);
    for (const tab of tabs) {
      const label = tabLabel(tab);
      const detail = tabDetail(tab);
      const detailText = detail && detail !== label ? ` — ${detail}` : '';
      lines.push(`  ${tab.focused ? '[当前] ' : ''}${label}${detailText}`);
    }
  }
  if (!snapshot.columnOpen && snapshot.onScreen) {
    lines.push('（右栏当前是收起的；标签仍然算打开。）');
  }
  return lines.join('\n') + away;
}

// ── asktool ────────────────────────────────────────────────────────────

function createAskTool(askService: AskService): AgentCustomTool {
  return {
    name: ASK_TOOL_NAME,
    label: ASK_TOOL_NAME,
    readOnly: true,
    // Two asks in one batch must not overlap: the renderer shows one card at
    // a time, and the second would otherwise queue invisibly.
    executionMode: 'sequential',
    description:
      'Ask the user one or more questions and wait for the answer. ' +
      'Use it only when a decision you cannot make blocks progress — an ambiguous requirement, a choice between ' +
      'approaches the user has not stated, or a preference that changes the result. Do not use it to confirm ' +
      'something you are already sure of, and do not ask for information you can obtain with your own tools. ' +
      'Ask everything you need in ONE call; four questions is usually the practical maximum even though the ' +
      'schema allows more. Every question must offer at least one option; a free-text "other" answer is always ' +
      'available to the user. If a question is skipped (the answer is blank), continue the task with a sensible ' +
      'default — do not re-ask it in the same turn.',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ASK_QUESTIONS,
          items: {
            type: 'object',
            properties: {
              question: {
                type: 'string',
                maxLength: MAX_ASK_QUESTION_CHARS,
                description: 'The question, one short sentence.',
              },
              options: {
                type: 'array',
                minItems: 1,
                description: 'The choices. A plain string is a label with no description.',
                items: {
                  anyOf: [
                    { type: 'string' },
                    {
                      type: 'object',
                      properties: {
                        label: { type: 'string' },
                        description: { type: 'string' },
                      },
                      required: ['label'],
                      additionalProperties: false,
                    },
                  ],
                },
              },
              multiSelect: {
                type: 'boolean',
                description: 'True for checkboxes (several answers allowed); default is a single choice.',
              },
            },
            required: ['question', 'options'],
            additionalProperties: false,
          },
        },
      },
      required: ['questions'],
      additionalProperties: false,
    },
    execute: async (toolCallId, params, signal) => {
      const questions = normalizeAskQuestions(params.questions);
      const sessionId = sessionForToolCall(toolCallId);
      const outcome = await askService.ask({ sessionId, toolCallId, questions, signal });
      return {
        content: [
          {
            type: 'text' as const,
            text: formatAskResult(questions, outcome.answers, outcome.cancelled),
          },
        ],
        details: {
          requestId: outcome.requestId,
          sessionId,
          questions,
          answers: outcome.answers,
          cancelled: outcome.cancelled,
        },
      };
    },
  };
}

/**
 * Validate before anything reaches the renderer.
 *
 * A malformed call must fail as a tool error (`isError`) rather than paint a
 * half-broken card: the model can see the error and fix its arguments, while
 * a user staring at a card with no options cannot. Throwing is the SDK's
 * error path for host tools.
 */
function normalizeAskQuestions(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`asktool: questions 必须是 1..${MAX_ASK_QUESTIONS} 项的数组`);
  }
  if (raw.length > MAX_ASK_QUESTIONS) {
    throw new Error(`asktool: 一次最多问 ${MAX_ASK_QUESTIONS} 个问题（收到 ${raw.length} 个）`);
  }

  return raw.map((entry, index) => {
    const n = index + 1;
    if (!entry || typeof entry !== 'object') {
      throw new Error(`asktool: 第 ${n} 题必须是对象`);
    }
    const q = entry as Record<string, unknown>;
    const question = typeof q.question === 'string' ? q.question.trim() : '';
    if (!question) throw new Error(`asktool: 第 ${n} 题缺少 question`);
    if (question.length > MAX_ASK_QUESTION_CHARS) {
      throw new Error(
        `asktool: 第 ${n} 题的 question 超过 ${MAX_ASK_QUESTION_CHARS} 字（${question.length} 字）`,
      );
    }

    if (!Array.isArray(q.options) || q.options.length === 0) {
      throw new Error(`asktool: 第 ${n} 题至少要有一个 option`);
    }
    const seen = new Set<string>();
    const options: AskOption[] = q.options.map((option, optionIndex) => {
      const normalized = normalizeAskOption(option, n, optionIndex + 1);
      if (seen.has(normalized.label)) {
        throw new Error(`asktool: 第 ${n} 题的选项「${normalized.label}」重复`);
      }
      seen.add(normalized.label);
      return normalized;
    });

    if (q.multiSelect != null && typeof q.multiSelect !== 'boolean') {
      throw new Error(`asktool: 第 ${n} 题的 multiSelect 必须是布尔值`);
    }

    return { question, options, multiSelect: q.multiSelect === true };
  });
}

function normalizeAskOption(raw: unknown, questionNo: number, optionNo: number): AskOption {
  if (typeof raw === 'string') {
    const label = raw.trim();
    if (!label) throw new Error(`asktool: 第 ${questionNo} 题的第 ${optionNo} 个选项是空字符串`);
    return { label };
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error(`asktool: 第 ${questionNo} 题的第 ${optionNo} 个选项必须是字符串或 {label, description}`);
  }
  const option = raw as Record<string, unknown>;
  const label = typeof option.label === 'string' ? option.label.trim() : '';
  if (!label) {
    throw new Error(`asktool: 第 ${questionNo} 题的第 ${optionNo} 个选项缺少 label`);
  }
  const description =
    typeof option.description === 'string' && option.description.trim()
      ? option.description.trim()
      : undefined;
  return { label, ...(description ? { description } : {}) };
}

/**
 * The deterministic text the model sees.
 *
 * One line per question, null answers left blank exactly as the contract says.
 * The trailing note exists because a blank line is ambiguous on its own — the
 * model must read it as "skipped", not "answered with nothing".
 */
function formatAskResult(questions: AskQuestion[], answers: AskAnswers, cancelled: boolean): string {
  if (cancelled) return '用户中止了本轮，所有问题都没有回答。';

  const lines = questions.map((q, i) => {
    const answer = answers[i];
    return `${q.question}：${answer && answer.length > 0 ? answer.join('、') : ''}`;
  });
  const text = lines.join('\n---\n');
  const anyBlank = answers.some((answer) => !answer || answer.length === 0);
  return anyBlank ? `${text}\n\n（留空的题目表示用户跳过了。）` : text;
}
