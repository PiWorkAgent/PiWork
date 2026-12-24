import type { QueryClient } from '@tanstack/react-query';
import { electronApi } from '@/lib/electron-ipc';
import { useNotificationStore } from '@/stores/notification-store';
import { useUIStore } from '@/stores/ui-store';
import { toast } from '@/stores/toast-store';
import { t } from '@/i18n';

/**
 * Task-outcome reminders: a run finished or failed while the user may be
 * looking at another app or another conversation.
 *
 * Three layers, so every platform gets a reminder even when one surface is
 * unavailable:
 *  1. in-app toast — always works, no permissions;
 *  2. PiWork's own chime (Web Audio, same on macOS/Windows/Linux);
 *  3. OS notification + taskbar/Dock attention, via main — best-effort, and
 *     the Linux desktop may have no notification daemon.
 */

export type TaskOutcomeKind = 'complete' | 'error';

export interface TaskOutcomeInput {
  kind: TaskOutcomeKind;
  sessionId: string;
  /** Workspace the conversation lives in, so a click can switch back to it. */
  workspaceId?: string;
  /** Conversation title, when known — makes the reminder identifiable. */
  sessionTitle?: string;
  /** Failure message for `error` outcomes. */
  detail?: string;
}

interface TaskNotificationRequest {
  kind?: TaskOutcomeKind;
  title?: string;
  body?: string;
  sessionId?: string | null;
  workspaceId?: string | null;
  system?: boolean;
  attention?: boolean;
}

interface NotificationBridge {
  task: (
    payload: TaskNotificationRequest,
  ) => Promise<{ ok: boolean; shown?: boolean; error?: string }>;
  /** Main's answer, because `document.hasFocus()` is false inside a native pane. */
  isWindowFocused: () => Promise<boolean>;
}

function notificationBridge(): NotificationBridge | undefined {
  const bridge = electronApi() as
    | (Record<string, unknown> & { notification?: NotificationBridge })
    | undefined;
  return typeof bridge?.notification?.task === 'function' ? bridge.notification : undefined;
}

export function hasNotificationApi(): boolean {
  return !!notificationBridge();
}

/** True when this window is visible and focused (the user is looking at PiWork). */
function isWindowForeground(): boolean {
  if (typeof document === 'undefined') return true;
  return document.hasFocus() && document.visibilityState === 'visible';
}

// ── Sound ────────────────────────────────────────────────────────────────

type Tone = { freq: number; at: number; duration: number };

/**
 * Two short tones per outcome. Synthesised instead of bundled audio files:
 * no asset to ship, and identical on every OS (system beeps differ per
 * platform and can be muted by the distro's sound theme).
 */
const SOUNDS: Record<TaskOutcomeKind, Tone[]> = {
  complete: [
    { freq: 880, at: 0, duration: 0.12 },
    { freq: 1174.66, at: 0.11, duration: 0.2 },
  ],
  error: [
    { freq: 440, at: 0, duration: 0.16 },
    { freq: 329.63, at: 0.18, duration: 0.3 },
  ],
};

let audioCtx: AudioContext | null = null;

function audioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  return audioCtx;
}

export function playTaskSound(kind: TaskOutcomeKind): void {
  try {
    const ctx = audioContext();
    if (!ctx) return;
    // The autoplay switch in main lets the context start without a gesture;
    // resume is a no-op when it is already running.
    if (ctx.state === 'suspended') void ctx.resume();
    const start = ctx.currentTime + 0.01;
    for (const tone of SOUNDS[kind]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = tone.freq;
      const t0 = start + tone.at;
      const t1 = t0 + tone.duration;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t1);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t1 + 0.02);
    }
  } catch {
    /* sound is best-effort */
  }
}

// ── Reminder ─────────────────────────────────────────────────────────────

