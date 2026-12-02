import fs from "node:fs";
import path from "node:path";

/** Written into every launcher so a refresh only ever replaces files this app created. */
export const LAUNCHER_MARKER = "cdesign-desktop-launcher";

export interface LauncherTarget {
  platform: NodeJS.Platform;
  home: string;
  /** The AppImage file being run (`$APPIMAGE`); the only stable handle on Linux, the mount path changes every run. */
  appImage?: string;
  /** The installed app's `resources` folder (bun/ and runtime/ live there); stable for an NSIS install. */
  resourcesDir: string;
}

export function launcherPath(platform: NodeJS.Platform, home: string): string {
  return path.join(home, ".local", "bin", platform === "win32" ? "cdesign.cmd" : "cdesign");
}

const shQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Linux: runs the AppImage as plain Node (`ELECTRON_RUN_AS_NODE`: no window, no display needed) just to
 * start `cli.cjs` from the mount that run created, which then starts the bundled bun on the CLI.
 * Windows: the install folder is stable across updates, so the launcher calls the bundled bun directly.
 */
export function launcherScript(target: LauncherTarget): string {
  if (target.platform === "win32") {
    const resources = target.resourcesDir.replace(/%/g, "%%");
    return [
      "@echo off",
      `rem ${LAUNCHER_MARKER}: written by the cdesign desktop app; refreshed on every app start`,
      `set "CDESIGN_RESOURCES=${resources}\\runtime"`,
      `"${resources}\\bun\\bun.exe" "${resources}\\runtime\\src\\cli.ts" %*`,
      "exit /b %errorlevel%",
      "",
    ].join("\r\n");
  }
  if (target.platform !== "linux" || !target.appImage) {
    throw new Error("The CLI launcher is available from the packaged Linux AppImage and Windows app only.");
  }
  return [
    "#!/bin/sh",
    `# ${LAUNCHER_MARKER}: written by the cdesign desktop app; refreshed on every app start`,
    `APP=${shQuote(target.appImage)}`,
    'if [ ! -x "$APP" ]; then',
    '  echo "cdesign: the desktop app moved or was deleted (looked for $APP). Start it once to refresh this launcher." >&2',
    "  exit 127",
    "fi",
    `ELECTRON_RUN_AS_NODE=1 exec "$APP" -e 'require(process.env.APPDIR + "/resources/cli.cjs")' -- "$@"`,
    "",
  ].join("\n");
}

export interface LauncherResult {
  path: string;
  /** False when the file already had this exact content. */
  changed: boolean;
}

/** Installs or refreshes the launcher; refuses to overwrite a `cdesign` this app did not write (install.sh/install.ps1's). */
export function installLauncher(target: LauncherTarget): LauncherResult {
  const file = launcherPath(target.platform, target.home);
  const content = launcherScript(target);
  let existing: string | null = null;
  try {
    existing = fs.readFileSync(file, "utf8");
  } catch {
    /* none yet */
  }
  if (existing === content) return { path: file, changed: false };
  if (existing !== null && !existing.includes(LAUNCHER_MARKER)) {
    throw new Error(`${file} is a cdesign launcher from another install. Remove it first (or keep it: it already provides the CLI), then install again.`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return { path: file, changed: true };
}

/** Rewrites an installed launcher whose target moved (AppImage relocated, new install folder); never creates one. */
export function refreshLauncher(target: LauncherTarget): LauncherResult | null {
  const file = launcherPath(target.platform, target.home);
  try {
    if (!fs.readFileSync(file, "utf8").includes(LAUNCHER_MARKER)) return null;
    return installLauncher(target);
  } catch {
    return null;
  }
}
