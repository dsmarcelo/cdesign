import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from "electron";
import updaterPkg from "electron-updater";
import type { CliInstallResult, DesktopInfo } from "../src/desktop-bridge.js";
import { clearDesktopInfo, writeDesktopInfo } from "../src/desktop.js";
import { startControlServer, type ControlServer } from "./control.js";
import { DEFAULT_PORT, probeDaemon, shutdownDaemon, spawnSidecar, startDaemon, type DaemonHandle } from "./daemon.js";
import { enrichProcessPath } from "./env.js";
import { bindQuitLifecycle } from "./lifecycle.js";
import { installLauncher, refreshLauncher, type LauncherTarget } from "./launcher.js";
import { guardNavigation, isTrustedSender, isTrustedUrl, isWebUrl } from "./security.js";
import { buildTrayMenu, type TrayProject } from "./tray.js";
import { DesktopUpdater, GITHUB_RELEASES_URL } from "./updater.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isSmokeTest = process.env.CDESIGN_SMOKE_TEST === "1";
const exeName = process.platform === "win32" ? "bun.exe" : "bun";

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

enrichProcessPath();
if (process.platform === "win32") app.setAppUserModelId("com.cdesign.desktop");

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let daemon: DaemonHandle | null = null;
let control: ControlServer | null = null;
let updater: DesktopUpdater | null = null;
let quitting = false;
let closingPromise: Promise<void> | null = null;
const externalOpens: string[] = [];

const daemonPort = () => daemon?.port ?? 0;
const homeDir = () => process.env.CDESIGN_HOME || path.join(os.homedir(), ".cdesign");
const daemonOrigin = () => `http://localhost:${daemonPort()}/`;

/** Where the bundled (or, in dev, checked-out) runtime lives. */
function runtimePaths() {
  if (app.isPackaged) {
    const resources = process.resourcesPath;
    const runtime = path.join(resources, "runtime");
    return { resources, runtime, bun: path.join(resources, "bun", exeName), icon: path.join(resources, "icon.png") };
  }
  const root = app.getAppPath();
  return { resources: root, runtime: root, bun: process.env.CDESIGN_BUN || "bun", icon: path.join(root, "build", "icon.png") };
}

async function shutdownServices(): Promise<void> {
  if (closingPromise) return closingPromise;
  closingPromise = (async () => {
    updater?.dispose();
    if (control) await control.close().catch(() => {});
    if (control) clearDesktopInfo(process.pid);
    tray?.destroy();
    tray = null;
    // Only a daemon this app spawned stops with it; an attached CLI/dev daemon keeps running.
    await daemon?.stop().catch(() => {});
  })();
  return closingPromise;
}

function showWindow(url?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow();
  if (url && isTrustedUrl(url, daemonPort())) void mainWindow.loadURL(url);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  refreshTray();
}

function createWindow(): BrowserWindow {
  const icon = fs.existsSync(runtimePaths().icon) ? runtimePaths().icon : undefined;
  // Popups on a daemon origin get the same hardening and no preload, so they never see the desktop bridge.
  const childOptions = {
    autoHideMenuBar: true,
    backgroundColor: "#0a0a0a",
    ...(icon ? { icon } : {}),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  };
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 800,
    minHeight: 560,
    title: "cdesign",
    backgroundColor: "#0a0a0a",
    show: !isSmokeTest,
    ...childOptions,
    webPreferences: { ...childOptions.webPreferences, preload: path.join(__dirname, "preload.cjs") },
  });

  // The veto itself stands; the update action just has to become usable again.
  win.webContents.on("will-prevent-unload", () => updater?.abortInstall());
  win.on("close", (event) => {
    if (quitting || isSmokeTest) return;
    // The daemon keeps serving coding agents (`cdesign wait`, MCP) until an explicit Quit.
    event.preventDefault();
    win.hide();
    refreshTray();
  });
  win.on("show", refreshTray);

  guardNavigation(
    win.webContents,
    daemonPort,
    (url) => {
      if (isSmokeTest) externalOpens.push(url);
      else void shell.openExternal(url);
    },
    childOptions
  );
  void win.loadURL(daemonOrigin());
  return win;
}

/** Registers a privileged handler that only the app's own main frame may call. */
function handleTrusted<A extends unknown[]>(channel: string, handler: (event: IpcMainInvokeEvent, ...args: A) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event, mainWindow, daemonPort())) throw new Error(`Blocked ${channel} from an untrusted sender`);
    return handler(event, ...(args as A));
  });
}

function launcherTarget(): LauncherTarget {
  return {
    platform: process.platform,
    home: os.homedir(),
    appImage: process.env.APPIMAGE,
    resourcesDir: process.resourcesPath,
  };
}

