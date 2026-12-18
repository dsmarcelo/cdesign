import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

export type Comment = {
  id: string;
  file: string;
  cdId: string; // "line:col" of the element's start tag in `file`
  uses: string[]; // component instances the element sits in, innermost first: "file:line:col"
  selector: string;
  snippet: string;
  text: string;
  status: "draft" | "queued" | "sent" | "done"; // draft -> queued (Send in viewer) -> sent (agent ran review) -> done
  createdAt: string;
  /** Frame page (with its `#state`) the note was made on. A hint: the captured evidence decides what it refers to. */
  page?: string;
  /** Optional identifying metadata for detecting moved/mismatched source targets without silently retargeting. */
  tag?: string;
  targetText?: string;
  /** True when the stored source position no longer matches the original element. */
  detached?: boolean;
  detachedReason?: string;
  /** Handling chat turn that received this comment, when known. */
  turn?: { conversationId: string; itemId: string };
  /** Why a review marked the note done. */
  resolution?: "implemented" | "rejected";
};

export const dataDir = (root: string) => join(root, ".cdesign");
/** Creates .cdesign/ with a `*` .gitignore inside it, so comments, screenshots and the agent heartbeat (local-only state) never get committed, whatever the project's own .gitignore says. */
export function ensureDataDir(root: string) {
  const d = dataDir(root);
  mkdirSync(d, { recursive: true });
  const g = join(d, ".gitignore");
  if (!existsSync(g)) writeFileSync(g, "# cdesign local state (comments, screenshots, agent status): not for version control\n*\n");
  return d;
}
const path = (root: string) => join(dataDir(root), "comments.json");

export function readComments(root: string): Comment[] {
  try {
    const l = JSON.parse(readFileSync(path(root), "utf8")) as Comment[];
    for (const c of l) if ((c.status as string) === "open") c.status = "draft"; // older files
    return l;
  } catch {
    return [];
  }
}

export function writeComments(root: string, list: Comment[]) {
  ensureDataDir(root);
  writeFileSync(path(root), JSON.stringify(list, null, 2));
}

export function update(root: string, fn: (l: Comment[]) => void) {
  const l = readComments(root);
  fn(l);
  writeComments(root, l);
}

export const commentsPath = path;
export const hasData = (root: string) => existsSync(path(root));

// `cdesign wait` writes a heartbeat so the viewer can show whether an agent is listening
const agentPath = (root: string) => join(dataDir(root), "agent.json");
export function beat(root: string, waiting: boolean) {
  ensureDataDir(root);
  writeFileSync(agentPath(root), JSON.stringify({ waiting, at: Date.now() }));
}
export function listening(root: string): boolean {
  try {
    const a = JSON.parse(readFileSync(agentPath(root), "utf8"));
    return !!a.waiting && Date.now() - a.at < 6000;
  } catch {
    return false;
  }
}

// ---------- shipped resources ----------
/**
 * Folder holding `skills/` and `.claude-plugin/`. Agent CLIs read it from disk, so a packaged app (an Electron
 * `app.asar`) sets CDESIGN_RESOURCES to an unpacked copy; a checkout or curl install uses its own root.
 */
export function resourcesDir() {
  const dir = process.env.CDESIGN_RESOURCES;
  if (!dir) return join(import.meta.dir, "..");
  if (!isAbsolute(dir)) throw new Error(`CDESIGN_RESOURCES must be an absolute path, got "${dir}"`);
  return dir;
}
export const skillsDir = () => join(resourcesDir(), "skills");

// ---------- daemon registry (one viewer process for every project) ----------
export const homeDir = () => process.env.CDESIGN_HOME ?? join(homedir(), ".cdesign");
export const daemonPath = () => join(homeDir(), "daemon.json");
export const daemonLogPath = () => join(homeDir(), "daemon.log");
const projectsPath = () => join(homeDir(), "projects.json");

/** DNS-label-safe, stable id of a project folder: "my-app-1a2b3c". It is the subdomain of the project's viewer URL. */
export const projectId = (root: string) =>
  `${(basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "project").slice(0, 40)}-${createHash("sha1").update(root).digest("hex").slice(0, 6)}`;

export function readProjects(): string[] {
  try { return (JSON.parse(readFileSync(projectsPath(), "utf8")) as string[]).filter((r) => existsSync(r)); } catch { return []; }
}
export function writeProjects(roots: string[]) {
  mkdirSync(homeDir(), { recursive: true });
  writeFileSync(projectsPath(), JSON.stringify(roots, null, 2));
}

// ---------- fixed tunnel domain (optional; without it `tunnel` uses a random cloudflared quick-tunnel URL) ----------
/** No access control: anyone who knows the domain can open it */
export type TunnelConfig =
  | { provider: "ngrok"; domain: string; port: number }
  | { provider: "cloudflare"; domain: string; token: string; port: number }
  | { provider: "tailscale"; domain?: string; port: number; httpsPort?: number };
const tunnelPath = () => join(homeDir(), "tunnel.json");
export function readTunnelConfig(): TunnelConfig | null {
  try { return JSON.parse(readFileSync(tunnelPath(), "utf8")) as TunnelConfig; } catch { return null; }
}
export function writeTunnelConfig(c: TunnelConfig | null) {
  if (!c) return rmSync(tunnelPath(), { force: true });
  mkdirSync(homeDir(), { recursive: true });
  writeFileSync(tunnelPath(), JSON.stringify(c, null, 2), { mode: 0o600 }); // holds the tunnel token
}

export type TunnelRuntime = {
  pid: number;
  url: string;
  port: number;
  home: string;
  configHash: string;
};
const tunnelRuntimePath = () => join(homeDir(), "tunnel-runtime.json");
export function readTunnelRuntime(): TunnelRuntime | null {
  try {
    const t = JSON.parse(readFileSync(tunnelRuntimePath(), "utf8")) as TunnelRuntime;
    return t && Number.isSafeInteger(t.pid) && t.pid > 0 && typeof t.url === "string" && typeof t.port === "number" ? t : null;
  } catch { return null; }
}
export function writeTunnelRuntime(t: TunnelRuntime | null) {
  if (!t) return rmSync(tunnelRuntimePath(), { force: true });
  mkdirSync(homeDir(), { recursive: true });
  writeFileSync(tunnelRuntimePath(), JSON.stringify(t, null, 2));
}
