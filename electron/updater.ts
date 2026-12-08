import fs from "node:fs";
import type { AppUpdater } from "electron-updater";
import type { PackageFormat, UpdateState } from "../src/desktop-bridge";

export const GITHUB_RELEASES_URL = "https://github.com/dsmarcelo/cdesign/releases";

export interface UpdaterHost {
  version: string;
  isPackaged: boolean;
  platform: NodeJS.Platform;
  /** `process.env.APPIMAGE`: the AppImage file being run, set only for AppImages. */
  appImagePath?: string;
  /** Overrides the GitHub feed (a generic URL), used to verify updates against a local feed. */
  feedUrl?: string;
  /** Whether an agent chat turn or website export is running; rejects when the daemon cannot be asked. */
  isBusy: () => Promise<boolean | "unknown">;
  broadcast: (state: UpdateState) => void;
}

export function detectPackageFormat(host: Pick<UpdaterHost, "isPackaged" | "platform" | "appImagePath">): PackageFormat {
  if (!host.isPackaged) return "dev";
  if (host.platform === "win32") return "nsis";
  if (host.platform === "linux" && host.appImagePath) return "appimage";
  return "other";
}

const isNoFeed = (msg: string) => /404|no published versions|latest.*\.yml/i.test(msg);

export class DesktopUpdater {
  readonly packageFormat: PackageFormat;
  readonly canAutoInstall: boolean;
  private state: UpdateState;
  private checkPromise: Promise<UpdateState> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private silentCheck = false;
  private installerFile: string | undefined;
  private installAttempt: { returned: boolean } | null = null;
  private cancelQuit = false;
  private appImageBackup: { original: string; copy: string } | null = null;

  constructor(private readonly engine: AppUpdater, private readonly host: UpdaterHost) {
    this.packageFormat = detectPackageFormat(host);
    this.canAutoInstall = this.packageFormat === "nsis" || this.packageFormat === "appimage";
    this.state = this.snapshot({ phase: "idle" });
    if (this.canAutoInstall) this.setupEngine();
  }

  /**
   * AppImageUpdater starts the replacement with `spawnLog()` without awaiting it, then reports success and
   * queues app.quit(). A launch failure only rejects that promise, so route it to the engine's error event
   * where the recovery (restore the AppImage, cancel the queued quit, offer a retry) lives.
   */
  private routeSpawnFailures(): void {
    const engine = this.engine as unknown as { spawnLog?: (...args: unknown[]) => Promise<unknown> };
    const spawnLog = engine.spawnLog;
    if (typeof spawnLog !== "function") return;
    engine.spawnLog = (...args) =>
      spawnLog.apply(engine, args).catch((err: unknown) => {
        this.engine.emit("error", err instanceof Error ? err : new Error(String(err)));
        return false;
      });
  }

  getState(): UpdateState {
    return { ...this.state };
  }

  private snapshot(patch: Partial<UpdateState> & Pick<UpdateState, "phase">): UpdateState {
    return {
      ...(this.state ?? {}),
      ...patch,
      currentVersion: this.host.version,
      canAutoInstall: this.canAutoInstall,
      packageFormat: this.packageFormat,
    };
  }

  private update(patch: Partial<UpdateState>): UpdateState {
    this.state = this.snapshot({ phase: this.state.phase, ...patch });
    this.host.broadcast(this.getState());
    return this.getState();
  }

