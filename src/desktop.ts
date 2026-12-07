import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "./store";

/** How the running desktop app (Electron) is reached by the CLI; written by the app, read by `cdesign open`. */
export type DesktopInfo = { pid: number; port: number; token: string; daemonPort: number };

export const LAUNCHER_MARKER = "cdesign-desktop-launcher";

export const desktopPath = () => join(homeDir(), "desktop.json");

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export function writeDesktopInfo(info: DesktopInfo) {
  mkdirSync(homeDir(), { recursive: true });
  writeFileSync(desktopPath(), JSON.stringify(info), { mode: 0o600 }); // holds the control token
  try { chmodSync(desktopPath(), 0o600); } catch { /* not supported on this filesystem */ }
}

/** Removes the file only when it still describes `pid`, so a newer app instance keeps its own. */
export function clearDesktopInfo(pid: number) {
  const info = readDesktopInfo();
  if (!info || info.pid === pid) rmSync(desktopPath(), { force: true });
}

export function readDesktopInfo(): DesktopInfo | null {
  try {
    if (!existsSync(desktopPath())) return null;
    const d = JSON.parse(readFileSync(desktopPath(), "utf8")) as Partial<DesktopInfo>;
    const ok = [d.pid, d.port, d.daemonPort].every((n) => Number.isSafeInteger(n) && (n as number) > 0) && typeof d.token === "string" && d.token.length >= 16;
    return ok && alive(d.pid!) ? (d as DesktopInfo) : null;
  } catch { return null; }
}

export type OpenRoute = "browser" | "desktop" | "none";

/**
 * Where `cdesign open` shows the project: the running desktop app unless the browser is forced
 * (`--browser` / CDESIGN_BROWSER=1); an already open viewer tab suppresses the system browser as before.
 */
export function planOpen(o: { quiet: boolean; tabs: number; forceBrowser: boolean; desktop: DesktopInfo | null; daemonPort: number }): OpenRoute {
  if (o.quiet) return "none";
  if (!o.forceBrowser && o.desktop && o.desktop.daemonPort === o.daemonPort) return "desktop";
  return o.tabs ? "none" : "browser";
}

/** Asks the desktop app to focus its window and show `url`; false when it is unreachable or refuses. */
export async function focusDesktop(desktop: DesktopInfo, url: string): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${desktop.port}/focus`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${desktop.token}` },
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(3000),
    });
    return r.ok;
  } catch { return false; }
}
