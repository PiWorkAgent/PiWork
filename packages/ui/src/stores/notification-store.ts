import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/**
 * 任务通知 preferences. Device-level, like the theme: shared by every window
 * (same localStorage origin), so turning reminders off in one window stops
 * them everywhere.
 */
export interface NotificationPrefs {
  /** Announce when a run finishes. */
  notifyOnComplete: boolean;
  /** Announce when a run fails or reports an error. */
  notifyOnError: boolean;
  /** Play PiWork's own chime (same on macOS, Windows and Linux). */
  sound: boolean;
  /** Show an OS notification (notification center / toast / libnotify). */
  systemNotification: boolean;
  /** Flash the taskbar or bounce the Dock icon when the window is in the background. */
  attention: boolean;
  /**
   * Only buzz when PiWork is not in the foreground. When on, a run finishing
   * while the user is in the app only shows the quiet in-app notice for
   * another conversation.
   */
  onlyWhenUnfocused: boolean;
}

interface NotificationState extends NotificationPrefs {
  setPref: <K extends keyof NotificationPrefs>(key: K, value: NotificationPrefs[K]) => void;
}

export const useNotificationStore = create<NotificationState>()(
  persist(
    (set) => ({
      notifyOnComplete: true,
      notifyOnError: true,
      sound: true,
      systemNotification: true,
      attention: true,
      onlyWhenUnfocused: true,
      setPref: (key, value) => set({ [key]: value } as Partial<NotificationState>),
    }),
    {
      name: 'pi-notification-storage',
      partialize: (state) => ({
        notifyOnComplete: state.notifyOnComplete,
        notifyOnError: state.notifyOnError,
        sound: state.sound,
        systemNotification: state.systemNotification,
        attention: state.attention,
        onlyWhenUnfocused: state.onlyWhenUnfocused,
      }),
    },
  ),
);
