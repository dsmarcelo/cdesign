#!/usr/bin/env bun
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import qrcode from "qrcode-terminal";
import { exportWebsite, previewWebsite, websiteDefaults, saveWebsite } from "./export";
import { configurePublisher, publishWebsite } from "./publish";
import { Updater, runtimeFingerprint } from "./updater";
import { serveDaemon, DEFAULT_PORT } from "./server";
import { imageFile } from "./chat-images";
import { screenshot } from "./shot";
import { previewOf, sourceOfPreview } from "./render";
import { components as componentIndex, listPages, adapter, tsxInfo } from "./modes";
import { relocateImports } from "./tsx";
import { componentPreview } from "./previews";
import { setup, readConfig, type SetupOptions } from "./project";
import * as tk from "./tokens";
import { context, folderGuidance, guidanceFiles, startup } from "./context";
import { listFlows, readFlow, newFlow, flowText, addFrame, stackFrame, removeFrame, pageFlowNote, FLOWS_DIR } from "./flows";
import { uninstallScript } from "./uninstall";
import { focusDesktop, planOpen, readDesktopInfo } from "./desktop";
import { beat, skillsDir, dataDir, ensureDataDir, daemonLogPath, daemonPath, homeDir, projectId, readComments, readTunnelConfig, writeTunnelConfig, update, commentsPath, type Comment } from "./store";

const [cmd = "restart-app", ...rest] = process.argv.slice(2);
const flag = (n: string) => {
  const i = rest.indexOf(n);
  return i < 0 ? undefined : rest.splice(i, 2)[1];
};

function setupOptions(): SetupOptions {
  const hasMode = rest.includes("--mode"), mode = flag("--mode");
  if (hasMode && mode !== "react" && mode !== "html") throw new Error("--mode must be react or html");
  const yes = rest.includes("--tailwind"), no = rest.includes("--no-tailwind");
  if (yes && no) throw new Error("Choose --tailwind or --no-tailwind");
  for (const f of ["--tailwind", "--no-tailwind"]) { const i = rest.indexOf(f); if (i >= 0) rest.splice(i, 1); }
  return { ...(mode ? { mode: mode as "react" | "html" } : {}), ...(yes || no ? { tailwind: yes } : {}) };
}

// ---------- skills (bundled only: they explain how to use cdesign) ----------
function printSkills(name?: string) {
  const dir = skillsDir();
  if (name && !readdirSync(dir).includes(name)) throw new Error(`Unknown skill: ${name}`);
  for (const d of readdirSync(dir)) {
    const f = join(dir, d, "SKILL.md");
    if (!existsSync(f)) continue;
    const body = readFileSync(f, "utf8").replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
    if (!name) {
      const description = readFileSync(f, "utf8").match(/^description:\s*(.+)$/m)?.[1] ?? d;
      console.log(`${d}: ${description}\n  Read: cdesign skills get ${d}`);
      continue;
    }
    if (d !== name) continue;
    console.log(`\n=== SKILL: ${d} ===\n\n${body}\n`);
  }
}

// ---------- project context ----------
function walk(dir: string, root: string, acc: string[] = [], depth = 0): string[] {
  if (depth > 5) return acc;
  for (const n of readdirSync(dir)) {
    if (["node_modules", ".git", ".cdesign", "dist", ".next", ".astro", "build"].includes(n)) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, root, acc, depth + 1);
    else acc.push(p.slice(root.length + 1));
  }
  return acc;
}

function printContext(root: string) {
  const files = walk(root, root);
  const css = files.filter((f) => /\.(css|scss)$/.test(f));
  const tokens: string[] = [];
  const hasTokens = tk.hasTailwindTokens(root) || tk.loadTokens(root) !== null;
  for (const f of css) {
    if (hasTokens && f === "design/tokens.css") continue; // generated; the digest below covers it
    const vars = [...readFileSync(join(root, f), "utf8").matchAll(/^\s*(--[\w-]+)\s*:/gm)].map((m) => m[1]);
    if (vars.length) tokens.push(`  ${f}: ${vars.length} custom properties (${vars.slice(0, 8).join(", ")}${vars.length > 8 ? ", …" : ""})`);
  }
  const tw = files.filter((f) => /tailwind\.config\.|@theme/.test(f));
  const comps = files.filter((f) => /(^|\/)(components?|features)\//i.test(f) && !/(^|\/)previews\//.test(f) && /\.(tsx|jsx|astro|vue|svelte|html)$/.test(f));
  const pages = files.filter((f) => /(^|\/)(pages|routes|app)\//.test(f) && /\.(tsx|jsx|astro|vue|svelte|html|mdx?)$/.test(f));
  const show = (t: string, l: string[], n = 25) => console.log(`${t} (${l.length})\n${l.slice(0, n).map((x) => (x.startsWith("  ") ? x : "  " + x)).join("\n") || "  none found"}${l.length > n ? `\n  … +${l.length - n}` : ""}\n`);
  const ds = join(root, "design", "design-system.md");
  console.log("=== DESIGN SYSTEM (design/design-system.md: source of truth, keep it in sync with every change) ===");
  console.log(existsSync(ds) ? readFileSync(ds, "utf8").trim() + "\n" : "missing. Run `cdesign init` to scaffold design/, then create the design system with the design-system skill.\n");
  const comps2 = [...componentIndex(root)].map(([n, p]) => `${readConfig(root).mode === "react" ? n : `<c-${n}>`} -> ${p}`);
  show("Prototype components", comps2.map((x) => "  " + x));
  if (hasTokens) console.log(tk.digest(root));
  console.log("=== PROJECT CONTEXT (reuse these, do not invent new tokens/components) ===");
  show("Project CSS custom properties", tokens);
  show("Tailwind config", tw);
  show("Components", comps);
  show("Pages / routes", pages);
  show("Prototypes in progress (design/prototype/)", files.filter((f) => f.startsWith("design/prototype/") && /\.(html|tsx)$/.test(f) && !f.includes("/_")));
  show("Preview entries", listPages(root));
}

// ---------- daemon lifecycle (one viewer process for every project) ----------
type DaemonInfo = { port: number; pid: number; startedAt?: number; instance?: string; fingerprint?: string; tunnel?: string | null; busy?: boolean; runtimeRoot?: string };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readDaemon = (): DaemonInfo | null => {
  try {
    const s = JSON.parse(readFileSync(daemonPath(), "utf8")) as DaemonInfo;
    return Number.isSafeInteger(s.pid) && s.pid > 0 && alive(s.pid) ? s : null;
  } catch { return null; }
};

function openBrowser(url: string) {
  const opener = process.platform === "win32" ? ["cmd", "/c", "start", "", url] : process.platform === "darwin" ? ["open", url] : ["xdg-open", url];
  try { Bun.spawn(opener, { stdio: ["ignore", "ignore", "ignore"] }).unref(); } catch { console.error(`Open ${url} in your browser`); }
}

function notifyError(title: string, body: string) {
  if (process.platform !== "linux" || process.stdout.isTTY) return;
  try { Bun.spawnSync(["notify-send", "-u", "critical", title, body], { stdio: ["ignore", "ignore", "ignore"] }); } catch { /* notify-send unavailable */ }
}

async function probeDaemon(port: number): Promise<DaemonInfo | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/__cd/health`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const h = (await r.json()) as DaemonInfo;
      if (Number.isSafeInteger(h.pid) && h.pid > 0) return h;
    }
  } catch { /* not answering or older daemon */ }
  try {
    const r = await fetch(`http://127.0.0.1:${port}/__cd/projects`, { signal: AbortSignal.timeout(1000) });
    if (r.ok) return { port, pid: 0 };
  } catch { /* not answering */ }
  return null;
}

