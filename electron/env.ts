import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Enriches `process.env.PATH` when launched from a desktop environment (AppImage / Windows shortcut) so the
 * daemon can find the agent CLIs it spawns (`claude`, `codex`, `agy`) and Chrome.
 */
export function enrichProcessPath(): void {
  const sep = path.delimiter;
  const home = os.homedir();
  const seen = new Set<string>();
  const entries: string[] = [];
  const pushDir = (dir: string | undefined) => {
    const clean = dir?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    entries.push(clean);
  };

  for (const existing of (process.env.PATH ?? "").split(sep)) pushDir(existing);

  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    for (const candidate of [
      path.join(home, ".bun", "bin"),
      path.join(home, ".local", "bin"),
      path.join(appData, "npm"),
      path.join(localAppData, "agy", "bin"),
    ]) {
      if (fs.existsSync(candidate)) pushDir(candidate);
    }
  } else {
    if (!process.stdin.isTTY) {
      try {
        const shell = process.env.SHELL || "/bin/sh";
        const shellPath = execFileSync(shell, ["-lc", 'printf "%s" "$PATH"'], { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] });
        for (const p of shellPath.split(sep)) pushDir(p);
      } catch {
        /* non-fatal when the login shell probe fails (fish and others may reject -lc) */
      }
    }
    for (const candidate of [
      path.join(home, ".local", "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".volta", "bin"),
      path.join(home, "n", "bin"),
      path.join(home, ".local", "share", "mise", "shims"),
      "/opt/homebrew/bin",
      "/home/linuxbrew/.linuxbrew/bin",
      "/usr/local/bin",
      "/usr/bin",
    ]) {
      if (fs.existsSync(candidate)) pushDir(candidate);
    }
  }
  process.env.PATH = entries.join(sep);
}
