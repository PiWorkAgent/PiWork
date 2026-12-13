import { useRef, useMemo, useState, useCallback, useEffect, useLayoutEffect } from 'react';
import { useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { Virtuoso, VirtuosoHandle } from 'react-virtuoso';
import { ArrowDown, MessageSquare } from 'lucide-react';
import { useSDK } from '@/hooks/use-sdk';
import { useUIStore } from '@/stores/ui-store';
import { useBuiltinModelsQuery, useVoiceSettingsQuery, hasVoiceApi } from '@/lib/voice/voice-client';
import { stopSpeaking, useVoicePlaybackStore } from '@/stores/voice-playback-store';
import { useComposerStore } from '@/stores/composer-store';
import { useCommandOutputStore } from '@/stores/command-output-store';
import { usePluginStore } from '@/stores/plugin-store';
import { stripAppendedContext } from '@/lib/quote-helpers';
import { activateSession } from '@/lib/window-actions';
import { suppressedToolCards } from '@/lib/tool-card-collapse';
import { pluginCoveredPaths } from '@/lib/plugin-card-paths';
import { MessageBubble } from './message-bubble';
import { PluginMessageBubble } from './plugin-message-bubble';
import { ChatMinimap } from './chat-minimap';
import { EmptyChat, FailedSessionChat, NoWorkspaceChat, PreparingSessionChat } from './empty-chat';
import { StreamingIndicator } from './streaming-indicator';
import { StreamErrorMessage } from './stream-error-message';
import { LoadingSpinner } from '@/components/common/loading-spinner';
import { ErrorState } from '@/components/common/error-state';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { Message, UserMessage, ContentBlock, TokenUsage, ToolCallBlock, PluginMessage, Attachment } from '@pi/types';
import type { AssistantMessage } from '@pi/types';
import { toast } from '@/stores/toast-store';
import { usePermissionStore } from '@/stores/permission-store';
import { useAskStore } from '@/stores/ask-store';
import { useI18n, type MessageKey } from '@/i18n';
import { PermissionRequestCard } from './permission-request-card';
import { AskCard } from './ask-card';

/** Shared empty map so non-active messages keep a stable prop identity. */
const EMPTY_TOOL_TIMINGS = new Map<string, number>();

/**
 * The attachments a user message can be sent with again.
 *
 * Images travel as bytes (they were stored with the message); files travel as
 * their workspace path, which the composer's save step references in place
 * instead of copying. A replayed turn does not need the files — main sends the
 * stored prompt verbatim, references included — so it asks for images only.
 */
function messageAttachments(message: UserMessage, includeFiles: boolean): Attachment[] {
  const attachments: Attachment[] = [];
  const now = new Date().toISOString();
  message.blocks.forEach((block, index) => {
    if (block.type === 'image' && block.data) {
      attachments.push({
        id: `edit-${message.id}-${index}`,
        name: block.content || `image-${index + 1}.png`,
        type: 'image',
        size: 0,
        mimeType: block.mimeType || 'image/png',
        status: 'ready',
        data: block.data,
        createdAt: now,
      });
    } else if (includeFiles && block.type === 'file' && block.workspacePath) {
      const mime = block.mimeType || 'application/octet-stream';
      attachments.push({
        id: `edit-${message.id}-${index}`,
        name: block.fileName || block.content,
        type: mime === 'application/pdf' ? 'pdf' : 'other',
        size: block.fileSize ?? 0,
        mimeType: mime,
        status: 'ready',
        sourcePath: block.workspacePath,
        createdAt: now,
      });
    }
  });
  return attachments;
}

// ----------------------------------------------------------------
// Types
// ----------------------------------------------------------------

interface DateSeparator {
  type: 'date_separator';
  id: string;
  label: string;
}

type ChatItem = DateSeparator | Message;

function isDateSeparator(item: ChatItem): item is DateSeparator {
  return 'type' in item && item.type === 'date_separator';
}

// ----------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------

/** Format a date into Today / Yesterday / locale string */
function formatDateLabel(
  dateStr: string,
  t: (key: MessageKey) => string,
  language: 'zh' | 'en',
): string {
  const d = new Date(dateStr);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.round((today.getTime() - target.getTime()) / 86400000);

  if (diffDays === 0) return t('今天');
  if (diffDays === 1) return t('昨天');
  return d.toLocaleDateString(language === 'en' ? 'en' : 'zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

/**
 * Insert date separators between messages that fall on different days.
 */
function addDateSeparators(
  messages: Message[],
  t: (key: MessageKey) => string,
  language: 'zh' | 'en',
): ChatItem[] {
  const result: ChatItem[] = [];
  let lastDate = '';

  for (const msg of messages) {
    const msgDate = msg.createdAt.split('T')[0];
    if (msgDate !== lastDate) {
      lastDate = msgDate;
      result.push({
        type: 'date_separator',
        id: `date_${msgDate}`,
        label: formatDateLabel(msg.createdAt, t, language),
      });
    }
    result.push(msg);
  }

  return result;
}

/**
 * Create a synthetic streaming message from live blocks and usage info.
 * Uses a stable timestamp captured at stream start, and the run's id — the
 * transcript message it turns into on completion carries the same id, so the
 * reader swaps content in place instead of unmounting the reply.
 */
function makeStreamingMessage(
  blocks: ContentBlock[],
  usage: TokenUsage | undefined,
  createdAt: string,
  id: string,
): Message {
  return {
    id,
    sessionId: '',
    role: 'assistant',
    status: 'streaming',
    content: blocks.filter((b) => b.type === 'text').map((b) => b.content).join(''),
    // Exclude file blocks during streaming; they appear after completion.
    blocks: blocks.filter((b) => b.type !== 'file'),
    usage,
    createdAt,
    updatedAt: new Date().toISOString(),
  } as AssistantMessage;
}

/**
 * The fallback host for approval requests.
 *
 * The inline approval card lives inside the waiting tool call's block — but
 * that block only exists in the timeline while its streaming chunks do. After
 * a renderer reload or a session switch the blocks are gone, while main's gate
 * is still holding the call: without a second mount point the agent would stay
 * blocked forever with nothing on screen to answer. Anything in the pending
 * map that no visible tool-call block claims renders here, above the composer.
 */
function PendingApprovalFallback({ hostedToolCallIds }: { hostedToolCallIds: Set<string> }) {
  const pendingByToolCall = usePermissionStore((s) => s.pendingByToolCall);
  const activeSessionId = useUIStore((s) => s.activeSessionId);
  // Only this conversation's requests: a background run's approval must not
  // appear — or be answerable — from another conversation's page.
  const orphaned = Object.values(pendingByToolCall).filter(
    (req) =>
      req.sessionId === activeSessionId && !hostedToolCallIds.has(req.toolCallId),
  );
  if (orphaned.length === 0) return null;
  return (
    <div className="mx-4 mb-2 flex flex-col gap-2">
      {orphaned.map((req) => (
        <div
          key={req.requestId}
          data-permission-fallback={req.requestId}
          className="overflow-hidden rounded-md border border-amber-400/50 shadow-xs"
        >
          <PermissionRequestCard request={req} />
        </div>
      ))}
    </div>
  );
}

/**
 * The fallback host for `asktool` questions.
 *
 * Same reason as the approval fallback: after a reload or a session switch the
 * streaming tool-call block that owns the card is gone, but main is still
 * holding the agent turn open. Only requests belonging to the visible
 * conversation are mounted here — a question from another session must not
 * take over this one.
 */
function PendingAskFallback({ hostedToolCallIds }: { hostedToolCallIds: Set<string> }) {
  const requests = useAskStore((s) => s.requests);
  const activeSessionId = useUIStore((s) => s.activeSessionId);
  const orphaned = Object.values(requests).filter(
    (req) =>
      (!activeSessionId || req.sessionId === activeSessionId) &&
      !hostedToolCallIds.has(req.toolCallId),
  );
  if (orphaned.length === 0) return null;
  return (
    <div className="mx-4 mb-2 flex flex-col gap-2">
      {orphaned.map((req) => (
        <div
          key={req.requestId}
          data-ask-fallback={req.requestId}
          className="overflow-hidden rounded-lg border border-border bg-card shadow-xs"
        >
          <AskCard request={req} />
        </div>
      ))}
    </div>
  );
}

// ----------------------------------------------------------------
// Component
// ----------------------------------------------------------------

export function ChatTimeline() {
  const { t, language } = useI18n();
  const sdk = useSDK();
  const queryClient = useQueryClient();
  const activeSessionId = useUIStore((s) => s.activeSessionId);
  const activeWorkspaceId = useUIStore((s) => s.activeWorkspaceId);
  const sessionBootstrapStatus = useUIStore((s) => s.sessionBootstrapStatus);
  const sessionBootstrapError = useUIStore((s) => s.sessionBootstrapError);
  const retrySessionBootstrap = useUIStore((s) => s.retrySessionBootstrap);
  const mutedPlugins = usePluginStore((s) => s.mutedPlugins);
  const isStreaming = useComposerStore((s) => s.isStreaming);
  const streamingRunId = useComposerStore((s) => s.streamingRunId);
  const streamingBlocks = useComposerStore((s) => s.streamingBlocks);
  const streamingUsage = useComposerStore((s) => s.streamingUsage);
  const messageTiming = useComposerStore((s) => s.messageTiming);
  const toolTimings = useComposerStore((s) => s.toolTimings);
  const streamError = useComposerStore((s) => s.streamError);
  const failedDraftSessionId = useComposerStore((s) => s.failedDraftSessionId);
  const composerDraft = useComposerStore((s) => s.value);
  const scrollToBottomTrigger = useComposerStore((s) => s.scrollToBottomTrigger);
  const setTriggerSend = useComposerStore((s) => s.setTriggerSend);
  const setPendingBranch = useComposerStore((s) => s.setPendingBranch);
  const setEditingMessage = useComposerStore((s) => s.setEditingMessage);
  const clearEditingMessage = useComposerStore((s) => s.clearEditingMessage);
  const { data: voiceSettings } = useVoiceSettingsQuery();
  const { data: builtinModels = [] } = useBuiltinModelsQuery();

  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  // The minimap needs the scroller element itself (scroll position, viewport
  // height). Virtuoso owns it; the callback ref is stable so Virtuoso never
  // detaches/reattaches it on re-render.
  const [chatScroller, setChatScroller] = useState<HTMLElement | null>(null);
  const [minimapActive, setMinimapActive] = useState(false);
  const handleScrollerRef = useCallback((element: HTMLElement | Window | null) => {
    setChatScroller(element instanceof HTMLElement ? element : null);
  }, []);
  // A version switch replaces the whole transcript; scroll once the new path
  // is on screen instead of at the moment the IPC call returns.
  const scrollAfterBranchRef = useRef(false);
  const [switchingBranch, setSwitchingBranch] = useState(false);
  const [forking, setForking] = useState(false);
  // Stable timestamp captured once when streaming begins
  const streamingStartRef = useRef<string>('');
  /** Which run `streamingStartRef` belongs to; a new run must get a new time. */
  const streamingStartRunRef = useRef<string>('');
  /** False→true marks a new run even when the store reports no run id. */
  const wasStreamingRef = useRef(false);
  // Track last scrollToBottomTrigger to avoid duplicate scrolls when
  // chatItems.length also changes (the effect watches both values).
  const lastScrollTriggerRef = useRef(0);
  // Auto-read (设置 → 语音): speak a reply once its stream has finished and the
  // final message is in the transcript. `preStreamIds` distinguishes the new
  // reply from the previous one if the cache update lands a beat late.
  const prevVoiceStreamingRef = useRef(isStreaming);
  const preStreamIdsRef = useRef<Set<string>>(new Set());
  const autoReadPendingRef = useRef(false);
  const lastAutoReadRef = useRef<string | null>(null);
  const streamSessionRef = useRef<string | null>(null);

  // A window with no workspace has to tell "there are none yet" apart from
  // "one is about to be selected" — the first frame otherwise flashes the
  // open-folder CTA at users who do have workspaces (the dropdown's fallback
  // effect selects the first one a beat later). Shares the dropdown's query
  // key, so it normally reads an already-warm cache.
  const { data: workspaces, isLoading: workspacesLoading } = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => sdk.workspace.list(),
    enabled: !activeWorkspaceId,
  });

  const { data: session, isLoading, error, refetch } = useQuery({
    queryKey: ['session', activeSessionId],
    queryFn: () => sdk.session.get(activeSessionId!),
    enabled: !!activeSessionId,
    staleTime: 30_000,
    // Hold the current conversation on screen while the next one loads.
    // Without this the whole chat area is swapped for a "Loading messages..."
    // spinner on every first visit to a session — a hard flash. Sessions
    // visited within `staleTime` come from cache, which is why switching back
    // never flashed. The local read is ~70ms, so the swap is imperceptible;
    // showing stale content briefly beats blanking the panel.
    placeholderData: keepPreviousData,
  });

  // Host slash-command output (/help, /config, /model) is client-side, keyed by
  // conversation, and interleaved with the stored transcript by timestamp.
  const commandOutputs = useCommandOutputStore((s) =>
    activeSessionId ? s.bySession[activeSessionId] : undefined,
  );

  // Plugin messages can be muted per plugin (a user preference). Muting hides
  // them from the timeline but does not delete the session entries: unmuting
  // restores the history, and an `agentVisible` message still reaches the model.
  const storedMessages = useMemo(() => {
    const stored = session?.messages ?? [];
    const all =
      commandOutputs && commandOutputs.length > 0
        ? [...stored, ...commandOutputs].sort(
            (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
          )
        : stored;
    if (mutedPlugins.length === 0) return all;
    const muted = new Set(mutedPlugins);
    return all.filter(
      (m) => m.role !== 'plugin' || !muted.has((m as PluginMessage).pluginId),
    );
  }, [session?.messages, mutedPlugins, commandOutputs]);

  // Repeated edits of one file draw the same card every batch. Only the first
  // and last call that touched a path within a run keep their card body; the
  // rest stay as plain tool rows (still expandable, still red on failure).
  // Computed from STORED messages only: a live run keeps every card visible
  // and folds once when the turn is persisted, instead of a card vanishing
  // under the user each time the next batch starts.
  const suppressedCards = useMemo(() => suppressedToolCards(storedMessages), [storedMessages]);

  // Files a rendered plugin card already presents. The assistant message's
  // generic file card is redundant for those (the office completion card shows
  // the same document with a per-run summary and an open action); it stays for
  // files nothing else surfaces.
  const pluginFilePaths = useMemo(() => pluginCoveredPaths(storedMessages), [storedMessages]);

  // Plugin messages arrive outside the agent stream (a background event, a
  // panel action). Main persists them as session entries and sends a signal;
  // reloading the conversation is the single source of truth — the entry is
  // already in the transcript, so no second in-memory merge path is needed.
  useEffect(() => {
    const api = (
      window as unknown as {
        electronAPI?: {
          on: (channel: string, callback: (...args: unknown[]) => void) => void;
          removeListener: (channel: string, callback: (...args: unknown[]) => void) => void;
        };
      }
    ).electronAPI;
    if (!api?.on) return;
    const onPluginMessage = (payload: unknown) => {
      const sessionId = (payload as { sessionId?: string } | null)?.sessionId;
      if (sessionId) void queryClient.invalidateQueries({ queryKey: ['session', sessionId] });
    };
    api.on('pi:plugin:message', onPluginMessage);
    return () => api.removeListener('pi:plugin:message', onPluginMessage);
  }, [queryClient]);

  // A conversation cleared in another window: the file it was reading is empty
  // now. This window redraws from disk like the one that asked did.
  useEffect(() => {
    const api = (
      window as unknown as {
        electronAPI?: {
          on: (channel: string, callback: (...args: unknown[]) => void) => void;
          removeListener: (channel: string, callback: (...args: unknown[]) => void) => void;
        };
      }
    ).electronAPI;
    if (!api?.on) return;
    const onCleared = (payload: unknown) => {
      const sessionId = (payload as { sessionId?: string } | null)?.sessionId;
      if (!sessionId) return;
      // Command output was shown for the old conversation; a cleared one starts
      // with an empty transcript again.
      useCommandOutputStore.getState().clearSession(sessionId);
      void queryClient.invalidateQueries({ queryKey: ['session', sessionId] });
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    };
    api.on('pi:session:cleared', onCleared);
    return () => api.removeListener('pi:session:cleared', onCleared);
  }, [queryClient]);

  // Stable timestamp: captured once per RUN and kept until the live reply is
  // gone, so the message does not change identity mid-swap. Re-keyed on the
  // run id: plugin-triggered runs can start before the previous run's live
  // blocks clear, and reusing the old timestamp put the answer before the
  // request card that started it (it sorted by createdAt, off-screen above).
  if (isStreaming) {
    if (!wasStreamingRef.current || streamingStartRunRef.current !== streamingRunId || !streamingStartRef.current) {
      streamingStartRunRef.current = streamingRunId;
      streamingStartRef.current = new Date().toISOString();
    }
    wasStreamingRef.current = true;
  } else {
    wasStreamingRef.current = false;
    if (streamingBlocks.length === 0) {
      streamingStartRef.current = '';
      streamingStartRunRef.current = '';
    }
  }

  // The live reply becomes a transcript message under the same id when the run
  // ends (composer `onSuccess`). Until that write is visible the live copy
  // stays on screen: React Query notifies observers a tick after the store
  // update, so dropping the live copy first left one paint with the answer
  // gone — the whole transcript flinched at the end of every run.
  const liveId = streamingRunId || '__streaming__';
  const liveFinalized =
    streamingRunId !== '' && storedMessages.some((message) => message.id === streamingRunId);

  // During streaming with live blocks, append them as a synthetic message.
  const messages = useMemo(() => {
    if (streamingBlocks.length > 0 && !liveFinalized) {
      const createdAt = streamingStartRef.current || new Date().toISOString();
      return [
        ...storedMessages,
        makeStreamingMessage(streamingBlocks, streamingUsage ?? undefined, createdAt, liveId),
      ];
    }
    return storedMessages;
  }, [storedMessages, streamingBlocks, streamingUsage, liveId, liveFinalized]);

  // Tool-call blocks that currently host an inline approval card. ONLY the
  // live streaming blocks qualify: the inline card renders inside a running
  // ToolCallDisplay (isStreaming && !result), and after a reload or session
  // switch that exists nowhere — the same block persisted in the session tree
  // renders without a running state, so counting it would make the fallback
  // abstain and the approval would be lost between the two mount points.
  const hostedToolCallIds = useMemo(() => {
    const ids = new Set<string>();
    for (const b of streamingBlocks) {
      if (b.type === 'tool_call') ids.add((b as ToolCallBlock).toolCallId);
    }
    return ids;
  }, [streamingBlocks]);

  // When streaming starts, the optimistic user message and StreamingIndicator
  // Footer (~40px) are added to Virtuoso's scrollHeight AFTER followOutput's
  // 300 ms smooth scroll has already started, causing the animation to land
  // ~40 px above the true bottom.  Wait for the smooth scroll animation to
  // finish, then force-scroll to the absolute bottom to compensate.
  const prevIsStreamingRef = useRef(isStreaming);
  useEffect(() => {
    if (isStreaming && !prevIsStreamingRef.current && virtuosoRef.current && messages.length > 0) {
      const timer = setTimeout(() => {
        virtuosoRef.current?.scrollTo({
          top: Number.MAX_SAFE_INTEGER,
          behavior: 'auto',
        });
      }, 350);
      return () => clearTimeout(timer);
    }
    prevIsStreamingRef.current = isStreaming;
  }, [isStreaming, messages.length]);

  useEffect(() => {
    if (isStreaming && !prevVoiceStreamingRef.current) {
      preStreamIdsRef.current = new Set(storedMessages.map((message) => message.id));
      streamSessionRef.current = activeSessionId;
      autoReadPendingRef.current = false;
    } else if (!isStreaming && prevVoiceStreamingRef.current && !streamError) {
      // Only read if the reply finished in the conversation still on screen.
      autoReadPendingRef.current = streamSessionRef.current === activeSessionId;
    }
    prevVoiceStreamingRef.current = isStreaming;
  }, [isStreaming, streamError, storedMessages, activeSessionId]);

  useEffect(() => {
    lastAutoReadRef.current = null;
    autoReadPendingRef.current = false;
    preStreamIdsRef.current = new Set();
    // A branch point belongs to the conversation it was picked in. Leaving
    // without confirming the edit must not point the next send — in another
    // conversation — at an entry that is not in it.
    useComposerStore.getState().setPendingBranch(null);
    // Leaving a conversation must stop audio it owns; otherwise speech keeps
    // playing with no visible stop control.
    return () => stopSpeaking();
  }, [activeSessionId]);

  useEffect(() => {
    if (!autoReadPendingRef.current || isStreaming || streamError) return;
    if (!hasVoiceApi() || !voiceSettings?.tts.autoRead) return;
    if (!voiceSettings.tts.activeProvider && voiceSettings.tts.builtin === 'off') return;
    // A local TTS model that is not downloaded would toast an error on every
    // reply; stay silent until it is installed.
    if (!voiceSettings.tts.activeProvider && voiceSettings.tts.builtin === 'local-tts') {
      const modelId = voiceSettings.tts.builtinModel || 'melo-int8';
      const ready = builtinModels.some((model) => model.id === modelId && model.installed);
      if (!ready) return;
    }
    // Reading from a background window is surprising; a focused window is the
    // signal that the user is actually there to listen.
    if (!document.hasFocus() || document.visibilityState !== 'visible') return;
    if (useVoicePlaybackStore.getState().status !== 'idle') {
      // Another message is being read: skip this one rather than queueing it
      // forever.
      autoReadPendingRef.current = false;
      return;
    }
    const last = [...storedMessages]
      .reverse()
      .find((message) => message.role === 'assistant' && message.content.trim());
    if (!last || lastAutoReadRef.current === last.id) return;
    if (preStreamIdsRef.current.has(last.id)) return;
    autoReadPendingRef.current = false;
    lastAutoReadRef.current = last.id;
    void useVoicePlaybackStore.getState().speak(last.id, last.content);
  }, [storedMessages, isStreaming, streamError, voiceSettings, builtinModels]);

  const chatItems = useMemo(
    () => addDateSeparators(messages, t, language),
    [messages, t, language],
  );

  // Scroll to bottom when a slash command inserts a message via setQueryData
  // or when the composer triggers a manual scroll (e.g. after optimistic update).
  // Watches BOTH scrollToBottomTrigger AND chatItems.length so that if the
  // trigger fires before React Query propagates the cache update, the scroll
  // is retried once chatItems reflects the new message count.
  // Directly manipulates the Virtuoso scroller DOM element because Virtuoso's
  // API methods (scrollTo, autoscrollToBottom) may be ignored during internal
  // state recalculation triggered by data changes.
  useEffect(() => {
    const triggerChanged = scrollToBottomTrigger !== lastScrollTriggerRef.current;
    lastScrollTriggerRef.current = scrollToBottomTrigger;

    if (scrollToBottomTrigger > 0 && triggerChanged && chatItems.length > 0) {
      // Multiple scroll attempts at increasing delays to overcome Virtuoso's
      // internal scroll-position restoration that occurs after data changes.
      const attempt = (delay: number) => {
        setTimeout(() => {
          const scrollers = document.querySelectorAll('[data-virtuoso-scroller]');
          // Chat scroller is the one with scrollHeight > 1000 (the sidebar one is smaller)
          for (const scroller of scrollers) {
            if (scroller.scrollHeight > 1000) {
              scroller.scrollTop = scroller.scrollHeight;
              break;
            }
          }
        }, delay);
      };
      attempt(0);
      attempt(50);
      attempt(150);
    }
  }, [scrollToBottomTrigger, chatItems.length]);

  // When switching sessions, scroll to the bottom before the browser paints
  // so the user never sees the list flash at the top.
  useLayoutEffect(() => {
    if (!isLoading && session && chatItems.length > 0 && !isStreaming) {
      virtuosoRef.current?.scrollToIndex({
        index: chatItems.length - 1,
        align: 'end',
      });
    }
  }, [isLoading, session?.id]);

  // A version switch keeps the same session id but replaces the transcript;
  // land at the end of the version the user asked for.
  useLayoutEffect(() => {
    if (!scrollAfterBranchRef.current || chatItems.length === 0) return;
    scrollAfterBranchRef.current = false;
    virtuosoRef.current?.scrollToIndex({
      index: chatItems.length - 1,
      align: 'end',
    });
  }, [chatItems]);

  // A failure lands in the list's footer, after the last message. Someone who
  // had scrolled up would otherwise see the send stop with no explanation —
  // the exact confusion the error card exists to end.
  useEffect(() => {
    if (!streamError) return;
    virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end' });
  }, [streamError]);

  const lastMessage = messages[messages.length - 1];
  const showStreamingIndicator =
    isStreaming && !streamingBlocks.length && lastMessage?.role === 'user';

  // Edit: enter inline editing mode for a user message
  const handleEditMessage = useCallback((message: Message) => {
    if (message.role === 'user' && message.entryId) {
      setEditingMessage(message.entryId, message.id, stripAppendedContext(message.content));
    }
  }, [setEditingMessage]);

  // Confirm inline edit: optimistic truncation + trigger send
  const handleConfirmEdit = useCallback((message: Message, newContent: string) => {
    if (!activeSessionId || !message.entryId) return;

    // ① Optimistically truncate messages at the edited message (exclusive).
    //    The old message is replaced by the new one sent via setTriggerSend.
    //    Positions come from the unfiltered timeline: `storedMessages` may
    //    hide muted plugin messages, so its indices do not index the cache.
    const all = session?.messages ?? [];
    const msgIndex = all.findIndex((m) => m.id === message.id);
    if (msgIndex >= 0) {
      queryClient.setQueryData(['session', activeSessionId], (old: any) => {
        if (!old) return old;
        return {
          ...old,
          messages: old.messages.slice(0, msgIndex),
        };
      });
    }

    // ② Set edit state and trigger send. The send branches the session tree
    //    from this entry (`branchFrom`), so the edited message becomes one
    //    version of the turn rather than a rewrite of it.
    setEditingMessage(message.entryId, message.id, '');
    // Attachments survive the edit: the text changed, not what was attached.
    setTriggerSend(newContent, undefined, {
      attachments: messageAttachments(message as UserMessage, true),
    });
    // ③ Immediately clear visual edit state so the original bubble reappears
    //    (the branch point is already recorded in the composer store)
    useComposerStore.setState({ editingMessageId: null });
  }, [activeSessionId, session?.messages, queryClient, setEditingMessage, setTriggerSend]);

  // Cancel inline edit
  const handleCancelEdit = useCallback(() => {
    clearEditingMessage();
  }, [clearEditingMessage]);

  /**
   * Send an earlier turn again as a new version of itself.
   *
   * The prompt itself is not rebuilt here: main reads the turn's stored
   * message — raw text, attachment paths, image bytes — and sends exactly
   * that again. This handler only takes the abandoned version off screen.
   */
  const replayTurn = useCallback((userMessage: UserMessage, userIndex: number) => {
    if (!activeSessionId || !userMessage.entryId) return;

    queryClient.setQueryData(['session', activeSessionId], (old: any) => {
      if (!old) return old;
      return { ...old, messages: old.messages.slice(0, userIndex) };
    });

    // Images the turn carried live on as blocks; the replay sends the same
    // bytes back, so the retried turn sees what the original one saw.
    const attachments = messageAttachments(userMessage, false);

    setPendingBranch({ entryId: userMessage.entryId, replay: true });
    setTriggerSend(stripAppendedContext(userMessage.content), undefined, {
      silent: true,
      attachments,
    });
  }, [activeSessionId, queryClient, setPendingBranch, setTriggerSend]);

  /**
   * Re-run the turn an assistant message answers.
   */
  const handleRegenerate = useCallback((message: Message) => {
    const all = session?.messages ?? [];
    const index = all.findIndex((m) => m.id === message.id);
    if (index < 0) return;

    // The turn starts at its user message — but a run a plugin started has no
    // user message of its own, and replaying the one before it would retry a
    // different turn entirely.
    let userIndex = index - 1;
    while (userIndex >= 0) {
      const candidate = all[userIndex];
      if (candidate.role === 'user') break;
      if (candidate.role === 'plugin' && (candidate as PluginMessage).triggered) return;
      userIndex--;
    }
    if (userIndex < 0) return;
    replayTurn(all[userIndex] as UserMessage, userIndex);
  }, [session?.messages, replayTurn]);

  /**
   * Retry after a failed send.
   *
   * A send that reached the session file is replayed — same prompt, same
   * attachments — with the failed attempt left on its own branch. One that
   * never left the composer has nothing stored to replay, so the text is
   * simply sent again.
   */
  const handleRetry = () => {
    // A run is still alive (the agent reports failed attempts as it retries
    // them). Replaying now would stack a second turn on the first — main
    // refuses it, and the refusal is what the reader sees instead. The card
    // shows 正在重试… in that state; this guard covers the click that races it.
    if (isStreaming) return;
    if (!activeSessionId) return;

    // The failure never reached the session, so its text is sitting in the
    // composer: sending that box again is the retry. Replaying the previous
    // stored turn instead would answer a different message.
    if (failedDraftSessionId === activeSessionId && composerDraft.trim()) {
      const pending = useComposerStore.getState().pendingAttachments;
      setTriggerSend(composerDraft, undefined, pending.length > 0 ? { attachments: pending } : undefined);
      useComposerStore.getState().clearAttachments();
      return;
    }

    const all = session?.messages ?? [];
    let index = all.length - 1;
    while (index >= 0 && all[index].role !== 'user') index--;
    const userMessage = index >= 0 ? all[index] : undefined;
    if (!userMessage) return;
    if (userMessage.entryId) {
      replayTurn(userMessage as UserMessage, index);
      return;
    }
    setTriggerSend(userMessage.content);
  };

  /** Show another version of a turn. */
  const handleSwitchBranch = useCallback(async (entryId: string) => {
    if (!activeSessionId || isStreaming) return;
    setSwitchingBranch(true);
    try {
      await sdk.chat.switchBranch(activeSessionId, entryId);
      // The transcript is the active path, so a switch is a re-read — the
      // reader projects to the new leaf. The scroll flag is armed first: the
      // cache update can re-render before this promise resolves.
      scrollAfterBranchRef.current = true;
      await queryClient.invalidateQueries({ queryKey: ['session', activeSessionId] });
    } catch (err) {
      toast(err instanceof Error ? err.message : t('无法切换对话版本'));
    } finally {
      setSwitchingBranch(false);
    }
  }, [activeSessionId, isStreaming, sdk, queryClient, t]);

  /**
   * Copy the conversation up to this reply into an independent conversation.
   *
   * The copy is one write of a new session file in main; the source is never
   * touched. The branch enters the list even if the user has navigated away by
   * the time it lands — only the view switch waits for "still where we were".
   */
  const handleForkMessage = useCallback(async (message: Message) => {
    if (!activeSessionId || isStreaming) return;
    const through = message.lastEntryId ?? message.entryId;
    if (!through) return;

    const sourceId = activeSessionId;
    setForking(true);
    try {
      const forked = await sdk.session.fork(
        sourceId,
        through,
        t('{title}（分支）', { title: session?.title ?? '' }),
      );
      // Seed the transcript before the list refresh lands, so opening the
      // branch never flashes its loading state.
      queryClient.setQueryData(['session', forked.id], forked);
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['workspaces'] });

      if (useUIStore.getState().activeSessionId === sourceId) {
        await activateSession(forked.id);
        requestAnimationFrame(() => {
          document.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
        });
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : t('创建分支失败'));
    } finally {
      setForking(false);
    }
  }, [activeSessionId, isStreaming, sdk, session?.title, t, queryClient]);

  // `isLast` marks the one row that carries live streaming props. Comparing
  // ids once beats scanning the array per rendered row.
  const lastMessageId = messages[messages.length - 1]?.id;

  // The assistant message that ends the current turn — the only one a retry
  // can replace without abandoning later work.
  const regenerableAssistantId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const item = messages[i];
      if (item.role === 'assistant') return item.id;
      if (item.role === 'user') return null;
      if (item.role === 'plugin' && (item as PluginMessage).triggered) return null;
    }
    return null;
  }, [messages]);

  // Retry re-sends a turn, but which turn depends on how the last send failed:
  // one that reached the session is replayed from the transcript, while one
  // that never left exists only in the composer, where the failure put it back.
  // Either way there is something to send — that is what `canRetry` answers.
  const draftRetryable = failedDraftSessionId === activeSessionId && composerDraft.trim().length > 0;
  const canRetry = useMemo(
    () => draftRetryable || messages.some((item) => item.role === 'user'),
    [draftRetryable, messages],
  );

  // Scroll to bottom
  const scrollToBottom = () => {
    virtuosoRef.current?.scrollToIndex({
      index: chatItems.length - 1,
      align: 'end',
    });
  };

  // ----- Error loading session -----
  // No session is not one state but three: without a workspace there is
  // nothing sessions can be created in (pi ties every session to its cwd);
  // with one, the composer's ensure-session effect is either still working or
  // has failed. The old one-size-fits-all copy pointed at an empty sidebar.
  if (!activeSessionId) {
    if (!activeWorkspaceId) {
      const hasWorkspaces = (workspaces?.length ?? 0) > 0;
      return workspacesLoading || hasWorkspaces ? <PreparingSessionChat /> : <NoWorkspaceChat />;
    }
    if (sessionBootstrapStatus === 'failed') {
      return <FailedSessionChat error={sessionBootstrapError} onRetry={retrySessionBootstrap} />;
    }
    return <PreparingSessionChat />;
  }
  if (isLoading) return <LoadingSpinner message="Loading messages..." />;
  if (error) return <ErrorState description="Failed to load messages" onRetry={() => refetch()} />;
  if (!session) return <EmptyChat />;

  // ----- Empty session guidance -----
  // A failed send that never reached the session file has no messages to put
  // an error card after — but "nothing happened" is exactly what that failure
  // must not look like. The card takes the transcript's place, and the
  // greeting steps aside rather than sitting under it as a second, brighter
  // thing to read.
  if (messages.length === 0 && !isStreaming) {
    return (
      <div className="flex flex-1 flex-col">
        {streamError ? (
          <StreamErrorMessage
            error={streamError}
            busy={isStreaming}
            draftRestored={draftRetryable}
            onRetry={canRetry ? handleRetry : undefined}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
            <MessageSquare className="h-8 w-8 text-muted-foreground/60" strokeWidth={1.5} />
            <div className="text-center">
              <h3 className="text-lg font-medium">{t('开始一段对话')}</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                {t('在下方输入消息，开始与 AI 助手协作。')}
              </p>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 relative">
      <div
        className="relative flex-1"
        onPointerEnter={() => setMinimapActive(true)}
        onPointerLeave={() => setMinimapActive(false)}
      >
        <Virtuoso
          key={session?.id}
          ref={virtuosoRef}
          scrollerRef={handleScrollerRef}
          // The conversation rail is this list's scroll affordance; a native
          // scrollbar next to it would be a second, redundant thumb.
          className="[scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          data={chatItems}
          followOutput="smooth"
          atBottomStateChange={setIsAtBottom}
          // Large overscan keeps ~2 extra viewports of real DOM mounted on
          // each side — text selections spanning a few screens survive
          // scrolling instead of being truncated by virtualization.
          increaseViewportBy={{ top: 2400, bottom: 2400 }}
          itemContent={(_index: number, item: ChatItem) => {
            if (isDateSeparator(item)) {
              return (
                <div className="flex items-center justify-center py-3 px-4">
                  <div className="flex items-center gap-3 w-full max-w-md">
                    <div className="flex-1 h-px bg-border" />
                    <span className="text-xs text-muted-foreground font-medium whitespace-nowrap">
                      {item.label}
                    </span>
                    <div className="flex-1 h-px bg-border" />
                  </div>
                </div>
              );
            }

            const message = item as Message;
            if (message.role === 'plugin') {
              return <PluginMessageBubble message={message as PluginMessage} />;
            }
            // O(1) instead of `messages.indexOf(message)`, which made every
            // visible row scan the whole transcript on each streaming frame.
            const isLast = message.id === lastMessageId;
            const isAssistant = message.role === 'assistant';
            return (
              <MessageBubble
                message={message}
                isStreaming={isStreaming && isLast && isAssistant}
                messageTiming={isLast && isAssistant ? messageTiming ?? undefined : undefined}
                toolTimings={isLast && isAssistant ? toolTimings : EMPTY_TOOL_TIMINGS}
                suppressedCards={suppressedCards}
                suppressedFilePaths={pluginFilePaths}
                onEditMessage={handleEditMessage}
                onConfirmEdit={handleConfirmEdit}
                onCancelEdit={handleCancelEdit}
                showRegenerate={message.id === regenerableAssistantId && !isStreaming}
                onRegenerate={handleRegenerate}
                onSwitchBranch={handleSwitchBranch}
                branchSwitchingDisabled={isStreaming || switchingBranch}
                showFork={
                  isAssistant &&
                  message.status === 'complete' &&
                  message.content.trim().length > 0 &&
                  !isStreaming
                }
                onForkMessage={handleForkMessage}
                forking={forking}
              />
            );
          }}
          components={{
            // After the last message, inside the scroller — a failed run reads
            // as the turn it failed and scrolls with the transcript, instead
            // of hovering over it as a banner.
            Footer: () => (
              <>
                {showStreamingIndicator && <StreamingIndicator />}
                {streamError && (
                  <StreamErrorMessage
                    error={streamError}
                    busy={isStreaming}
                    draftRestored={draftRetryable}
                    onRetry={canRetry ? handleRetry : undefined}
                  />
                )}
              </>
            ),
          }}
        />
        <ChatMinimap
          items={chatItems}
          virtuosoRef={virtuosoRef}
          scroller={chatScroller}
          active={minimapActive}
          sessionId={activeSessionId}
        />
      </div>

      {/* Approvals no visible tool-call block is hosting (e.g. after a reload
          or a session switch mid-approval) — answerable here, not lost. */}
      <PendingApprovalFallback hostedToolCallIds={hostedToolCallIds} />

      {/* Same for questions: main holds the turn open, so the card must be
          reachable even when its tool block is no longer in the timeline. */}
      <PendingAskFallback hostedToolCallIds={hostedToolCallIds} />

      {/* Floating scroll-to-bottom button */}
      {isStreaming && !isAtBottom && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={scrollToBottom}
              className="absolute bottom-4 right-4 z-10 flex h-9 w-9 items-center justify-center rounded-full border bg-background shadow-xs hover:bg-muted transition-colors"
              aria-label={t('滚动到底部')}
            >
              <ArrowDown className="h-4 w-4" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="left">{t('滚动到底部')}</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
