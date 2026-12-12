/**
 * Launch-time update behaviour, on top of the UpdateService.
 *
 * The service knows how to ask GitHub, download and verify; this class owns
 * WHEN that happens and who hears about it:
 *
 * - one launch check (skipped in 手动检查 mode), a few seconds after startup;
 * - a found release opens 设置 → 关于, the only place updates live; in 自动更新
 *   mode the installer also starts downloading there, in the background;
 * - the same download slot whoever starts it, so 关于's manual download and a
 *   launch download never race each other into two transfers;
 * - download progress is broadcast, so 关于 in every window renders it.
 *
 * Deliberately free of Electron imports so the judgement calls (which mode
 * downloads, when a second download replaces the first) are testable.
 */

import type {
  UpdateAsset,
  UpdateCheckResult,
  UpdateDownloadResult,
  UpdateDownloadState,
  UpdateInstallResult,
  UpdatePrefs,
} from '@pi/types';
import type { UpdateService } from './service';
import type { UpdatePrefsService } from './prefs';

/** Broadcast channel, shared with the renderer bridge in `lib/update-client`. */
export const UPDATE_PROGRESS_CHANNEL = 'pi:update:progress';

type ServiceLike = Pick<
  UpdateService,
  | 'check'
  | 'download'
  | 'cancel'
  | 'snapshot'
  | 'openInstaller'
  | 'reveal'
  | 'openDownloadsDir'
>;
type PrefsLike = Pick<UpdatePrefsService, 'get' | 'set'>;

export interface UpdateManagerOptions {
  service: ServiceLike;
  prefs: PrefsLike;
  /** Broadcast one event to every window (download progress). */
  notify: (channel: string, payload: unknown) => void;
  /** Bring 设置 → 关于 up for the user; the release is shown there. */
  openAbout: () => void;
  /** Startup check delay; long enough that the shell has painted and settled. */
  startupDelayMs?: number;
  /**
   * Whether a launch check may download on its own. Dev runs keep checking —
   * a developer wants to see the flow — but must not pull a release installer
   * into Downloads on every restart, so main sets this false outside packaged
   * builds unless explicitly enabled.
   */
  allowAutoDownload?: boolean;
}

const DEFAULT_STARTUP_DELAY_MS = 5_000;

export class UpdateManager {
  private readonly service: ServiceLike;
  private readonly prefs: PrefsLike;
  private readonly notify: (channel: string, payload: unknown) => void;
  private readonly openAbout: () => void;
  private readonly startupDelayMs: number;
  private readonly allowAutoDownload: boolean;

  /** Result of the last check this run; switching mode may act on it. */
  private lastCheck: UpdateCheckResult | null = null;
  /** The check in flight — two windows asking at once share one request. */
  private checking: Promise<UpdateCheckResult> | null = null;
  /**
   * A launch check found a release before a renderer was listening. The push
   * event can be lost on a slow boot; the renderer consumes this flag on
   * mount so the page still comes up.
   */
  private openRequested = false;

  constructor(options: UpdateManagerOptions) {
    this.service = options.service;
    this.prefs = options.prefs;
    this.notify = options.notify;
    this.openAbout = options.openAbout;
    this.startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
    this.allowAutoDownload = options.allowAutoDownload ?? true;
  }

  getPrefs(): UpdatePrefs {
    return this.prefs.get();
  }

  /**
   * Change 更新方式. Switching to 自动更新 downloads the release the last check
   * already found — the user just asked for exactly that.
   */
  setPrefs(raw: unknown): UpdatePrefs {
    const next = this.prefs.set(raw);
    if (next.mode === 'auto' && this.lastCheck?.hasUpdate && this.lastCheck.asset) {
      this.startAutoDownload(this.lastCheck.asset);
    }
    return next;
  }

  /**
   * Ask GitHub now (关于's 检查更新 button). A found update is handled in 关于,
   * which is already showing, so it does not ask any window to open it.
   */
  check(): Promise<UpdateCheckResult> {
    return this.shareCheck(false);
  }

  private shareCheck(openWhenFound: boolean): Promise<UpdateCheckResult> {
    if (this.checking) return this.checking;
    this.checking = this.runCheck(openWhenFound).finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async runCheck(openWhenFound: boolean): Promise<UpdateCheckResult> {
    const result = await this.service.check();
    this.lastCheck = result;
    if (result.hasUpdate) {
      if (openWhenFound) {
        this.openRequested = true;
        this.openAbout();
      }
      if (result.asset && this.prefs.get().mode === 'auto') {
        this.startAutoDownload(result.asset);
      }
    }
    return result;
  }

  /** 手动检查 mode opts out of the launch check entirely. */
  async startupCheck(): Promise<UpdateCheckResult | null> {
    if (this.prefs.get().mode === 'manual') return null;
    return this.shareCheck(true);
  }

  /**
   * Take the launch request to show 关于, if one is still outstanding. A
   * renderer that mounted after the push went out asks for it on boot.
   */
  consumeOpenRequest(): boolean {
    const pending = this.openRequested;
    this.openRequested = false;
    return pending;
  }

  /**
   * Fire the launch check after the window has settled. Returns a cancel
   * function (used by tests; production never cancels it).
   */
  scheduleStartupCheck(): () => void {
    const timer = setTimeout(() => {
      void this.startupCheck().catch((err) => {
        console.warn('[update] launch check failed:', err);
      });
    }, this.startupDelayMs);
    timer.unref?.();
    return () => clearTimeout(timer);
  }

  /** Manual download (关于's button). Progress is broadcast to every window. */
  download(asset: UpdateAsset): Promise<UpdateDownloadResult> {
    return this.service.download(asset, (state) => this.notify(UPDATE_PROGRESS_CHANNEL, state));
  }

  /** The shared download slot, for 关于's initial paint. */
  downloadState(): UpdateDownloadState {
    return this.service.snapshot();
  }

  cancel(): void {
    this.service.cancel();
  }

  openInstaller(filePath: unknown): Promise<UpdateInstallResult> {
    return this.service.openInstaller(filePath);
  }

  reveal(filePath: unknown): { ok: boolean; error: string | null } {
    return this.service.reveal(filePath);
  }

  openDownloadsDir(): Promise<{ ok: boolean; error: string | null }> {
    return this.service.openDownloadsDir();
  }

  private startAutoDownload(asset: UpdateAsset): void {
    if (!this.allowAutoDownload) return;
    const current = this.service.snapshot();
    // Already transferring or finished for this release: a second check must
    // not restart the download (or delete the installer it just verified).
    if (
      (current.phase === 'downloading' || current.phase === 'downloaded') &&
      current.fileName === asset.name
    ) {
      return;
    }
    void this.download(asset).catch((err) => {
      console.warn('[update] automatic download failed:', err);
    });
  }
}
