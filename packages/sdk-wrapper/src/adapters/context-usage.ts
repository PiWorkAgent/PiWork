/**
 * Context-window occupancy for a persisted session.
 *
 * Live runs get this from the SDK's `AgentSession.getContextUsage()`. Reopening
 * a session (app restart, switching conversations) has no live session — this
 * mirrors the same calculation on the session file so the occupancy bar can
 * show immediately instead of only after the next message: the latest valid
 * assistant usage is the measured context size (plus a char-based estimate of
 * whatever came after it), following the same projection/compaction rules the
 * SDK uses.
 */
import type { SessionEntry, SessionManager, SessionProjection } from '@earendil-works/pi-coding-agent';
import { calculateContextTokens, estimateTokens, getLatestCompactionEntry } from '@earendil-works/pi-coding-agent';
import type { ContextUsageInfo } from '@pi/types';
import { createModelRegistry, getSharedModelRuntime } from './model-runtime.js';

/** The model the next request would use: the projection's current model, else the last reply's. */
function currentModel(
  projection: SessionProjection,
  branchEntries: SessionEntry[],
): { provider?: string; modelId?: string } | undefined {
  if (projection.model?.modelId) return projection.model;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i] as any;
    if (entry.type === 'message' && entry.message?.role === 'assistant' && entry.message.model) {
      return { provider: entry.message.provider, modelId: entry.message.model };
    }
  }
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i] as any;
    if (entry.type === 'model_change' && entry.modelId) {
      return { provider: entry.provider, modelId: entry.modelId };
    }
  }
  return undefined;
}

/**
 * Context window of the conversation's model.
 *
 * Built-in providers resolve from the pi-ai catalog (Anthropic / OpenAI /
 * Google / DeepSeek / Groq / Mistral / OpenRouter / Bedrock / … all ship
 * there). Custom providers resolve from models.json — their `contextWindow`
 * is whatever the dialog saved; when it was never set the config default
 * (128k) applies, which is why the model list fetch now reads the window
 * from provider listings too.
 */
async function resolveContextWindow(provider?: string, modelId?: string): Promise<number> {
  if (!modelId) return 0;
  try {
    const runtime = await getSharedModelRuntime();
    const registry = createModelRegistry(runtime);
    try { await registry.refresh(); } catch { /* keep whatever the runtime already knows */ }
    const byProvider = provider ? registry.find(provider, modelId) : undefined;
    if (byProvider?.contextWindow) return byProvider.contextWindow;
    // The same id may be served by another provider id (or the session entry
    // may carry a display name); the window is a property of the catalog row.
    const all = registry.getAll();
    const byId = all.find((m) => m.id === modelId)
      ?? registry.getAvailable().find((m) => m.id === modelId);
    return byId?.contextWindow ?? 0;
  } catch {
    return 0;
  }
}

/** Same "can this usage be trusted?" rule as the SDK: aborted/error/zero usage is not. */
function trustedUsage(message: any): any | undefined {
  if (message?.role !== 'assistant' || !message.usage) return undefined;
  if (message.stopReason === 'aborted' || message.stopReason === 'error') return undefined;
  return calculateContextTokens(message.usage) > 0 ? message.usage : undefined;
}

/** Join the text parts of a message content (string or content blocks). */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text as string)
    .join('\n');
}

/**
 * The effective system prompt carried by the projection: later system entries
 * append content, patch `sections` by name (null removes), and add/remove
 * tools the same way the SDK's `getCurrentSystemMessage` replays them.
 */
function collapsedSystemMessage(messages: any[]): any | undefined {
  const parts: string[] = [];
  const sections = new Map<string, string>();
  const tools = new Map<string, unknown>();
  let seen = false;
  for (const message of messages) {
    if (message?.role !== 'system') continue;
    seen = true;
    const text = contentText(message.content);
    if (text.length > 0) parts.push(text);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else sections.set(name, value as string);
    }
    for (const tool of message.toolsRemoved ?? []) tools.delete((tool as any).name);
    for (const tool of message.toolsAdded ?? []) tools.set((tool as any).name, tool);
  }
  if (!seen) return undefined;
  return {
    role: 'system',
    content: parts.join('\n\n'),
    ...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
    ...(tools.size > 0 ? { toolsAdded: [...tools.values()] } : {}),
  };
}