/** Look up a conversation's title from the caches the UI already holds. */
export function sessionTitleOf(queryClient: QueryClient, sessionId: string): string {
  const session = queryClient.getQueryData<{ title?: string }>(['session', sessionId]);
  if (session?.title) return session.title;
  for (const [, list] of queryClient.getQueriesData<{ id?: string; title?: string }[]>({
    queryKey: ['sessions'],
  })) {
    const hit = Array.isArray(list) ? list.find((item) => item.id === sessionId) : undefined;
    if (hit?.title) return hit.title;
  }
  return '';
}

function outcomeText(input: TaskOutcomeInput): { title: string; body: string } {
  const title = input.sessionTitle?.trim() || t('未命名');
  if (input.kind === 'complete') {
    return { title: t('任务已完成'), body: t('“{title}”已完成', { title }) };
  }
  const detail = (input.detail ?? '').trim().replace(/\s+/g, ' ').slice(0, 140);
  if (!detail) {
    return { title: t('任务执行出错'), body: t('“{title}”执行出错', { title }) };
  }
  return { title: t('任务执行出错'), body: t('“{title}”执行出错：{detail}', { title, detail }) };
}

function sendToMain(
  input: TaskOutcomeInput,
  text: { title: string; body: string },
  options: { system: boolean; attention: boolean },
): void {
  const bridge = notificationBridge();
  if (!bridge) return;
  if (!options.system && !options.attention) return;
  void bridge
    .task({
      kind: input.kind,
      title: text.title,
      body: text.body,
      sessionId: input.sessionId || null,
      workspaceId: input.workspaceId || null,
      system: options.system,
      attention: options.attention,
    })
    .catch(() => {
      /* reminders are best-effort; the in-app toast already showed */
    });
}

/**
 * Called when a run completes or fails. Decides which layers fire based on
 * the saved preferences and whether this window is in the foreground.
 */
export function notifyTaskOutcome(input: TaskOutcomeInput): void {
  const prefs = useNotificationStore.getState();
  const enabled = input.kind === 'complete' ? prefs.notifyOnComplete : prefs.notifyOnError;
  if (!enabled) return;

  const bridge = notificationBridge();
  if (!bridge || typeof bridge.isWindowFocused !== 'function') {
    applyReminder(input, isWindowForeground());
    return;
  }
  // Main knows whether the window is focused even when one of its native
  // panes (plugin page / browser) holds the keyboard focus.
  void bridge
    .isWindowFocused()
    .then((focused) => applyReminder(input, focused))
    .catch(() => applyReminder(input, isWindowForeground()));
}

function applyReminder(input: TaskOutcomeInput, foreground: boolean): void {
  const prefs = useNotificationStore.getState();
  const backgroundSession = input.sessionId !== useUIStore.getState().activeSessionId;

  if (foreground && prefs.onlyWhenUnfocused) {
    // The user is in PiWork: only the quiet existing notice for a
    // conversation they are not looking at right now.
    if (backgroundSession) {
      const title = input.sessionTitle?.trim();
      const message =
        input.kind === 'complete'
          ? title
            ? t('后台会话已完成：{title}', { title })
            : t('后台会话已完成')
          : title
            ? t('后台会话执行出错：{title}', { title })
            : t('后台会话执行出错');
      toast(message, input.kind === 'error' ? 'error' : 'info');
    }
    return;
  }

  const text = outcomeText(input);
  toast(text.body, input.kind === 'error' ? 'error' : 'info');
  if (prefs.sound) playTaskSound(input.kind);
  sendToMain(input, text, {
    system: prefs.systemNotification,
    // Attention only makes sense when the window is actually in the background.
    attention: prefs.attention && !foreground,
  });
}

/** Settings → 通用 → 测试提醒: fire the current configuration on the spot. */
export function previewTaskNotification(): void {
  const prefs = useNotificationStore.getState();
  const input: TaskOutcomeInput = {
    kind: 'complete',
    sessionId: '',
    sessionTitle: t('测试会话'),
  };
  const text = outcomeText(input);
  toast(text.body);
  if (prefs.sound) playTaskSound('complete');
  sendToMain(input, text, {
    system: prefs.systemNotification,
    attention: prefs.attention,
  });
}
