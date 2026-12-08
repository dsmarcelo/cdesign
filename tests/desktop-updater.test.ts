import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import fs, { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindQuitLifecycle } from "../electron/lifecycle";
import { daemonBusy, type DaemonHealth } from "../electron/daemon";
import { DesktopUpdater, detectPackageFormat } from "../electron/updater";
import type { UpdateState } from "../src/desktop-bridge";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

class FakeEngine extends EventEmitter {
  autoDownload = false;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  quitAndInstallCalled = false;
  feed: unknown;
  checks = 0;
  installs: unknown[][] = [];
  onInstall: () => void = () => {};
  onCheck: () => Promise<void> | void = () => {};
  setFeedURL(f: unknown) { this.feed = f; }
  async checkForUpdates() { this.checks++; this.emit("checking-for-update"); await this.onCheck(); return null; }
  quitAndInstall(...a: unknown[]) { this.installs.push(a); this.quitAndInstallCalled = true; this.onInstall(); }
}

function setup(over: { busy?: () => ReturnType<typeof daemonBusy>; platform?: NodeJS.Platform; appImage?: boolean; feedUrl?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-upd-"));
  dirs.push(dir);
  const appImage = join(dir, "cdesign.AppImage");
  const installer = join(dir, "new.AppImage");
  writeFileSync(appImage, "old");
  writeFileSync(installer, "new");
  const engine = new FakeEngine();
  const states: UpdateState[] = [];
  const updater = new DesktopUpdater(engine as never, {
    version: "0.1.0",
    isPackaged: true,
    platform: over.platform ?? "linux",
    appImagePath: over.appImage === false ? undefined : appImage,
    feedUrl: over.feedUrl,
    isBusy: over.busy ?? (async () => false),
    broadcast: (s) => states.push(s),
  });
  const download = (version = "0.2.0") => engine.emit("update-downloaded", { version, downloadedFile: installer });
  return { dir, appImage, installer, engine, states, updater, download };
}

test("package format decides whether the app can install updates itself", () => {
  expect(detectPackageFormat({ isPackaged: false, platform: "linux", appImagePath: "/a" })).toBe("dev");
  expect(detectPackageFormat({ isPackaged: true, platform: "win32" })).toBe("nsis");
  expect(detectPackageFormat({ isPackaged: true, platform: "linux", appImagePath: "/a" })).toBe("appimage");
  expect(detectPackageFormat({ isPackaged: true, platform: "linux" })).toBe("other");
});

describe("engine setup", () => {
  test("never installs on quit, downloads automatically, ignores prereleases, honours a generic feed", () => {
    const { engine } = setup({ feedUrl: "http://127.0.0.1:9/feed" });
    expect(engine.autoInstallOnAppQuit).toBe(false);
    expect(engine.autoDownload).toBe(true);
    expect(engine.allowPrerelease).toBe(false);
    expect(engine.feed).toEqual({ provider: "generic", url: "http://127.0.0.1:9/feed" });
  });
  test("dev and non-installable builds leave the engine and state alone", async () => {
    const { engine, updater } = setup({ appImage: false });
    expect(updater.canAutoInstall).toBe(false);
    expect(engine.autoInstallOnAppQuit).toBe(true);
    expect((await updater.checkForUpdates()).phase).toBe("idle");
    expect(engine.checks).toBe(0);
    expect(await updater.quitAndInstall()).toBe(false);
  });
});

describe("state machine", () => {
  test("check, available, download progress, downloaded", async () => {
    const { engine, updater, states, download } = setup();
    await updater.checkForUpdates();
    engine.emit("update-available", { version: "0.2.0" });
    engine.emit("download-progress", { percent: 41.6 });
    expect(updater.getState()).toMatchObject({ phase: "downloading", progress: 42 });
    download();
    expect(updater.getState()).toMatchObject({ phase: "downloaded", availableVersion: "0.2.0", progress: 100, releaseUrl: "https://github.com/dsmarcelo/cdesign/releases/tag/v0.2.0" });
    expect(states.at(-1)?.phase).toBe("downloaded");
    expect(states.every((s) => s.currentVersion === "0.1.0" && s.packageFormat === "appimage")).toBe(true);
  });
  test("concurrent checks share one engine call", async () => {
    const { engine, updater } = setup();
    let release!: () => void;
    engine.onCheck = () => new Promise<void>((r) => (release = r));
    const a = updater.checkForUpdates(), b = updater.checkForUpdates();
    expect(engine.checks).toBe(1);
    release();
    await Promise.all([a, b]);
    engine.onCheck = () => {};
    await updater.checkForUpdates();
    expect(engine.checks).toBe(2);
  });
  test("a missing release is not an error; a silent background check says nothing alarming", async () => {
    const { engine, updater } = setup();
    engine.onCheck = () => { engine.emit("error", new Error("Cannot find latest-linux.yml (404)")); };
    expect((await updater.checkForUpdates(true)).phase).toBe("not-available");
    expect((await updater.checkForUpdates(false)).message).toContain("No release");
  });
  test("real check failures surface as errors", async () => {
    const { engine, updater } = setup();
    engine.onCheck = () => { engine.emit("error", new Error("ECONNRESET")); };
    expect(await updater.checkForUpdates()).toMatchObject({ phase: "error", message: expect.stringContaining("ECONNRESET") });
  });
  test("an engine that throws without emitting still ends the check", async () => {
    const { engine, updater } = setup();
    engine.onCheck = () => { throw new Error("boom"); };
    expect((await updater.checkForUpdates()).phase).toBe("error");
  });
});

describe("busy-guard and install", () => {
  test("refuses to restart while a chat turn or export runs, keeping the download for later", async () => {
    let busy = true;
    const { engine, updater, download } = setup({ busy: async () => busy });
    download();
    expect(await updater.quitAndInstall()).toBe(false);
    expect(engine.installs).toEqual([]);
    expect(updater.getState()).toMatchObject({ phase: "downloaded", installFailed: true, busy: true });
    busy = false;
    expect(await updater.quitAndInstall()).toBe(true);
    expect(engine.installs).toEqual([[false, true]]);
    expect(updater.getState()).toMatchObject({ installing: true, installFailed: false, busy: false });
  });
  test("an unavailable daemon blocks installation and offers recovery", async () => {
    let health: DaemonHealth | null = null;
    const { engine, updater, download } = setup({ busy: () => daemonBusy(async () => health, 4747) });
    download();
    expect(await updater.quitAndInstall()).toBe(false);
    expect(engine.installs).toEqual([]);
    expect(updater.getState()).toMatchObject({ phase: "downloaded", installFailed: true, busy: false, message: expect.stringContaining("quit and reopen cdesign") });
    health = { pid: 1, port: 4747, busy: false };
    expect(await updater.quitAndInstall()).toBe(true);
  });
  test("is refused before a download, while installing, and when the installer file vanished", async () => {
    const s = setup();
    expect(await s.updater.quitAndInstall()).toBe(false);
    s.download();
    rmSync(s.installer);
    expect(await s.updater.quitAndInstall()).toBe(false);
    expect(s.updater.getState()).toMatchObject({ phase: "error", installFailed: true });
    expect(s.engine.installs).toEqual([]);
    const t = setup();
    t.download();
    expect(await t.updater.quitAndInstall()).toBe(true);
    expect(await t.updater.quitAndInstall()).toBe(false);
    expect(t.engine.installs.length).toBe(1);
  });
  test("the state changing while the daemon is asked cancels the restart", async () => {
    let release!: (v: boolean) => void;
    const { engine, updater, download } = setup({ busy: () => new Promise<boolean>((r) => (release = r)) });
    download();
    const p = updater.quitAndInstall();
    engine.emit("checking-for-update");
    release(false);
    expect(await p).toBe(false);
    expect(engine.installs).toEqual([]);
  });
});

describe("AppImage backup", () => {
  test("a missing or unwritable backup refuses the install before the updater touches the AppImage", async () => {
    const s = setup();
    s.download();
    chmodSync(s.dir, 0o555); // no room for the .cdesign-previous copy
    try {
      expect(await s.updater.quitAndInstall()).toBe(false);
    } finally { chmodSync(s.dir, 0o755); }
    expect(s.engine.installs).toEqual([]);
    expect(s.updater.getState()).toMatchObject({ phase: "downloaded", installFailed: true, message: expect.stringContaining("back up") });
    expect(s.updater.getState().installing).toBeFalsy();
    expect(readFileSync(s.appImage, "utf8")).toBe("old");
  });
  test("falls back to a copy when hard links are unavailable", async () => {
    const s = setup();
    s.download();
    const orig = fs.linkSync;
    (fs as any).linkSync = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };
    try { expect(await s.updater.quitAndInstall()).toBe(true); } finally { (fs as any).linkSync = orig; }
    expect(readFileSync(`${s.appImage}.cdesign-previous`, "utf8")).toBe("old");
  });
});