/** readDaemon plus a real request, plus port fallback so orphaned daemons without daemon.json are still found. */
async function liveDaemon(preferredPort = DEFAULT_PORT): Promise<DaemonInfo | null> {
  const s = readDaemon();
  if (s) {
    const h = await probeDaemon(s.port);
    if (h) return { ...s, ...h, pid: h.pid || s.pid };
    if (!alive(s.pid)) try { rmSync(daemonPath(), { force: true }); } catch { /* ignore */ }
    return null;
  }
  try {
    const raw = JSON.parse(readFileSync(daemonPath(), "utf8")) as { pid?: number };
    if (raw.pid && !alive(raw.pid)) rmSync(daemonPath(), { force: true });
  } catch { /* no daemon.json */ }
  if (preferredPort > 0) {
    const orphan = await probeDaemon(preferredPort);
    if (orphan) return orphan;
  }
  return null;
}

/** The running viewer predates the installed code (e.g. after `cdesign update` or a git pull): it must restart to pick up new features. */
const stale = (info: DaemonInfo) => {
  if (info.fingerprint) return info.fingerprint !== runtimeFingerprint();
  if (!info.startedAt) return true;
  const provenance = statSync(join(import.meta.dir, "../.install.json"), { throwIfNoEntry: false });
  if (provenance && provenance.mtimeMs > info.startedAt) return true;
  try { return readdirSync(import.meta.dir).some((f) => f.endsWith(".ts") && statSync(join(import.meta.dir, f)).mtimeMs > info.startedAt!); } catch { return false; }
};

async function stopDaemon(target: DaemonInfo, options?: { preserveTunnel?: boolean }) {
  const query = `?force=1${options?.preserveTunnel ? "&preserveTunnel=1" : ""}`;
  await fetch(`http://127.0.0.1:${target.port}/__cd/shutdown${query}`, { method: "POST", signal: AbortSignal.timeout(2000) }).catch(() => {});
  if (target.pid > 0) {
    for (let i = 0; i < 30 && alive(target.pid); i++) await Bun.sleep(100);
    if (alive(target.pid)) {
      try { process.kill(target.pid, "SIGTERM"); } catch { /* already gone */ }
      for (let i = 0; i < 20 && alive(target.pid); i++) await Bun.sleep(100);
    }
    if (alive(target.pid)) {
      try { process.kill(target.pid, "SIGKILL"); } catch { /* already gone */ }
      for (let i = 0; i < 10 && alive(target.pid); i++) await Bun.sleep(100);
    }
  }
  for (let i = 0; i < 15 && (await probeDaemon(target.port)); i++) await Bun.sleep(100);
  try {
    const raw = JSON.parse(readFileSync(daemonPath(), "utf8")) as { pid?: number };
    if (!raw.pid || !alive(raw.pid)) rmSync(daemonPath(), { force: true });
  } catch { /* ignore */ }
}

async function spawnDaemon(port?: string, previousPid?: number): Promise<DaemonInfo> {
  mkdirSync(homeDir(), { recursive: true });
  const logPath = daemonLogPath();
  const logFd = openSync(logPath, "w");
  try {
    Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), "daemon", ...(port ? ["--port", port] : [])], {
      stdio: ["ignore", logFd, logFd],
      detached: true,
    }).unref();
  } finally {
    closeSync(logFd);
  }
  const checkPort = port ? +port : DEFAULT_PORT;
  for (let i = 0; i < 60; i++) {
    const s = await liveDaemon(checkPort);
    if (s && (!previousPid || s.pid !== previousPid)) return s;
    await Bun.sleep(100);
  }
  let detail = "";
  try {
    const log = readFileSync(logPath, "utf8").trim().split("\n").slice(-15).join("\n");
    if (log) detail = `\n${log}`;
  } catch { /* ignore */ }
  throw new Error(`cdesign daemon failed to start (see ${logPath})${detail}`);
}

async function ensureDaemon(port?: string) {
  const checkPort = port ? +port : DEFAULT_PORT;
  const s = await liveDaemon(checkPort);
  if (s) {
    // Desktop owns its runtime and its update lifecycle. MCP may run from a different checkout.
    if (readDesktopInfo()?.daemonPort === s.port || s.busy || !stale(s)) return s;
    await stopDaemon(s, { preserveTunnel: true });
    return spawnDaemon(port ?? String(s.port), s.pid);
  }
  return spawnDaemon(port);
}

async function restartDaemon(port?: string) {
  const checkPort = port ? +port : DEFAULT_PORT;
  const s = await liveDaemon(checkPort);
  if (s) await stopDaemon(s, { preserveTunnel: true });
  return spawnDaemon(port ?? (s ? String(s.port) : undefined), s?.pid);
}

type Reg = { id: string; root: string; url: string; tabs: number };
/** Register a project with the daemon (starting it if needed). */
async function register(root: string, port?: string): Promise<Reg & { port: number }> {
  const s = await ensureDaemon(port);
  const r = await fetch(`http://127.0.0.1:${s.port}/__cd/projects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ root }) });
  if (!r.ok) throw new Error(`could not register ${root}: ${await r.text()}`);
  return { ...((await r.json()) as Reg), port: s.port };
}

/** Expose the project through a cloudflared quick tunnel; prints the link (no auth: anyone with it can open it). */
async function tunnel(reg: { id: string; port: number }, stop = false) {
  const r = await fetch(`http://127.0.0.1:${reg.port}/__cd/projects/${reg.id}/tunnel${stop ? "/stop" : ""}`, { method: "POST" });
  const b = (await r.json()) as { url?: string; error?: string };
  if (!r.ok) throw new Error(b.error ?? "tunnel failed");
  console.log(stop ? "tunnel stopped" : `tunnel (anyone with this link can view and comment; it stops with the viewer or \`cdesign tunnel stop\`):\n${b.url}\n`);
  if (!stop && b.url) qrcode.generate(b.url, { small: true }, (qr) => console.log(qr + "\n"));
}

/** The project an agent is working in: nearest parent with a design/ folder, else cwd. */
function findRoot(from = process.cwd()) {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, "design", "design-system.md"))) return d;
    if (dirname(d) === d) return resolve(from);
  }
}

