import { linkSync, lstatSync, readFileSync, realpathSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { homeDir } from "./store";
import { uninstallOwnedMcp } from "./install";
import { LAUNCHER_MARKER } from "./desktop";

const SCRIPT_MARKER = "cdesign-script-launcher";
const stat = (path: string) => {
  try { return lstatSync(path); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
};
const read = (path: string) => stat(path)?.isFile() ? readFileSync(path, "utf8") : "";
const comparable = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
const under = (path: string, base: string) => comparable(path) === comparable(base) || comparable(path).startsWith(comparable(base.endsWith(sep) ? base : base + sep));

function safeParent(path: string) {
  let parent = dirname(path);
  while (!stat(parent) && parent !== dirname(parent)) parent = dirname(parent);
  if (comparable(realpathSync(parent)) !== comparable(parent)) throw new Error(`Parent directory resolves through a link: ${parent}`);
}

function launcherTarget(text: string, windows: boolean): string | null {
  const lines = text.trim().split(/\r?\n/);
  if (windows) {
    if (lines[0] !== "@echo off") return null;
    const match = lines.at(-1)?.match(/^"[^"]+" "([^"]+)[\\/]src[\\/]cli\.ts" %\*$/);
    return match?.[1] ?? null;
  }
  if (lines[0] !== "#!/usr/bin/env bash" || !lines.includes('export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"')) return null;
  const match = lines.at(-1)?.match(/^exec (?:\\.|[^\s\\])+ ((?:\\.|[^\s\\])+) "\$@"$/);
  const path = match?.[1].replace(/\\(.)/g, "$1");
  return path?.endsWith("/src/cli.ts") ? dirname(dirname(path)) : null;
}

function archiveOwned(root: string, legacyWindows: boolean) {
  try {
    safeParent(join(root, "src", "cli.ts"));
    const provenance = read(join(root, ".install.json"));
    const manifest = provenance ? JSON.parse(provenance) : null;
    const knownArchive = manifest?.kind === "archive" && typeof manifest.repo === "string" && typeof manifest.ref === "string" &&
      (typeof manifest.sha === "string" && /^[a-f0-9]{40}$/.test(manifest.sha) || manifest.installer === "powershell");
    const oldPowershellArchive = legacyWindows && !provenance &&
      read(join(root, "install.ps1")).includes("Expand-Archive") && stat(join(root, "install.sh"))?.isFile();
    const pkg = JSON.parse(read(join(root, "package.json")));
    return (knownArchive || oldPowershellArchive) && pkg.name === "cdesign" && pkg.bin?.cdesign === "src/cli.ts" && stat(join(root, "src", "cli.ts"))?.isFile() &&
      !stat(join(root, ".git"));
  } catch { return false; }
}

function stateRoots() {
  return [...new Set([resolve(homeDir()), resolve(homedir(), ".cdesign")])];
}

function registeredProjectInside(root: string) {
  for (const state of stateRoots()) {
    const registry = join(state, "projects.json");
    let data: unknown;
    try { data = JSON.parse(readFileSync(registry, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`Could not read project registry: ${registry}`);
    }
    if (!Array.isArray(data) || data.some((path) => typeof path !== "string" || !isAbsolute(path)))
      throw new Error(`Could not verify project registry: ${registry}`);
    for (const project of data) {
      if (under(project, root)) return project;
      try { if (under(realpathSync(project), root)) return project; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
}

function archiveIdentity(root: string) {
  const node = lstatSync(root, { bigint: true });
  if (!node.isDirectory() || node.ino === 0n) throw new Error("Could not verify the archive directory identity.");
  return { root, device: String(node.dev), inode: String(node.ino), created: String(node.birthtimeNs) };
}

function protectState(root: string) {
  for (const path of stateRoots()) {
    const physical = stat(path) ? realpathSync(path) : path;
    if ([path, physical].some((state) => under(root, state) || under(state, root)))
      throw new Error(`Install path overlaps cdesign state: ${root}`);
  }
}

function desktopOwned(text: string, launcher: string, root: string) {
  const escaped = launcher.replace(/[\\"$`]/g, "\\$&");
  return text.startsWith("[Desktop Entry]\nType=Application\nName=cdesign\nComment=Open the cdesign viewer\n") &&
    text.includes(`\nIcon=${join(root, "ui", "icon.svg")}\n`) &&
    ["app", "restart --open", "close --all"].every((args) => text.includes(`\nExec="${escaped}" ${args}\n`));
}

export async function uninstallScript(args: string[], stop: (roots: string[]) => Promise<void>) {
  if (args.some((arg) => arg !== "--dry-run" && arg !== "--yes")) throw new Error("Usage: cdesign uninstall [--dry-run] [--yes]");
  const windows = process.platform === "win32";
  const home = resolve(homedir());
  const launch = join(home, ".local", "bin", windows ? "cdesign.cmd" : "cdesign");
  const defaultRoot = join(home, ".local", "share", "cdesign");
  safeParent(launch);
  const launchText = read(launch);
  if (launchText.includes(LAUNCHER_MARKER)) {
    console.log("Desktop installation detected. Kept its launcher, MCP registrations, and files.");
    return 0;
  }
  const target = launcherTarget(launchText, windows);
  if (stat(launch) && !target) throw new Error(`Kept unrecognized launcher: ${launch}`);
  if (target && !isAbsolute(target)) throw new Error(`Kept launcher with a relative target: ${launch}`);
  const root = target ? resolve(target) : defaultRoot;
  safeParent(root);
  protectState(root);
  const legacyWindows = windows && !!target && comparable(root) === comparable(defaultRoot);
  const node = stat(root);
  const receiptPath = root + ".uninstall.json";
  const hasReceipt = !!stat(receiptPath);
  const receipt = hasReceipt ? JSON.parse(read(receiptPath)) : null;
  if (hasReceipt && (receipt?.version !== 1 || receipt.root !== root || receipt.launcher !== launchText ||
      !/^\d+$/.test(receipt.inode) || !/^\d+$/.test(receipt.device) || !/^\d+$/.test(receipt.created)))
    throw new Error(`Kept unrecognized uninstall record: ${receiptPath}`);
  const archiveProof = () => {
    if (!receipt) return archiveOwned(root, legacyWindows);
    const identity = archiveIdentity(root);
    return identity.device === receipt.device && identity.inode === receipt.inode && identity.created === receipt.created;
  };
  const linked = node?.isSymbolicLink();
  if (receipt && node && !node.isDirectory()) throw new Error("The archive path changed during an earlier uninstall.");
  const marked = launchText.includes(SCRIPT_MARKER);
  const paths: string[] = [];
  const archiveState = () => {
    const name = readdirSync(root).find((name) => [".cdesign", ".git", "daemon.json", "daemon.log", "desktop.json", "projects.json", "tunnel.json", "publisher", "publisher.json"].includes(name));
    return name ? join(root, name) : registeredProjectInside(root);
  };
  const roots = [root];
  if (linked) {
    if (!target || (!marked && !windows && !launchText.includes("export CDESIGN_INSTALL_LINK=")))
      throw new Error(`Could not prove ownership of linked installation: ${root}`);
    let checkout: string | undefined;
    try { checkout = realpathSync(root); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (checkout) {
      protectState(checkout);
      if (basename(checkout) === ".cdesign") throw new Error(`Kept link to cdesign state: ${root}`);
      roots.push(checkout);
    }
    paths.push(root);
  } else if (node) {
    if (!node.isDirectory() || !archiveProof()) throw new Error(`Could not prove archive ownership: ${root}`);
    const state = archiveState();
    if (state) throw new Error(`Kept install directory because it also contains cdesign state: ${state}`);
  }
  if (process.platform === "linux") {
    const entry = join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "applications", "cdesign.desktop");
    safeParent(entry);
    if (desktopOwned(read(entry), launch, root)) {
      paths.unshift(entry);
    }
  }
  if (receipt || (node && !linked)) paths.push(receiptPath);
  if (target) paths.push(launch);
  if (node && !linked) paths.unshift(root);
  if (!paths.length) {
    console.log("No script installation found. Project files, cdesign state, and Bun are kept.");
    return 0;
  }
  console.log("Uninstall plan\n- Stop a daemon running from this script installation, if present.\n- Remove verified script MCP registrations.");
  for (const path of paths) if (path !== receiptPath) console.log(`- ${path === root && linked ? "Unlink" : "Remove"} ${path}`);
  console.log("Project files, cdesign state, and Bun are kept.");
  if (args.includes("--dry-run")) return 0;
  if (!args.includes("--yes")) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Confirmation requires a terminal. Pass --yes to run non-interactively.");
    const tty = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!/^y(?:es)?$/i.test((await tty.question("Uninstall cdesign? [y/N] ")).trim())) return 0;
    } finally { tty.close(); }
  }

  if (read(launch) !== launchText) throw new Error("Launcher changed after confirmation. Run uninstall again.");
  if (node && !linked && (!archiveProof() || archiveState()))
    throw new Error("Archive ownership or contents changed after confirmation.");
  await stop(roots);
  if (node && !linked) {
    try {
      safeParent(root);
      protectState(root);
      if (!archiveProof() || archiveState()) throw new Error("Archive ownership or contents changed after confirmation.");
      if (!receipt) {
        // Keep provenance outside the tree so a partial recursive removal can be resumed.
        const temporary = receiptPath + "." + crypto.randomUUID() + ".tmp";
        try {
          writeFileSync(temporary, JSON.stringify({ version: 1, ...archiveIdentity(root), launcher: launchText }), { flag: "wx", mode: 0o600 });
          linkSync(temporary, receiptPath);
        } finally { rmSync(temporary, { force: true }); }
      }
      rmSync(root, { recursive: true });
    } catch (error) {
      console.error(`Could not remove ${root}: ${(error as Error).message}`);
      console.error("The launcher and uninstall record retain the target. If the installed CLI is unavailable, run bun <cdesign-checkout>/src/cli.ts uninstall --yes to resume.");
      return 1;
    }
  }
  const code = uninstallOwnedMcp(roots.map((path) => join(path, "src", "cli.ts")));
  if (code) return code;
  for (const path of paths) {
    if (path === root && !linked) continue;
    try {
      safeParent(path);
      if (!stat(path)) continue;
      if (path === launch && read(launch) !== launchText) throw new Error("Launcher ownership changed after confirmation.");
      if (path === root && !stat(path)?.isSymbolicLink()) throw new Error("Expected an install link.");
      if (path !== root && path !== launch && path !== receiptPath && !desktopOwned(read(path), launch, root))
        throw new Error("Desktop entry ownership changed after confirmation.");
      unlinkSync(path);
    } catch (error) {
      console.error(`Could not remove ${path}: ${(error as Error).message}`);
      return 1;
    }
  }
  return 0;
}