/** Writes the stable `cdesign` launcher and registers `cdesign mcp` with the installed agents. */
function installCliAndMcp(): CliInstallResult {
  if (!app.isPackaged) return { ok: false, message: "The launcher is installed from the packaged app. In development, use `bun src/cli.ts`." };
  const lines: string[] = [];
  try {
    const { path: launcher } = installLauncher(launcherTarget());
    lines.push(`Launcher: ${launcher}`);
    const dir = path.dirname(launcher);
    if (process.platform === "win32") addToUserPath(dir, lines);
    else if (!(process.env.PATH ?? "").split(path.delimiter).includes(dir)) lines.push(`Add ${dir} to your PATH to run \`cdesign\` from a shell.`);

    const { bun, runtime } = runtimePaths();
    const mcp = spawnSync(bun, [path.join(runtime, "src", "cli.ts"), "install-mcp"], {
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
      env: { ...process.env, CDESIGN_RESOURCES: runtime, CDESIGN_LAUNCHER: launcher },
    });
    lines.push((mcp.stdout + mcp.stderr).trim() || "MCP registration finished.");
    return { ok: mcp.status === 0, message: lines.join("\n") };
  } catch (err) {
    lines.push(err instanceof Error ? err.message : String(err));
    return { ok: false, message: lines.join("\n") };
  }
}

function addToUserPath(dir: string, lines: string[]): void {
  const script = `$p=[Environment]::GetEnvironmentVariable('Path','User'); if (($p -split ';') -notcontains $env:CD_DIR) { [Environment]::SetEnvironmentVariable('Path', ("$p;$env:CD_DIR").TrimStart(';'), 'User'); 'added' }`;
  const r = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", windowsHide: true, env: { ...process.env, CD_DIR: dir } });
  if (r.stdout.includes("added")) lines.push(`Added ${dir} to your PATH. Open a new terminal to use \`cdesign\`.`);
}

async function installCliWithDialog(): Promise<void> {
  const result = installCliAndMcp();
  const options = {
    type: result.ok ? ("info" as const) : ("error" as const),
    title: "Install CLI / Register MCP",
    message: result.ok ? "cdesign CLI installed" : "Could not finish the installation",
    detail: result.message,
  };
  if (mainWindow) await dialog.showMessageBox(mainWindow, options);
  else await dialog.showMessageBox(options);
}

function registerIpc(): void {
  handleTrusted("cdesign:get-info", (): DesktopInfo => ({
    version: app.getVersion(),
    platform: process.platform,
    isPackaged: app.isPackaged,
    packageFormat: updater?.packageFormat ?? "dev",
    canAutoInstall: updater?.canAutoInstall ?? false,
  }));
  handleTrusted("cdesign:pick-folder", async () => {
    const options = { title: "Add a project folder", properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[] };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
  });
  handleTrusted("cdesign:install-cli", () => installCliAndMcp());
  handleTrusted("cdesign:update-get-state", () => updater?.getState());
  handleTrusted("cdesign:update-check", () => updater?.checkForUpdates(false));
  handleTrusted("cdesign:update-install", () => updater?.quitAndInstall() ?? false);
  handleTrusted("cdesign:open-external", async (_event, url: unknown) => {
    if (typeof url === "string" && isWebUrl(url)) await shell.openExternal(url);
  });
}

function installMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [
        { label: "Install CLI / Register MCP…", click: () => void installCliWithDialog() },
        { type: "separator" },
        { label: "Hide to tray", accelerator: "CmdOrCtrl+W", click: () => mainWindow?.close() },
        { label: "Quit", accelerator: process.platform === "win32" ? "Alt+F4" : "CmdOrCtrl+Q", click: () => app.quit() },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
    {
      label: "Help",
      submenu: [
        { label: "Check for updates", click: () => void updater?.checkForUpdates(false) },
        { label: "Releases on GitHub", click: () => void shell.openExternal(GITHUB_RELEASES_URL) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function listProjects(): Promise<TrayProject[]> {
  try {
    const res = await fetch(`http://127.0.0.1:${daemonPort()}/__cd/projects`, { signal: AbortSignal.timeout(1500) });
    const body = (await res.json()) as { projects?: TrayProject[] };
    return (body.projects ?? []).filter((p) => isTrustedUrl(p.url, daemonPort()));
  } catch {
    return [];
  }
}

function refreshTray(): void {
  if (!tray) return;
  void listProjects().then((projects) => {
    if (!tray) return;
    const visible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    tray.setContextMenu(
      Menu.buildFromTemplate(
        buildTrayMenu(projects, visible, {
          showWindow: () => showWindow(),
          hideWindow: () => mainWindow?.close(),
          openProject: (url) => showWindow(url),
          quit: () => app.quit(),
        })
      )
    );
  });
}

function createTray(): void {
  const icon = nativeImage.createFromPath(runtimePaths().icon);
  tray = new Tray(icon.isEmpty() ? icon : icon.resize({ width: 22, height: 22 }));
  tray.setToolTip("cdesign");
  tray.on("click", () => showWindow());
  refreshTray();
  setInterval(refreshTray, 15_000).unref();
}

async function runSmokeTest(win: BrowserWindow): Promise<void> {
  const port = daemonPort();
  const reg = (await (await fetch(`http://127.0.0.1:${port}/__cd/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ root: process.env.CDESIGN_SMOKE_PROJECT, mode: "html" }),
  })).json()) as { url?: string; error?: string };
  if (!reg.url) throw new Error(`Could not register the smoke project: ${reg.error}`);

  const loaded = () => new Promise<void>((resolve) => win.webContents.once("did-finish-load", () => resolve()));
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await loaded();
  const run = <T>(code: string) => win.webContents.executeJavaScript(code) as Promise<T>;

  // Project switching across a subdomain, then a hash route.
  const switched = loaded();
  void win.loadURL(reg.url);
  await switched;
  await pause(500);
  await run(`location.hash = "#flow:main"`);
  await pause(300);

  const state = await run<{ href: string; bridge: boolean; info: unknown; iframeBlocked: boolean | null }>(`(async () => {
    const info = await window.cdesignDesktop.getInfo();
    const frame = document.createElement("iframe");
    frame.src = location.origin + "/";
    document.body.appendChild(frame);
    await new Promise((r) => frame.addEventListener("load", r, { once: true }));
    let iframeBlocked = null;
    try { await frame.contentWindow.cdesignDesktop.getInfo(); iframeBlocked = false; } catch { iframeBlocked = true; }
    return { href: location.href, bridge: typeof window.cdesignDesktop === "object", info, iframeBlocked };
  })()`);

  // Foreign navigations are dropped; web links go to the system browser; popups are denied.
  const before = state.href.split("#")[0];
  await run(`location.href = "data:text/html,<p>blocked</p>"`).catch(() => {});
  await pause(300);
  await run(`location.href = "file:///etc/hostname"`).catch(() => {});
  await pause(300);
  await run(`location.href = "https://example.com/"`).catch(() => {});
  await pause(300);
  const popup = await run<boolean>(`window.open("https://example.org/") === null`);
  await pause(300);
  const after = win.webContents.getURL().split("#")[0];

  const result = { ...state, stayedOnApp: after === before, popupDenied: popup, externalOpens };
  console.log("cdesign smoke test:", JSON.stringify(result));
  const ok =
    result.bridge &&
    result.iframeBlocked === true &&
    result.stayedOnApp &&
    result.popupDenied &&
    externalOpens.includes("https://example.com/") &&
    externalOpens.includes("https://example.org/") &&
    !externalOpens.some((u) => !u.startsWith("https://example."));
  if (!ok) throw new Error("Smoke test assertions failed");
}

app.on("second-instance", () => showWindow());
app.on("activate", () => showWindow());
// The tray keeps the app (and the daemon) alive after the last window is hidden.
app.on("window-all-closed", () => {});

bindQuitLifecycle(app, {
  consumeCancelledQuit: () => updater?.consumeCancelledQuit() ?? false,
  onQuitting: () => {
    quitting = true;
  },
  cleanup: shutdownServices,
});

app
  .whenReady()
  .then(async () => {
    const { runtime, bun } = runtimePaths();
    const requested = process.env.CDESIGN_PORT === undefined ? undefined : Number(process.env.CDESIGN_PORT);
    const preferredPort = requested !== undefined && Number.isInteger(requested) && requested >= 0 ? requested : DEFAULT_PORT;
    daemon = await startDaemon({
      homeDir: homeDir(),
      preferredPort,
      probe: probeDaemon,
      shutdown: shutdownDaemon,
      spawn: () => spawnSidecar({ bun, cli: path.join(runtime, "src", "cli.ts"), resources: runtime, homeDir: homeDir(), port: requested === undefined ? undefined : preferredPort, env: process.env }),
    });

    control = await startControlServer({ daemonPort, show: (url) => showWindow(url) });
    writeDesktopInfo({ pid: process.pid, port: control.port, token: control.token, daemonPort: daemonPort() });

    if (app.isPackaged) refreshLauncher(launcherTarget());

    updater = new DesktopUpdater(updaterPkg.autoUpdater, {
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      platform: process.platform,
      appImagePath: process.env.APPIMAGE,
      feedUrl: process.env.CDESIGN_UPDATE_URL?.trim() || undefined,
      isBusy: async () => Boolean((await probeDaemon(daemonPort()))?.busy),
      broadcast: (state) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send("cdesign:update-state", state);
        }
      },
    });
    installMenu();
    registerIpc();
    mainWindow = createWindow();

    if (isSmokeTest) {
      try {
        await runSmokeTest(mainWindow);
        quitting = true;
        await shutdownServices();
        app.exit(0);
      } catch (err) {
        console.error(err);
        await shutdownServices();
        app.exit(1);
      }
      return;
    }

    createTray();
    updater.startBackgroundChecks();
  })
  .catch(async (err) => {
    console.error("Failed to start cdesign:", err);
    await shutdownServices();
    app.exit(1);
  });