/** What the user has open in the viewer right now (last active tab), or null when the daemon or the project is not running. */
async function pageText(root: string, compact = false) {
  const s = await liveDaemon();
  if (!s) return null;
  const id = projectId(root);
  try {
    const known = ((await (await fetch(`http://127.0.0.1:${s.port}/__cd/projects`)).json()) as { projects: { id: string }[] }).projects;
    if (!known.some((p) => p.id === id)) return null;
    const base = `http://${id}.localhost:${s.port}`;
    const r = (await (await fetch(`http://127.0.0.1:${s.port}/__cd/page?project=${id}`)).json()) as {
      file: string | null;
      selection: { file: string; cdId: string; uses: string[]; selector: string; tag: string; text: string; snippet: string; size?: string } | null;
      selections?: ({ kind: "component"; file: string; name: string } | { kind: "element"; file: string; cdId: string; tag: string })[];
    };
    /** The Components space has no open page; its picks are components and elements across the sheet. */
    const picks = r.selections ?? [];
    if (!r.file && picks.length)
      return `Selected in the cdesign Components space (${base}/#components; "this"/"these" refers to them):\n${picks.map((x) => x.kind === "component" ? `- component ${x.name} (${x.file})` : `- <${x.tag}> data-cd-id="${x.cdId}" in ${x.file}`).join("\n")}`;
    if (!r.file) return `cdesign viewer is running (${base}/) but no page is open in it yet.`;
    let t = `Open in cdesign: ${r.file} (${base}/#${r.file})`;
    const flowNote = pageFlowNote(root, r.file);
    if (flowNote) t += `\n${flowNote}`;
    const e = r.selection;
    if (e) {
      if (compact) return `${t}\nSelected: <${e.tag}> data-cd-id="${e.cdId}" in ${e.file}\nUse cdesign page for its selector, source and instance chain.`;
      t += `
Selected element (picked by the user with the pointer tool; "this"/"here" refers to it): <${e.tag}> data-cd-id="${e.cdId}" in ${e.file}${e.uses.length ? `
  used in (component instance, innermost first): ${e.uses.join(" <- ")}` : ""}
  selector: ${e.selector}${e.size ? `
  rendered size: ${e.size}` : ""}${e.text ? `
  text: ${e.text}` : ""}
  source:
${e.snippet}`;
    }
    return t;
  } catch { return null; }
}

const fmt = (c: Comment) =>
  `--- comment ${c.id} ---\nfile: ${c.file}${c.uses?.length ? `\nused in (component instance, innermost first): ${c.uses.join(" <- ")}\n(edit the component file to change every instance; edit the instance line to change just this one)` : ""}\nelement: data-cd-id="${c.cdId}" (line:col of its start tag in ${c.file})\nselector: ${c.selector}\nsource:\n${c.snippet}\n\nrequest: ${c.text}\n`;

const batchText = (batch: Comment[], again = false) =>
  `${batch.length} comment(s) from the user. Apply all of them, then run: cdesign resolve ${batch.map((c) => c.id).join(" ")}${again ? "\nThen start `cdesign wait` again in the background so the next batch reaches you." : ""}\n\n${batch.map(fmt).join("\n")}`;

const fail = (m: string): never => { console.error(m); process.exit(1); };