  private setupEngine(): void {
    this.routeSpawnFailures();
    this.engine.autoDownload = true;
    // electron-updater's quit hook would bypass quitAndInstall()'s busy-guard, backup and failure handling.
    this.engine.autoInstallOnAppQuit = false;
    this.engine.allowPrerelease = false;
    if (this.host.feedUrl) this.engine.setFeedURL({ provider: "generic", url: this.host.feedUrl });

    this.engine.on("checking-for-update", () => {
      this.update({ phase: "checking", installFailed: false, busy: false, message: "Checking for updates…", checkedAt: Date.now() });
    });
    this.engine.on("update-available", (info) => {
      this.update({
        phase: "available",
        availableVersion: info.version,
        releaseUrl: `${GITHUB_RELEASES_URL}/tag/v${info.version}`,
        message: `Version ${info.version} found. Downloading…`,
        checkedAt: Date.now(),
      });
    });
    this.engine.on("update-not-available", () => {
      this.update({ phase: "not-available", availableVersion: undefined, progress: undefined, message: "cdesign is up to date.", checkedAt: Date.now() });
    });
    this.engine.on("download-progress", (p) => {
      this.update({ phase: "downloading", progress: Math.round(p.percent), message: `Downloading update (${Math.round(p.percent)}%)…` });
    });
    this.engine.on("update-downloaded", (info) => {
      this.installerFile = info.downloadedFile;
      this.update({
        phase: "downloaded",
        installFailed: false,
        busy: false,
        availableVersion: info.version,
        progress: 100,
        releaseUrl: `${GITHUB_RELEASES_URL}/tag/v${info.version}`,
        message: `Version ${info.version} is ready to install.`,
      });
    });
    this.engine.on("error", (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.installAttempt) return this.failInstall(msg);
      this.reportCheckError(msg);
    });
  }

  private reportCheckError(msg: string): void {
    const noFeed = isNoFeed(msg);
    if (this.silentCheck && noFeed) {
      this.update({ phase: "not-available", message: "No update has been published yet.", checkedAt: Date.now() });
      return;
    }
    this.update({
      phase: noFeed ? "not-available" : "error",
      message: noFeed ? "No release has been published on GitHub yet." : `Could not check for updates: ${msg}`,
      checkedAt: Date.now(),
    });
  }

  startBackgroundChecks(): void {
    if (!this.canAutoInstall) return;
    this.startupTimer = setTimeout(() => void this.checkForUpdates(true), 5000);
    this.startupTimer.unref();
    this.timer = setInterval(() => void this.checkForUpdates(true), 4 * 60 * 60 * 1000);
    this.timer.unref();
  }

  dispose(): void {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.timer) clearInterval(this.timer);
    this.startupTimer = null;
    this.timer = null;
    if (this.appImageBackup) fs.rmSync(this.appImageBackup.copy, { force: true });
    this.appImageBackup = null;
  }

  async checkForUpdates(silent = false): Promise<UpdateState> {
    if (!this.canAutoInstall) return this.getState();
    if (this.checkPromise) return this.checkPromise;
    this.silentCheck = silent;
    this.checkPromise = (async () => {
      try {
        await this.engine.checkForUpdates();
      } catch (err) {
        if (this.state.phase === "checking") this.reportCheckError(err instanceof Error ? err.message : String(err));
      }
      return this.getState();
    })().finally(() => {
      this.checkPromise = null;
      this.silentCheck = false;
    });
    return this.checkPromise;
  }

  /**
   * Starts the downloaded installer; electron-updater then quits the app. Refused while an agent turn or
   * export runs. Services are left running here and released by the quit lifecycle, so a failed start
   * leaves the app and daemon fully usable. Resolves to whether the installer was started.
   */
  async quitAndInstall(): Promise<boolean> {
    if (!this.canAutoInstall || this.state.phase !== "downloaded" || this.state.installing) return false;
    const busy = await this.isBusy();
    if (busy !== false) {
      this.update({
        installFailed: true,
        busy: busy === true,
        message:
          busy === "unknown"
            ? "cdesign could not confirm the viewer service is idle. Retry in a moment. If the viewer is offline, quit and reopen cdesign, then check for updates again."
            : "An agent chat turn or website export is still running. Restart to update once it finishes.",
      });
      return false;
    }
    // The state may have changed while the daemon was being asked.
    if (this.state.phase !== "downloaded" || this.state.installing) return false;
    // electron-updater would quit anyway and try to open the missing file.
    if (this.installerFile && !fs.existsSync(this.installerFile)) {
      this.update({ phase: "error", installFailed: true, busy: false, message: "The downloaded installer was not found. Check for updates again." });
      return false;
    }
    // The updater deletes the running AppImage first: without a usable backup a failed install could lose the app.
    const backupError = this.backupAppImage();
    if (backupError) {
      this.update({ installFailed: true, busy: false, message: `Could not back up the current AppImage, so the update was not started: ${backupError}` });
      return false;
    }
    this.update({ installing: true, installFailed: false, busy: false, message: "Restarting to update…" });
    const attempt = { returned: false };
    this.installAttempt = attempt;
    try {
      this.engine.quitAndInstall(false, true);
    } catch (err) {
      this.failInstall(err instanceof Error ? err.message : String(err), false);
      return false;
    }
    // BaseUpdater.install() reports a synchronous failure through the error event (already handled by now)
    // and returns normally, so "no exception" does not mean the installer started.
    if (this.installAttempt !== attempt) return false;
    attempt.returned = true;
    return true;
  }

  /** An unanswered question is not an idle daemon: it may still be running a turn. */
  private async isBusy(): Promise<boolean | "unknown"> {
    return this.host.isBusy().catch(() => "unknown" as const);
  }

  /** True once when a failed install must stop the quit that electron-updater already queued. */
  consumeCancelledQuit(): boolean {
    const cancel = this.cancelQuit;
    this.cancelQuit = false;
    return cancel;
  }

  /** The quit was vetoed after the installer had started. */
  abortInstall(): void {
    if (!this.state.installing) return;
    this.failInstall("the window close was cancelled.", false);
  }

  private failInstall(reason: string, quitQueued = true): void {
    // A failure reported after quitAndInstall() returned means app.quit() is already queued.
    this.cancelQuit = quitQueued && this.installAttempt?.returned === true;
    this.installAttempt = null;
    // electron-updater keeps this set after an asynchronous spawn failure and would ignore a retry.
    (this.engine as unknown as { quitAndInstallCalled: boolean }).quitAndInstallCalled = false;
    this.restoreAppImage();
    // The installer may have been consumed before the attempt fell through (AppImage moves it).
    const consumed = this.installerFile !== undefined && !fs.existsSync(this.installerFile);
    this.update({
      phase: consumed ? "error" : "downloaded",
      installing: false,
      installFailed: true,
      busy: false,
      message: `Could not install the update: ${reason}` + (consumed ? " Check for updates again to download it again." : " You can retry."),
    });
  }

  /** AppImageUpdater deletes the running AppImage before moving the new one into place. Returns an error text, or null once a usable backup exists. */
  private backupAppImage(): string | null {
    const original = this.host.appImagePath;
    if (this.packageFormat !== "appimage" || !original) return null;
    const copy = `${original}.cdesign-previous`;
    try {
      fs.rmSync(copy, { force: true });
      try {
        fs.linkSync(original, copy);
      } catch {
        fs.copyFileSync(original, copy); // hard links are not available on every filesystem
      }
      if (fs.statSync(copy).size !== fs.statSync(original).size) throw new Error("the backup is incomplete");
      this.appImageBackup = { original, copy };
      return null;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      try {
        fs.rmSync(copy, { force: true });
      } catch (cleanupErr) {
        // Keep the original failure as the reported cause; the cleanup problem is only appended.
        return `${reason} (cleanup of ${copy} also failed: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)})`;
      }
      return reason;
    }
  }

  private restoreAppImage(): void {
    if (!this.appImageBackup) return;
    const { original, copy } = this.appImageBackup;
    this.appImageBackup = null;
    try {
      fs.renameSync(copy, original);
      // rename() is a no-op when both names still link the same file.
      fs.rmSync(copy, { force: true });
    } catch (err) {
      console.error(`Could not restore the AppImage; a copy remains at ${copy}:`, err);
    }
  }
}