describe("failure recovery", () => {
  test("a synchronous installer failure keeps the app usable, restores the AppImage and allows a retry", async () => {
    const { appImage, engine, updater, download } = setup();
    download();
    engine.onInstall = () => {
      rmSync(appImage); // AppImageUpdater removes the running file first
      throw new Error("spawn EACCES");
    };
    expect(await updater.quitAndInstall()).toBe(false);
    expect(readFileSync(appImage, "utf8")).toBe("old");
    expect(existsSync(`${appImage}.cdesign-previous`)).toBe(false);
    expect(updater.consumeCancelledQuit()).toBe(false);
    expect(updater.getState()).toMatchObject({ phase: "downloaded", installing: false, installFailed: true, message: expect.stringContaining("retry") });
    engine.onInstall = () => {};
    expect(await updater.quitAndInstall()).toBe(true);
  });
  test("an asynchronous failure after quitAndInstall returned cancels the queued quit and re-arms the engine", async () => {
    const { appImage, engine, updater, download } = setup();
    download();
    expect(await updater.quitAndInstall()).toBe(true);
    expect(existsSync(`${appImage}.cdesign-previous`)).toBe(true);
    engine.emit("error", new Error("installer exited 1"));
    expect(updater.consumeCancelledQuit()).toBe(true);
    expect(updater.consumeCancelledQuit()).toBe(false);
    expect(engine.quitAndInstallCalled).toBe(false);
    expect(updater.getState()).toMatchObject({ phase: "downloaded", installFailed: true });
    expect(readFileSync(appImage, "utf8")).toBe("old");
  });
  test("if the installer file was consumed, the user is told to download again", async () => {
    const { installer, engine, updater, download } = setup();
    download();
    engine.onInstall = () => rmSync(installer);
    expect(await updater.quitAndInstall()).toBe(true);
    engine.emit("error", new Error("moved but failed"));
    expect(updater.getState()).toMatchObject({ phase: "error", installFailed: true, message: expect.stringContaining("again") });
  });
  test("a vetoed window close during install is recoverable", async () => {
    const { engine, updater, download } = setup();
    download();
    await updater.quitAndInstall();
    updater.abortInstall();
    expect(updater.getState()).toMatchObject({ phase: "downloaded", installing: false, installFailed: true });
    updater.abortInstall(); // no-op when nothing is installing
    expect(engine.installs.length).toBe(1);
  });
  test("a successful hand-off removes the AppImage backup on dispose", async () => {
    const { appImage, updater, download } = setup();
    download();
    await updater.quitAndInstall();
    updater.dispose();
    expect(existsSync(`${appImage}.cdesign-previous`)).toBe(false);
  });
  test("errors outside an install attempt never touch install state", async () => {
    const { engine, updater, download } = setup();
    download();
    engine.emit("error", new Error("late network blip"));
    expect(updater.consumeCancelledQuit()).toBe(false);
  });
});

test("a cancelled quit keeps the app alive through the quit lifecycle", () => {
  const { engine, updater, download } = setup();
  download();
  const handlers: Record<string, (e: { preventDefault: () => void }) => void> = {};
  let quitting = false, cleaned = false;
  bindQuitLifecycle({ on: (n, f) => void (handlers[n] = f as never), quit: () => {} }, { consumeCancelledQuit: () => updater.consumeCancelledQuit(), onQuitting: () => (quitting = true), cleanup: async () => void (cleaned = true) });
  return updater.quitAndInstall().then(() => {
    engine.emit("error", new Error("installer failed"));
    let prevented = false;
    handlers["before-quit"]!({ preventDefault: () => (prevented = true) });
    expect([prevented, quitting, cleaned]).toEqual([true, false, false]);
  });
});