// ---------- commands ----------
switch (cmd) {
  case "export":
  case "publish": {
    if (cmd === "publish" && rest[0] === "setup") {
      const directory = flag("--project-dir"), origin = flag("--origin");
      if (!directory || !origin) throw new Error("Usage: cdesign publish setup --project-dir <linked-folder> --origin https://cdesign-ds.vercel.app");
      console.log(configurePublisher(directory, origin)); break;
    }
    const name = flag("--name"), start = flag("--start"), selected = flag("--pages"), out = flag("--out"), port = flag("--port");
    const preview = rest.includes("--preview");
    const root = resolve(rest.find(a => !a.startsWith("--")) ?? findRoot());
    const defaults = websiteDefaults(root);
    const options = { name:name ?? defaults.name, start:start ?? defaults.start, pages:selected ? selected.split(",") : defaults.selected };
    if (!options.start) throw new Error("No pages found in design/pages");
    if (cmd === "publish") console.log((await publishWebsite(root, options)).url);
    else {
      const result = await exportWebsite(root, options, out); saveWebsite(root, options);
      console.log(`Exported ${result.manifest.pages!.length} pages to ${result.directory}`);
      if (preview) {const server=previewWebsite(result.directory, port ? +port : 0); console.log(`Preview: http://127.0.0.1:${server.port}/${options.name}/`);}
    }
    break;
  }
  case "daemon":
  case "serve": {
    const port = flag("--port");
    const previous = Number(process.env.CDESIGN_RESTART_PID);
    if (cmd === "daemon" && Number.isSafeInteger(previous) && previous > 0) {
      delete process.env.CDESIGN_RESTART_PID;
      for (let i = 0; i < 100 && readDaemon()?.pid === previous; i++) await Bun.sleep(100);
      if (readDaemon()?.pid === previous) throw new Error("The previous cdesign daemon is still running.");
    }
    const { server, addProject } = await serveDaemon(port ? +port : DEFAULT_PORT);
    if (cmd === "serve" && rest[0]) addProject(resolve(rest[0]));
    console.log(`cdesign viewer: http://localhost:${server.port}`);
    break;
  }
  case "restart-app":
  case "restart": {
    const port = flag("--port");
    const noTunnel = rest.includes("--no-tunnel");
    const shouldOpen = cmd === "restart-app" || rest.includes("--open");
    try {
      const s = await restartDaemon(port);
      const url = `http://localhost:${s.port}/`;
      console.log(`cdesign restarted: ${url}`);
      if (shouldOpen) openBrowser(url);
      if (!noTunnel) {
        const r = await fetch(`http://127.0.0.1:${s.port}/__cd/tunnel`, { method: "POST" });
        const result = (await r.json()) as { url?: string; error?: string };
        console.log(r.ok ? `Tunnel: ${result.url}` : `Tunnel not started: ${result.error}`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      notifyError("cdesign failed to restart", msg);
      console.error(msg);
      process.exit(1);
    }
    break;
  }
  case "app": {
    try {
      const s = await ensureDaemon();
      const url = `http://localhost:${s.port}/`;
      openBrowser(url);
      const r = await fetch(`http://127.0.0.1:${s.port}/__cd/tunnel`, { method: "POST" });
      const result = (await r.json()) as { url?: string; error?: string };
      console.log(r.ok ? `Tunnel: ${result.url}` : `Tunnel not started: ${result.error}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      notifyError("cdesign failed to start", msg);
      console.error(msg);
      process.exit(1);
    }
    break;
  }
  case "status": {
    const s = await liveDaemon();
    if (!s) { console.log("cdesign daemon is not running"); break; }
    const projRes = await fetch(`http://127.0.0.1:${s.port}/__cd/projects`).then((r) => r.json()).catch(() => ({ projects: [] })) as { projects: { name: string; root: string; url: string }[] };
    console.log(`status: running (pid ${s.pid}, port ${s.port})`);
    console.log(`local:  http://localhost:${s.port}/`);
    console.log(`tunnel: ${s.tunnel ?? "offline"}`);
    if (projRes.projects.length) {
      console.log("projects:");
      for (const p of projRes.projects) console.log(`  - ${p.name} (${p.url}) -> ${p.root}`);
    } else console.log("projects: none");
    break;
  }
  case "logs": {
    const logPath = daemonLogPath();
    console.log(existsSync(logPath) ? readFileSync(logPath, "utf8").trimEnd() || "(daemon log is empty)" : `No daemon log at ${logPath}`);
    break;
  }
  case "open": {
    const options = setupOptions();
    const port = flag("--port");
    const quiet = rest.includes("--no-browser");
    const dirArg = rest.find((a) => !a.startsWith("--"));
    const root = dirArg ? resolve(dirArg) : findRoot();
    const scaffolded = !existsSync(join(root, "design", "design-system.md"));
    const config = await setup(root, options);
    const reg = await register(root, port); // scaffolds design/ when missing
    console.log(`mode: ${config.mode}; Tailwind CSS: ${config.tailwind ? "enabled" : "disabled"}`);
    if (scaffolded) console.log("(design/ did not exist: scaffolded it. Create the design system next.)");
    try { rmSync(join(dataDir(root), "server.json")); } catch { /* legacy per-project server file */ }
    const desktop = readDesktopInfo();
    let route = planOpen({ quiet, tabs: reg.tabs, forceBrowser: rest.includes("--browser") || process.env.CDESIGN_BROWSER === "1", desktop, daemonPort: reg.port });
    if (route === "desktop" && !(await focusDesktop(desktop!, reg.url))) route = reg.tabs ? "none" : "browser"; // the app went away or refused
    if (route === "browser") openBrowser(reg.url);
    console.log(`cdesign viewer running: ${reg.url}\nproject: ${root}\n`);
    if (rest.includes("--tunnel")) await tunnel(reg).catch((e) => console.log(`tunnel not started: ${e.message}\n`));
    console.log(startup());
    const current = await pageText(root, true);
    if (current) console.log(`\n${current}`);
    if (rest.includes("--full")) { printSkills("cdesign"); printContext(root); }
    break;
  }
  case "tunnel": {
    if (["set", "unset", "show"].includes(rest[0])) {
      const sub = rest.shift();
      const cfg = readTunnelConfig();
      if (sub === "show") {
        if (!cfg) console.log("no fixed domain: `cdesign tunnel` uses a random cloudflared quick-tunnel URL. Set one with `cdesign tunnel set`.");
        else if (cfg.provider === "tailscale") {
          const hp = cfg.httpsPort ?? cfg.port;
          const loc = cfg.domain ? `https://${cfg.domain}${hp === 443 ? "" : `:${hp}`}` : `https://<node>.<tailnet>.ts.net${hp === 443 ? "" : `:${hp}`}`;
          console.log(`fixed tunnel domain: ${loc} (tailscale, https port ${hp}, local port ${cfg.port}, tailnet only)`);
        } else console.log(`fixed tunnel domain: https://${cfg.domain} (${cfg.provider}, local port ${cfg.port})`);
        break;
      }
      if (sub === "unset") { writeTunnelConfig(null); console.log("fixed domain removed; `cdesign tunnel` uses a random quick-tunnel URL again"); break; }
      const provider = flag("--provider") ?? "ngrok", domain = (flag("--domain") ?? flag("--hostname") ?? "").replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
      const token = flag("--token"), port = +(flag("--port") ?? 4748);
      const httpsPortRaw = flag("--https-port"), httpsPort = httpsPortRaw ? +httpsPortRaw : port;
      const fail = (m: string): never => { console.error(m); process.exit(1); };
      if (provider !== "ngrok" && provider !== "cloudflare" && provider !== "tailscale") fail("--provider must be ngrok, cloudflare, or tailscale");
      if (!(port > 1023 && port < 65536)) fail("--port must be between 1024 and 65535");
      if (provider === "tailscale") {
        if (!(Number.isInteger(httpsPort) && httpsPort >= 1 && httpsPort < 65536)) fail("--https-port must be between 1 and 65535");
        if (domain && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) fail("invalid --domain, e.g. --domain my-box.tail1234.ts.net");
        let resolvedDomain = domain || undefined;
        if (!resolvedDomain) {
          try {
            const r = Bun.spawnSync(["tailscale", "status", "--json"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
            if (r.exitCode === 0) {
              const dns = (JSON.parse(r.stdout.toString()) as { Self?: { DNSName?: string } }).Self?.DNSName;
              if (dns) resolvedDomain = dns.replace(/\.$/, "").toLowerCase();
            }
          } catch { /* tailscale may not be installed or running yet */ }
        }
        writeTunnelConfig({ provider: "tailscale", ...(resolvedDomain ? { domain: resolvedDomain } : {}), port, httpsPort });
        const url = `https://${resolvedDomain ?? "<node>.<tailnet>.ts.net"}${httpsPort === 443 ? "" : `:${httpsPort}`}`;
        console.log(`fixed tunnel saved: ${url} (tailscale, tailnet only)
Run \`cdesign tunnel\` (or \`cdesign restart\`) to serve the viewer at it on your tailnet.
Only devices signed into your Tailscale network can reach it.
Needs Tailscale running with Serve enabled${process.platform === "linux" ? " (on Linux, run `sudo tailscale set --operator=$USER` once so cdesign can run `tailscale serve` without sudo)" : ""}.`);
        break;
      }
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) fail("give the domain with --domain, e.g. --domain my-name.ngrok-free.dev");
      if (provider === "cloudflare" && !token) fail("--provider cloudflare needs --token <tunnel token> (Zero Trust > Networks > Tunnels)");
      writeTunnelConfig(provider === "ngrok" ? { provider, domain, port } : { provider: "cloudflare", domain, token: token!, port });
      console.log(`fixed tunnel domain saved: https://${domain} (${provider})
Run \`cdesign tunnel\` to share the viewer (all your open projects, switchable from the header) at it.\nNo auth: anyone who knows https://${domain} can view your open projects and send comments to your agent while the tunnel runs.${provider === "cloudflare" ? `
In the Cloudflare dashboard the tunnel's public hostname must be ${domain} -> http://localhost:${port}.` : `
Needs ngrok installed and authenticated (\`ngrok config add-authtoken <token>\`); the free plan includes one static domain.`}`);
      break;
    }
    const stop = rest[0] === "stop";
    const root = stop ? findRoot(rest[1]) : findRoot(rest[0]);
    await tunnel(await register(root), stop).catch((e) => (console.error(e.message), process.exit(1)));
    break;
  }
  case "uninstall": {
    try {
      process.exitCode = await uninstallScript(rest, async (roots) => {
        const recorded = readDaemon();
        if (!recorded) return;
        const running = await probeDaemon(recorded.port);
        if (readDesktopInfo()?.daemonPort === recorded.port) {
          console.log("Kept the desktop daemon.");
          return;
        }
        const sameRuntime = (path: string) => roots.some((root) => process.platform === "win32"
          ? root.toLowerCase() === path.toLowerCase() : root === path);
        let owned = running?.pid === recorded.pid && !!running.runtimeRoot && sameRuntime(running.runtimeRoot);
        if (!owned && process.platform === "linux" && running?.pid === recorded.pid) {
          try {
            const [, file, command] = readFileSync(`/proc/${recorded.pid}/cmdline`, "utf8").split("\0");
            owned = (command === "daemon" || command === "serve") && file.endsWith("/src/cli.ts") && sameRuntime(dirname(dirname(file)));
          } catch { /* no verifiable process command */ }
        }
        if (!owned) {
          if (running?.pid === recorded.pid && running.runtimeRoot) {
            console.log("Kept the daemon from another installation.");
            return;
          }
          throw new Error("Kept the running daemon because its script installation could not be verified.");
        }
        await stopDaemon(recorded);
        if (alive(recorded.pid) || (await probeDaemon(recorded.port))?.pid === recorded.pid)
          throw new Error("Could not confirm that the script daemon stopped.");
        console.log("Stopped the script daemon.");
      });
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
    break;
  }
  case "close": {
    const s = await liveDaemon();
    if (rest.includes("--all")) {
      if (!s) { console.log("cdesign viewer is not running"); break; }
      await stopDaemon(s, { preserveTunnel: false });
      console.log("cdesign viewer stopped");
      break;
    }
    const root = resolve(rest[0] ?? ".");
    try { // a viewer from before the single-process daemon
      const old = JSON.parse(readFileSync(join(dataDir(root), "server.json"), "utf8"));
      if (alive(old.pid)) process.kill(old.pid);
      rmSync(join(dataDir(root), "server.json"));
    } catch { /* none */ }
    if (!s) { console.log("cdesign viewer is not running"); break; }
    const r = (await (await fetch(`http://127.0.0.1:${s.port}/__cd/projects/${projectId(root)}/remove`, { method: "POST" })).json()) as { remaining: number };
    console.log(`project closed${r.remaining ? ` (${r.remaining} other project(s) still open)` : " (no projects open; run `cdesign close --all` to stop the daemon)"}`);
    break;
  }
  case "page": {
    const root = findRoot();
    console.log((await pageText(root)) ?? "cdesign is not open for this project. Call `open` to start the viewer.");
    break;
  }
  case "review": {
    const root = findRoot();
    const batch = readComments(root).filter((c) => c.status === "queued" || c.status === "sent");
    if (!batch.length) {
      console.log("No comments sent. The user sends a batch with the Send button in the viewer; ask them to do that, then run `cdesign review` again.");
      break;
    }
    const ids = new Set(batch.map((c) => c.id));
    update(root, (l) => l.forEach((c) => ids.has(c.id) && (c.status = "sent")));
    console.log(batchText(batch));
    const now = await pageText(root);
    if (now) console.log(`
${now}`);
    break;
  }
  case "wait": {
    // Run in the background (Claude Code: Bash with run_in_background). It exits when the user sends a batch,
    // which wakes the agent. A heartbeat tells the viewer an agent is listening.
    const timeout = +(flag("--timeout") ?? 0) * 1000;
    const root = resolve(rest[0] ?? ".");
    const start = Date.now();
    const stop = () => (beat(root, false), process.exit(0));
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    let last = 0;
    for (;;) {
      const queued = readComments(root).filter((c) => c.status === "queued");
      if (queued.length) {
        const ids = new Set(queued.map((c) => c.id));
        update(root, (l) => l.forEach((c) => ids.has(c.id) && (c.status = "sent")));
        beat(root, false);
        console.log(batchText(queued, true));
        break;
      }
      if (timeout && Date.now() - start > timeout) { beat(root, false); console.log("no new comments (timeout)"); break; }
      if (Date.now() - last > 2000) (beat(root, true), (last = Date.now()));
      await Bun.sleep(500);
    }
    break;
  }
  case "shot": {
    // cdesign shot [page.html] [--selector css | --selected] [--responsive | --width 1280] [--theme light|dark] [--format webp|jpeg|png] [--full] [--y n] [--out file] [--json]
    const bool = (n: string) => { const i = rest.indexOf(n); if (i >= 0) rest.splice(i, 1); return i >= 0; };
    const inspect = bool("--inspect"), compare = bool("--compare"), height = +(flag("--height") ?? 900);
    const selected = bool("--selected"), full = bool("--full"), asJson = bool("--json"), responsive = bool("--responsive");
    const selector = flag("--selector"), width = +(flag("--width") ?? 1280), theme = flag("--theme") as "light" | "dark" | undefined;
    const format = (flag("--format") ?? "webp") as "webp" | "jpeg" | "png", y = +(flag("--y") ?? 0), out = flag("--out");
    const fail = (m: string): never => { console.error(m); process.exit(1); };
    if (!["webp", "jpeg", "png"].includes(format)) fail("--format must be webp, jpeg or png");
    if (theme && theme !== "light" && theme !== "dark") fail("--theme must be light or dark");
    if (!(width >= 200 && width <= 4000)) fail("--width must be between 200 and 4000");
    const root = findRoot();
    const reg = await register(root);
    let file = rest.find((a) => !a.startsWith("--"));
    let sel = selector;
    if (!file || selected) {
      const cur = (await (await fetch(`http://127.0.0.1:${reg.port}/__cd/page?project=${reg.id}`)).json()) as {
        file: string | null; selection: { file: string; cdId: string } | null;
      };
      if (selected) {
        if (!cur.selection) fail("No element is selected in the viewer. Ask the user to pick one with the pointer tool, or pass --selector.");
        if (file && file !== cur.file) fail(`The selected element is on ${cur.file}, not ${file}.`);
        sel = `[data-cd-id="${cur.selection!.cdId}"][data-cd-file="${cur.selection!.file}"]`;
      }
      /** A pick on the Components sheet has no open page: shoot the preview of the file it belongs to. */
      file ??= cur.file ?? (selected ? cur.selection?.file : undefined);
    }
    if (!file) fail("No page given and none open in the viewer. Pass a page, e.g. `cdesign shot design/prototype/home.html`.");
    // `page.tsx#venda/cliente` shoots the page with that URL state (a dialog or sheet open), like a flow step does.
    const [base, state] = [file!.split("#")[0], file!.split("#").slice(1).join("#")];
    const url = `http://${reg.id}.localhost:${reg.port}/p/${encodeURI(base)}?raw=1${state ? "#" + state : ""}`;
    let shot, inspection;
    try {
      if (inspect || compare) {
        if (sel || responsive || full || y || format !== "webp") fail("Inspection requires a fixed viewport and WebP output.");
        if (compare && rest.length < 2) fail("Pass two to eight pages to compare.");
        const response = await fetch(`http://127.0.0.1:${reg.port}/__cd/design-review/inspect?project=${reg.id}`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ pages: compare ? rest : [file], w: width, h: height, theme }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Inspection failed.");
        const image = imageFile(root, result.image);
        if (!image) throw new Error("Inspection image is missing.");
        inspection = { width, height, theme: theme ?? "light", frames: result.frames };
        const note = result.frames.map((f: any, i: number) => `${i+1}. ${f.page} — ${f.issues.join(", ") || "no detected layout issues"}`).join("\n");
        shot = { data: readFileSync(image.path), mime: image.mime, width: result.width, height: result.height, note };
      } else shot = await screenshot({ url, selector: sel, width, theme, format, maxEdge: 1568, maxHeight: full ? 0 : 1600, y, responsive });
    } catch (e) { fail((e as Error).message); }
    const dir = join(ensureDataDir(root), "shots");
    mkdirSync(dir, { recursive: true });
    const path = out ? resolve(out) : join(dir, `${Date.now()}.${format === "jpeg" ? "jpg" : format}`);
    writeFileSync(path, shot!.data);
    if (!out) for (const old of readdirSync(dir).sort().slice(0, -20)) rmSync(join(dir, old), { force: true }); // keep the last 20
    const info = { path, inspection, mime: shot!.mime, width: shot!.width, height: shot!.height, bytes: shot!.data.length, note: shot!.note, page: file, selector: sel ?? null, responsive };
    console.log(asJson ? JSON.stringify(info) : `${path}\n${info.width}x${info.height} ${info.mime}, ${(info.bytes / 1024).toFixed(1)} KB${info.note ? `\n${info.note}` : ""}`);
    break;
  }
  case "flows": {
    const root = findRoot();
    const title = flag("--title"), stackTarget = flag("--stack"), rationale = flag("--rationale");
    const [sub = "list", id, page, extra] = rest;
    const known = () => { if (!existsSync(join(root, FLOWS_DIR, `${id}.json`))) fail(`No flow ${FLOWS_DIR}/${id}.json`); };
    try {
      if (sub === "list") {
        const flows = listFlows(root);
        if (!flows.length) console.log(`No flows yet. Create one: cdesign flows new <id> --title "Nova venda" (writes ${FLOWS_DIR}/<id>.json).`);
        for (const f of flows) console.log(`${f.id}  ${f.title}  (${f.frames.length} frames)${f.errors.length ? `  ${f.errors.length} problem(s): run cdesign flows check` : ""}`);
      } else if (sub === "show" && id) {
        known();
        console.log(flowText(readFlow(root, id)));
      } else if (sub === "check") {
        const errors = listFlows(root).flatMap((f) => f.errors.map((e) => `ERROR  ${f.file}: ${e}`));
        console.log(errors.length ? errors.join("\n") : "flows ok");
        process.exitCode = errors.length ? 1 : 0;
      } else if (sub === "new" && id) console.log(`wrote ${newFlow(root, id, title)}`);
      else if (sub === "add" && id && page) {
        known();
        if (stackTarget) {
          const f = stackFrame(root, id, stackTarget, page, title, rationale);
          console.log(`stacked ${page} onto frame ${f.id} in ${id} (${f.stack?.length ?? 1} designs in stack)`);
        } else {
          const f = addFrame(root, id, page, title);
          console.log(`added frame ${f.id} (${f.page}) at ${f.x},${f.y} size ${f.w}×${f.h}`);
        }
      } else if (sub === "stack" && id && page && extra) {
        known();
        const f = stackFrame(root, id, page, extra, title, rationale);
        console.log(`stacked ${extra} onto frame ${f.id} in ${id} (${f.stack?.length ?? 1} designs in stack)`);
      } else if (sub === "rm" && id && page) {
        known();
        console.log(removeFrame(root, id, page) ? `removed ${page} from ${id}` : `${page} is not a frame of ${id}`);
      } else console.log(`cdesign flows [list] | show <id> | check | new <id> [--title text]
cdesign flows add <id> <page[#state]> [--title text] [--stack <frame-id>] [--rationale text]
                                                      place a page on the flow's canvas (or stack it onto a frame)
cdesign flows stack <id> <frame-id> <page[#state]> [--title text] [--rationale text]
                                                      add a page as a variation in an existing frame's stack
cdesign flows rm <id> <frame-id|page>                  take a frame off the canvas (the page file stays)
flows are the viewer's canvas tabs, stored in ${FLOWS_DIR}/<id>.json; see \`cdesign skills get cdesign\` > Flows`);
    } catch (e) { fail((e as Error).message); }
    break;
  }
  case "comments": {
    const root = findRoot();
    const l = readComments(root).filter((c) => rest.includes("--all") || c.status !== "done");
    console.log(l.length ? l.map((c) => `[${c.status}]\n${fmt(c)}`).join("\n") : "no pending comments");
    break;
  }
  case "resolve": {
    const root = findRoot();
    const ids = new Set(rest);
    update(root, (l) => l.forEach((c) => ids.has(c.id) && (c.status = "done")));
    console.log(`resolved: ${rest.join(", ")}`);
    break;
  }
  case "init": {
    const options = setupOptions();
    const root = resolve(rest[0] ?? ".");
    const config = await setup(root, options);
    console.log(`mode: ${config.mode}; Tailwind CSS: ${config.tailwind ? "enabled" : "disabled"}`);
    const put = (rel: string, body: string) => {
      const f = join(root, rel);
      if (existsSync(f)) return console.log(`exists  ${rel}`);
      mkdirSync(join(f, ".."), { recursive: true });
      if (rel === "design/design-system.md" && config.mode === "react") {
        body = body.replace(/## Components[\s\S]*?## Prototypes/, `## Components\nTSX only: React components in \`design/components/<ui|shared|layout>/\` and \`design/features/<feature>/\`. Add a named \`Preview\` export in each component file; opening it renders the examples, not the reusable component without props. Separate default-export entries at \`previews/<Name>.preview.tsx\` remain supported for larger showcases. Inline previews take precedence. Use imports, typed Props and children/named props. Document contracts in leading JSDoc. Shared styles: \`design/styles.css\`; tokens: \`design/tokens.css\`. Tailwind CSS is ${config.tailwind ? "enabled" : "disabled"}.\n\n## Prototypes`);
      }
      if (rel === "design/design-system.md" && config.tailwind) body = body.replace(/Shared styles:.*?Tailwind CSS is enabled\./, "Style components with Tailwind utilities in TSX. Shared tokens and themes live in \x60design/tailwind.css\x60. Use complete utility strings and variant maps; do not create a CSS file for each component.").replace(/Source of truth:.*?Do not list tokens here; document rules for using them\./, "Source of truth: \x60design/tailwind.css\x60. Edit its @theme tokens and theme rules directly; query with \x60cdesign tokens search|show\x60. Document token usage rules here.");
      writeFileSync(f, body);
      console.log(`created ${rel}`);
    };
    put("design/design-system.md", `# Design system

Entry point for the project's design guidance. Keep this overview short: identity, essential constraints, and source authority. Read relevant topics with \`cdesign context find|get\`.

Describe the audience, visual identity, language and universal constraints here. Link existing product documentation instead of duplicating it.

## Tokens
Source of truth: \`design/tokens.json\` (query it with \`cdesign tokens search|show\`, change it with \`cdesign tokens set|rm\`). Do not list tokens here; document rules for using them.

## Guidance
Add focused documents under \`design/foundations/\` or \`design/patterns/\` when needed, and link them here. Keep related rules together. Label preferred examples, alternatives, work in progress and imported references explicitly; record authority and freshness when sources disagree.

## Folder organization
${folderGuidance}

## Components
Files in \`design/components/<ui|shared|layout>/\` and \`design/features/<feature>/\`, each with a \`previews/<name>.preview.html\` in a \`previews/\` folder beside it. Used as \`<c-name prop="x">children</c-name>\`.
Document short contracts in leading HTML comments: purpose, props/defaults, slots, states and dependencies. \`cdesign context get component/<name>\` returns the contract without CSS or page source. Put longer family guidance beside related components only when needed; link shared rules rather than repeating them.

## Prototypes
Work in progress lives in \`design/prototype/\`. When one is done, ask the user whether to move it to \`components/\`, \`features/\` or \`pages/\`.

## Maintenance
Update the canonical topic when a shared rule or contract changes; update affected component previews in the same edit. Local copy or page composition changes do not require updating this overview. Query token values rather than copying them into prose. Run \`cdesign check\`.
`);
    if (config.tailwind) console.log(tk.initTailwind(root));
    else if (existsSync(join(root, "design/tokens.json"))) console.log("exists  design/tokens.json");
    else console.log(tk.init(root));
    put("design/_head.html", `<!-- injected into every prototype's <head>: tokens, fonts, Tailwind, resets -->
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${config.tailwind ? "" : '<link rel="stylesheet" href="/design/tokens.css">'}
`);
    if (config.mode === "react" && !config.tailwind) put("design/styles.css", "/* Shared React styles. Tokens are loaded by cdesign. */\nbody { margin: 0; font-family: system-ui, sans-serif; }\n");
    mkdirSync(join(root, "design/pages"), { recursive: true });
    for (const d of ["components/ui", "components/shared", "components/layout", "features", "prototype"]) mkdirSync(join(root, "design", d), { recursive: true });
    break;
  }
  case "check": {
    const fix = rest.includes("--fix");
    const root = resolve(rest.filter((a) => a !== "--fix")[0] ?? ".");
    const dir = join(root, "design");
    if (fix && existsSync(dir))
      for (const f of walk(dir, root).filter((f) => /\.preview\.(html|tsx)$/.test(f) && !/(^|\/)previews\//.test(f))) {
        const to = previewOf(f.replace(/\.preview\.(html|tsx)$/, ".$1"));
        if (existsSync(join(root, to))) continue;
        mkdirSync(dirname(join(root, to)), { recursive: true });
        if (f.endsWith(".tsx")) writeFileSync(join(root, f), relocateImports(readFileSync(join(root, f), "utf8"), join(root, f), join(root, to)));
        renameSync(join(root, f), join(root, to));
        console.log(`moved   ${f} -> ${to}`);
      }
    const reactMode = readConfig(root).mode === "react";
    const files = existsSync(dir) ? walk(dir, root).filter((f) => (reactMode ? /\.(tsx|css)$/ : /\.(html|css)$/).test(f)) : [];
    const read = (f: string) => readFileSync(join(root, f), "utf8");
    const mdPath = join(dir, "design-system.md");
    const md = existsSync(mdPath) ? readFileSync(mdPath, "utf8") : "";
    const docs = guidanceFiles(root).map(f => ({ file: f, text: read(f) }));
    const documented = docs.map(d => d.text).join("\n");
    const problems: string[] = await adapter(root).diagnostics(root), warnings: string[] = [];
    if (!md) problems.push("design/design-system.md is missing");
    const defined = new Set<string>(), used = new Map<string, string>();
    for (const f of files) {
      const t = read(f);
      for (const m of t.matchAll(/(--[\w-]+)\s*:/g)) defined.add(m[1]);
      for (const m of t.matchAll(/var\(\s*(--[\w-]+)/g)) used.set(m[1], f);
    }
    for (const [v, f] of used) if (!defined.has(v)) problems.push(`${v} used in ${f} but never defined`);
    const hasTokens = tk.hasTailwindTokens(root) || tk.loadTokens(root) !== null;
    if (hasTokens) {
      warnings.push(...tk.tokenWarnings(root));
      for (const f of files.filter((f) => /\.(html|tsx)$/.test(f))) warnings.push(...tk.hardcoded(f, read(f)));
    }
    for (const v of defined) if (!hasTokens && md && !documented.includes(v)) warnings.push(`${v} is defined but not documented in design guidance`);
    const dups: string[] = [];
    const idx = componentIndex(root, dups);
    for (const n of new Set(dups)) warnings.push(`component name "${n}" is used by more than one file`);
    for (const f of files) {
      if (!/\.preview\.(html|tsx)$/.test(f)) continue;
      if (!/(^|\/)previews\//.test(f)) warnings.push(`${f} must live in a previews/ folder (run \`cdesign check --fix\`)`);
      else if (!existsSync(join(root, sourceOfPreview(f)))) warnings.push(`${f} has no ${sourceOfPreview(f)}`);
    }
    for (const f of files.filter((f) => !reactMode && f.endsWith(".html")))
      for (const m of read(f).matchAll(/<c-([\w-]+)/g)) if (!idx.has(m[1])) problems.push(`<c-${m[1]}> used in ${f} has no component file`);
    for (const [n, rel] of idx) {
      if (reactMode ? !componentPreview(root, rel) : !existsSync(join(root, previewOf(rel))))
        warnings.push(`component "${n}" has no ${reactMode ? `named Preview export or ${previewOf(rel)}` : previewOf(rel)}`);
    }
    for (const [n, file] of idx) {
      const hasContract = file.endsWith(".tsx") ? !!tsxInfo(read(file), file).header : /^\s*<!--[\s\S]*?\b(?:props|slots|purpose|contract)\s*:/i.test(read(file));
      if (md && !documented.includes(n) && !hasContract) warnings.push(`component "${n}" needs a header contract or design guidance`);
    }
    for (const doc of docs) {
      const prose = doc.text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, "").replace(/`[^`\n]*`/g, "");
      for (const match of prose.matchAll(/\[[^\]]*\]\((<[^>]*>|[^\s)]+)(?:\s+[^)]*)?\)/g)) {
        const target = match[1].replace(/^<|>$/g, "").split("#")[0];
        if (!target || /^(?:[a-z][\w+.-]*:|\/)/i.test(target)) continue;
        let decoded: string;
        try { decoded = decodeURIComponent(target); } catch { warnings.push(`${doc.file}: invalid link ${target}`); continue; }
        if (!existsSync(resolve(dirname(join(root, doc.file)), decoded))) warnings.push(`${doc.file}: broken guidance link ${target}`);
      }
    }
    for (const p of problems) console.log("ERROR  " + p);
    for (const w of warnings) console.log("WARN   " + w);
    if (!problems.length && !warnings.length) console.log("design system in sync");
    process.exitCode = problems.length || warnings.length ? 1 : 0;
    break;
  }
  case "tokens": {
    const root = findRoot();
    const [sub, ...args] = rest;
    const opts: Record<string, string> = {};
    const pos: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-o") opts.o = args[++i];
      else if (args[i].startsWith("--")) opts[args[i].slice(2)] = /^--/.test(args[i + 1] ?? "--") ? "true" : args[++i];
      else pos.push(args[i]);
    }
    if (sub === "search") console.log(tk.search(root, pos, opts.all ? 1e9 : 25));
    else if (sub === "show") console.log(tk.show(root, pos[0], pos[1]));
    else if (sub === "set") console.log(tk.set(root, pos[0] ?? "", opts));
    else if (sub === "rm") console.log(tk.remove(root, pos[0] ?? ""));
    else if (sub === "build" && tk.hasTailwindTokens(root)) console.log("design/tailwind.css is compiled automatically; edit it directly.");
    else if (sub === "build") { const d = tk.loadTokens(root); if (d) { writeFileSync(tk.cssPath(root), tk.buildCss(d)); console.log("wrote design/tokens.css"); } else console.log("no design/tokens.json"); }
    else if (sub === "export") console.log(tk.exportTokens(root, pos[0] ?? "", opts.o ? resolve(opts.o) : undefined));
    else console.log(`cdesign tokens search <words> [--all] | show [section] [prefix] | set <section>/<name> --value v [--light v --dark v] --usage text | rm <section>/<name> | build | export <css|tailwind> [-o path]
sections: color, type, ${tk.FLAT.join(", ")}
type styles: set type/<name> --group G --size 14px --line 20px --weight 500 [--family sans --ls 0 --sample text] --usage text`);
    break;
  }
  case "mcp": {
    const { startMcp } = await import("./mcp");
    await startMcp();
    break;
  }
  case "install-mcp":
  case "uninstall-mcp": {
    const { installMcp } = await import("./install");
    process.exitCode = installMcp(cmd === "uninstall-mcp", rest);
    break;
  }
  case "update": {
    const updater = new Updater();
    if (updater.supported) {
      const candidate = await updater.check();
      if (candidate) {
        await updater.apply(candidate);
        if (await liveDaemon()) {
          const s = await restartDaemon();
          console.log(`cdesign updated and restarted: http://localhost:${s.port}/`);
        } else {
          console.log("cdesign updated.");
        }
      } else console.log("No cdesign update is available.");
      break;
    }
    const base = `https://raw.githubusercontent.com/${process.env.CDESIGN_REPO ?? "dsmarcelo/cdesign"}/${process.env.CDESIGN_REF ?? "main"}`;
    const cmdline = process.platform === "win32"
      ? ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm ${base}/install.ps1 | iex`]
      : ["bash", "-o", "pipefail", "-c", 'curl -fsSL "$1" | bash', "cdesign-update", base + "/install.sh"];
    const p = Bun.spawnSync(cmdline, { stdio: ["inherit", "inherit", "inherit"] });
    process.exitCode = p.exitCode;
    if (p.exitCode === 0 && (await liveDaemon())) {
      const s = await restartDaemon();
      console.log(`cdesign restarted: http://localhost:${s.port}/`);
    }
    break;
  }
  case "skills":
    printSkills(rest[0] === "get" ? rest[1] : undefined);
    break;
  case "context": {
    const offset = Number(flag("--offset") ?? 0);
    if (rest.includes("--full")) printContext(findRoot());
    else try { console.log(context(findRoot(), rest[0] ?? "list", rest.slice(1).join(" "), offset)); }
    catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
    break;
  }
  case "help":
  case "--help":
  case "-h":
  default:
    console.log("cdesign export [dir] [--name slug] [--start design/pages/Home.tsx] [--pages file,file] [--out dir] [--preview]\ncdesign publish [dir] [--name slug] [--start file]\ncdesign publish setup --project-dir <linked-folder> --origin https://cdesign-ds.vercel.app");
    console.log(`cdesign [command]
  (no args)                             fully restart cdesign (preserving tunnel), open a browser tab, and print URLs
  restart [--port n] [--no-tunnel] [--open]  restart the daemon (preserving tunnel)
  status                                show daemon PID, port, tunnel URL, and open projects
  logs                                  print the daemon log (~/.cdesign/daemon.log)
  app                                   open the project picker and start the tunnel (used by the desktop launcher)
  open [dir] [--mode react|html] [--tailwind|--no-tailwind] [--port n] [--no-browser] [--browser] [--tunnel] [--full]  open the viewer (in the desktop app when it runs; --browser or CDESIGN_BROWSER=1 forces the system browser) with compact agent directions; --full opts into the old guide/inventories
  tunnel [dir] | tunnel stop [dir]      share the project (random link, no auth): fixed domain if set, else a random cloudflared quick tunnel
  tunnel set --provider tailscale [--https-port n] [--port n] | --provider ngrok --domain <name.ngrok-free.dev> | --provider cloudflare --hostname <h> --token <t> [--port n]
                                        use a fixed domain; tunnel show | tunnel unset
  close [dir] [--all]                   close the project in the viewer; --all stops the viewer for every project
  page                                  what the user has open in the viewer (page + selected element)
  shot [page] [--inspect | --compare more-pages...] [--height n] [--selected|--selector css] [--responsive|--width n] [--theme light|dark] [--format webp|jpeg|png] [--full] [--y n] [--out file]
                                        screenshot a page or one element (headless Chrome) as a small image file;
                                        --responsive: ONE image with mobile (390), tablet portrait (768) and desktop (1280) side by side
  review                                print the comments the user sent from the viewer
  wait [--timeout s]                    run in the background: exits with the batch when the user presses Send
  resolve <id...>                       mark comments done
  comments [--all]                      list pending comments
  flows [list|show <id>|check|new <id> [--title t]|add <id> <page> [--stack <frame>]|stack <id> <frame> <page>|rm <id> <frame>]
                                        canvas tabs in design/flows/*.json: pages placed as frames or stacked variations
  init [dir] [--mode react|html] [--tailwind|--no-tailwind]  scaffold design/ (design-system.md, tokens, _head, pages, components, features, prototype)
  check                                 verify tokens/components are defined and documented
  tokens <sub>                          query/change design/tokens.json, export css or tailwind (run: cdesign tokens)
  mcp                                   MCP server (stdio): tells agents how to use cdesign
  install-mcp [claude|codex|agy|all]    register the MCP server with agents found on this machine
  uninstall-mcp [claude|codex|agy|all]  remove it again
  uninstall [--dry-run] [--yes]       remove a script installation and preserve project data
  update                                check for and install a cdesign update
  skills [get <name>]                    list bundled skills, or read one
  context [list|find <words>|get <id>|for <path>|component <name>] [--offset n]
                                        discover guidance/contracts; --full prints legacy inventories
  serve [dir] [--port n]                run the viewer in the foreground (it normally starts by itself)`);
}
void commentsPath;