/**
 * Tokens the next request would carry. Same shape as the SDK's
 * `estimateProjectedContextTokens`: the latest trusted assistant usage plus a
 * chars/4 estimate for messages after it; usage captured before a later
 * context_edit/compaction is stale and ignored, and with no trustworthy usage
 * the whole projection is estimated from text size.
 */
function estimateProjectedTokens(projection: SessionProjection, branchEntries: SessionEntry[]): number {
  const messages = projection.messages as any[];
  let lastUsageIndex = -1;
  let lastUsage: any;
  for (let i = messages.length - 1; i >= 0; i--) {
    const usage = trustedUsage(messages[i]);
    if (usage) {
      lastUsageIndex = i;
      lastUsage = usage;
      break;
    }
  }

  if (lastUsageIndex >= 0) {
    // Which entry produced the usage-bearing message? If a context edit or a
    // compaction came after it, the usage describes a context that no longer
    // exists.
    let projected = 0;
    let usageEntryId: string | undefined;
    for (const entry of projection.entries) {
      const next = projected + entry.messages.length;
      if (lastUsageIndex < next) {
        usageEntryId = entry.sourceEntry.id;
        break;
      }
      projected = next;
    }
    const usageEntryIndex = usageEntryId
      ? branchEntries.findIndex((entry) => entry.id === usageEntryId)
      : -1;
    let invalidatedAt = -1;
    for (let i = branchEntries.length - 1; i >= 0; i--) {
      const type = branchEntries[i].type;
      if (type === 'context_edit' || type === 'compaction') {
        invalidatedAt = i;
        break;
      }
    }
    if (usageEntryIndex > invalidatedAt) {
      let trailing = 0;
      for (let i = lastUsageIndex + 1; i < messages.length; i++) trailing += estimateTokens(messages[i]);
      return calculateContextTokens(lastUsage) + trailing;
    }
  }

  // No trustworthy usage yet (fresh context, or the last response failed):
  // estimate the whole projection from text size. System entries collapse
  // into one prompt first so repeated sections/tools are not double counted.
  const system = collapsedSystemMessage(messages);
  let tokens = system ? estimateTokens(system) : 0;
  for (const message of messages) {
    if (message.role !== 'system') tokens += estimateTokens(message);
  }
  return tokens;
}

/**
 * Occupancy for a computed context window. Exported separately from the
 * async wrapper so tests (and any caller that already knows the window) can
 * compute it without touching the model registry.
 */
export function contextUsageForWindow(
  sm: SessionManager,
  branchEntries: SessionEntry[],
  contextWindow: number,
): ContextUsageInfo | undefined {
  if (!contextWindow || contextWindow <= 0) return undefined;
  const projection = sm.buildSessionProjection();

  // After compaction, usage from a response that predates it describes the
  // pre-compaction context; until a response arrives in the compacted context
  // the count is unknown (the SDK's getContextUsage does the same).
  const latestCompaction = getLatestCompactionEntry(branchEntries);
  if (latestCompaction) {
    const usageEntryIds = new Set<string>();
    for (const entry of projection.entries) {
      if (entry.messages.some((message: any) => trustedUsage(message))) {
        usageEntryIds.add(entry.sourceEntry.id);
      }
    }
    const compactionIndex = branchEntries.findIndex((entry) => entry.id === latestCompaction.id);
    const hasPostCompactionUsage = branchEntries
      .slice(compactionIndex + 1)
      .some((entry) => usageEntryIds.has(entry.id));
    if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
  }

  const tokens = estimateProjectedTokens(projection, branchEntries);
  // An empty conversation carries no context yet — leave the bar absent
  // rather than drawing 0%.
  if (tokens <= 0) return undefined;
  return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
}

export async function computeContextUsage(
  sm: SessionManager,
  branchEntries: SessionEntry[],
): Promise<ContextUsageInfo | undefined> {
  const projection = sm.buildSessionProjection();
  const model = currentModel(projection, branchEntries);
  const contextWindow = await resolveContextWindow(model?.provider, model?.modelId);
  if (!contextWindow) return undefined;
  return contextUsageForWindow(sm, branchEntries, contextWindow);
}
