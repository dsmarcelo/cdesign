import { afterEach, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
// electron-updater schedules `require("electron").autoUpdater.emit(...)` after a successful install start.
mock.module("electron", () => ({ autoUpdater: new EventEmitter(), default: { autoUpdater: new EventEmitter() } }));
import { AppImageUpdater } from "electron-updater";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopUpdater } from "../electron/updater";

const dirs: string[] = [];
const saved = process.env.APPIMAGE;
const rejections: unknown[] = [];
const onRejection = (e: unknown) => void rejections.push(e);
process.on("unhandledRejection", onRejection);
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (saved === undefined) delete process.env.APPIMAGE; else process.env.APPIMAGE = saved;
  rejections.length = 0;
});

/** The real AppImageUpdater (only its app adapter and download state are faked), driven through DesktopUpdater. */
function realUpdater(installerMode: number) {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-real-upd-"));
  dirs.push(dir);
  const appImage = join(dir, "cdesign.AppImage"), installer = join(dir, "downloaded.AppImage");
  writeFileSync(appImage, "old");
  writeFileSync(installer, "new");
  chmodSync(installer, installerMode);
  process.env.APPIMAGE = appImage;
  let quits = 0;
  const adapter: any = {
    version: "0.1.0", name: "cdesign", isPackaged: true, appUpdateConfigPath: join(dir, "app-update.yml"), userDataPath: dir, baseCachePath: dir,
    whenReady: async () => {}, relaunch() {}, quit: () => void quits++, onQuit() {},
  };
  const engine = new AppImageUpdater({ provider: "generic", url: "http://127.0.0.1:1" }, adapter) as any;
  const updater = new DesktopUpdater(engine, { version: "0.1.0", isPackaged: true, platform: "linux", appImagePath: appImage, isBusy: async () => false, broadcast: () => {} });
  engine.downloadedUpdateHelper = { file: installer, downloadedFileInfo: { isAdminRightsRequired: false } };
  engine.emit("update-downloaded", { version: "0.2.0", downloadedFile: installer });
  return { updater, engine, appImage, installer, quits: () => quits };
}

test("a replacement AppImage that cannot be launched cancels the quit, restores the original and allows a retry", async () => {
  const r = realUpdater(0o644); // not executable: the launch fails after the updater already replaced the file
  expect(await r.updater.quitAndInstall()).toBe(true); // the updater reports success and queues app.quit()
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(rejections).toEqual([]);
  expect(r.updater.consumeCancelledQuit()).toBe(true);
  expect(r.updater.getState()).toMatchObject({ installing: false, installFailed: true, message: expect.stringContaining("Could not install") });
  expect(readFileSync(r.appImage, "utf8")).toBe("old");
  expect(existsSync(`${r.appImage}.cdesign-previous`)).toBe(false);
  expect(r.engine.quitAndInstallCalled).toBe(false); // re-armed, so Retry reaches the updater again
});

test("a failure before the replacement (the updater throws synchronously) is reported without queuing a quit", async () => {
  const r = realUpdater(0o755);
  process.env.APPIMAGE = "relative/path.AppImage"; // the updater rejects non-absolute paths before touching anything
  expect(await r.updater.quitAndInstall()).toBe(false);
  expect(r.updater.consumeCancelledQuit()).toBe(false);
  expect(r.updater.getState()).toMatchObject({ installFailed: true, installing: false });
  expect(readFileSync(r.appImage, "utf8")).toBe("old");
});
