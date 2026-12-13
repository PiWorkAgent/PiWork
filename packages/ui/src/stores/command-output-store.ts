import { create } from 'zustand';
import type { Message } from '@pi/types';

/**
 * Client-side transcript for host-handled slash commands (/help, /config,
 * /model, …): the echoed `/command` as a user message and its result as a
 * system message, kept per conversation and merged into the timeline.
 *
 * Client-side on purpose, like the /compact acknowledgement: pi only writes a
 * session file once a user/assistant turn exists, so a display-only entry
 * could not be persisted for a brand-new conversation anyway — and neither the
 * echo nor the output may enter the model context. They live for the app
 * session, survive conversation switches, and disappear on restart.
 */
interface CommandOutputState {
  bySession: Record<string, Message[]>;
  /**
   * The `/command` the user sent, shown as an outgoing message. `createdAt`
   * lets a command echoed at settle time keep its send-time position, ahead of
   * the output that was appended while it ran.
   */
  appendCommandEcho: (sessionId: string, text: string, createdAt?: string) => void;
  appendCommandOutput: (sessionId: string, markdown: string) => void;
  clearSession: (sessionId: string) => void;
}

export const useCommandOutputStore = create<CommandOutputState>()((set) => ({
  bySession: {},

  appendCommandEcho: (sessionId, text, createdAt) =>
    set((state) => {
      const id = `cmd-echo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const now = createdAt ?? new Date().toISOString();
      const message: Message = {
        id,
        sessionId,
        role: 'user',
        status: 'complete',
        content: text,
        blocks: [],
        createdAt: now,
        updatedAt: now,
      };
      return {
        bySession: {
          ...state.bySession,
          [sessionId]: [...(state.bySession[sessionId] ?? []), message],
        },
      };
    }),

  appendCommandOutput: (sessionId, markdown) =>
    set((state) => {
      const id = `cmd-out-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const now = new Date().toISOString();
      const message: Message = {
        id,
        sessionId,
        role: 'system',
        status: 'complete',
        content: markdown,
        // A text block (not plain `content`) renders as Markdown in the
        // assistant-style bubble.
        blocks: [{ id: `${id}-text`, type: 'text', content: markdown }],
        createdAt: now,
        updatedAt: now,
      };
      return {
        bySession: {
          ...state.bySession,
          [sessionId]: [...(state.bySession[sessionId] ?? []), message],
        },
      };
    }),

  clearSession: (sessionId) =>
    set((state) => {
      if (!state.bySession[sessionId]) return state;
      const bySession = { ...state.bySession };
      delete bySession[sessionId];
      return { bySession };
    }),
}));
