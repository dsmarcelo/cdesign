import { watch, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, mkdirSync, existsSync, rmSync, type FSWatcher } from "node:fs";
import { createHash } from "node:crypto";
import { basename, isAbsolute, join, resolve, relative, sep } from "node:path";
import { adapter, listPages, isPreviewPage, sourceSnippet, tailwindCss, errorDocument, insideProject } from "./modes";
import { readConfig, configure, type SetupOptions } from "./project";
import { buildReact, invalidateReact, reactAsset, tailwindCssWithHash } from "./react";
import { isReactComponent, saveGeneratedPreview } from "./previews";
import { forgetPreviewDeps, previewDeps } from "./deps";
import { uiAsset } from "./ui";
import { daemonPath, dataDir, ensureDataDir, homeDir, listening, projectId, readComments, readProjects, readTunnelConfig, readTunnelRuntime, update, writeProjects, writeTunnelRuntime, type Comment } from "./store";

import { exportWebsite, previewWebsite, websiteDefaults, saveWebsite, type WebsiteOptions } from "./export";
import { publishWebsite, publishingStatus, shareFlow, updateShare, listShares, deleteShare } from "./publish";
import { applyTokenEdit, colorTokens, previewTokenEdit, queryTokens, sizeTokens, tokenUsages } from "./tokens";
import { checkWebsite, clearPublishStage, publishStage, stagedPublisher } from "./readiness";
import { applyEdit, editInfo } from "./edit";
import { historyState, newHistory, record, step, type History } from "./history";
import { captureFiles, recordBufferUndo, recordCommentUndo, recordFileUndo, stepUndo, undoState } from "./undo";
import { contextChips, parsePicks, pickKey, tabPicks, type SheetPick } from "./chat-context";
import { componentCatalog, type Catalog } from "./catalog";
import { listFlows, readFlow, createFlow, updateFlow, deleteFlow, FLOWS_DIR } from "./flows";
import { variantFoldersInFrames } from "./review-variants";
import { createStarterPage } from "./starter";
import { diagnose } from "./diagnose";
import { PREVIEW_HOST, siteResponse } from "./review-sites";
import { activeReviewCapture, privatePreviewFolder, REVIEW_CAPTURE_HEADER, reviewResource } from "./review-capture";
import { stagedVariantEntry } from "./review-variants";
import { DesignReview } from "./design-review";
import { ProjectChat, ChatError, MAX_BODY, capabilitiesOf, commandsOf, defaultsFor } from "./chat";
import { inspectCommentTargets } from "./comments";
import { Updater, runtimeFingerprint } from "./updater";
import { PROVIDERS } from "./chat-registry";
import { MAX_IMAGE, imageFile } from "./chat-images";
const websitePreviews = new Map<string, ReturnType<typeof previewWebsite>>();
const websiteJobs = new Set<string>();
const UI = join(import.meta.dir, "..", "ui");
const SKIP = new Set(["node_modules", ".git", ".cdesign", "dist"]);
const overlayStamp = () => {
  try { return String(Math.floor(statSync(join(UI, "overlay.js")).mtimeMs)); }
  catch { return "0"; }
};

export function listHtml(root: string, dir = root, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) listHtml(root, p, out);
    else if (name.endsWith(".html") && !name.startsWith("_")) out.push(relative(root, p).split(sep).join("/"));
  }
  return out.sort();
}

type Selection = { file: string; cdId: string; uses: string[]; selector: string; tag: string; text: string; snippet: string; size?: string };
type Project = {
  id: string;
  root: string;
  clients: Set<ReadableStreamDefaultController>;
  tabOf: Map<ReadableStreamDefaultController, string>;
  /** Source changes so far: a viewer back from an outage compares it to know whether it missed a reload. */
  rev: number;
  tabs: Map<string, { file: string | null; at: number; selection: Selection | null; selections: SheetPick[]; selSeq?: number }>; // viewer tabs: the most recently active one is "the page the user has open"
  on: boolean; // an agent is listening (cdesign wait)
  history: History; // direct style edits from the Select panel
  editLock: Promise<unknown>; // serializes edits, undos and redos so a step only moves the entry it verified
  htmlCache: Map<string, string>;
  catalogCache: Catalog | null;
  commentsCache: { key: string; body: unknown[] } | null;
  watchers: FSWatcher[];
};

export const DEFAULT_PORT = 4747;
export const DEFAULT_TUNNEL_PORT = 4748;
const enc = new TextEncoder();
const json = (v: unknown, status = 200) => Response.json(v, { status });
const alivePid = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const tunnelConfigHash = (cfg: ReturnType<typeof readTunnelConfig>) => createHash("sha1").update(JSON.stringify(cfg ?? null)).digest("hex");

/** Runs `fn` after every earlier edit/undo/redo of the same project has finished. */
function serialEdit(project: Project, fn: () => Response): Promise<Response> {
  const run = project.editLock.then(fn, fn);
  project.editLock = run.catch(() => {});
  return run;
}

/** One process serves every registered project. A request's project comes from its Host (`<id>.localhost`), or `?project=<id>` on the bare host (used by the CLI). */
export async function serveDaemon(preferred = DEFAULT_PORT) {
  const projects = new Map<string, Project>();
  const chats = new Map<string, ProjectChat>(); // private per-project chat: its own streams, never `push`ed to preview clients
  const chatOf = (p: Project) => chats.get(p.id) ?? (chats.set(p.id, new ProjectChat(p.root)), chats.get(p.id)!);
  const reviews = new Map<string, DesignReview>();
  const reviewOf = (p: Project) => reviews.get(p.id) ?? (reviews.set(p.id, new DesignReview(p.root, chatOf(p), () => push(p, "comments"))), reviews.get(p.id)!);
  const idleMs = +(process.env.CDESIGN_IDLE_SECONDS ?? 120) * 1000; // 0 = never exit on idle (a desktop app owns this daemon)
  const ownerPid = Number(process.env.CDESIGN_OWNER_PID) > 0 ? Number(process.env.CDESIGN_OWNER_PID) : 0; // exit when the process that owns this daemon is gone
  const tunnelIdleMs = +(process.env.CDESIGN_TUNNEL_IDLE_SECONDS ?? 43200) * 1000; // 12h while a tunnel is active
  const updater = new Updater();
  const instance = crypto.randomUUID();
  const startedAt = Date.now();
  const fingerprint = runtimeFingerprint();
  const runtimeRoot = realpathSync(join(import.meta.dir, ".."));
  let updating = false;
  let shuttingDown = false;
  let pendingChatStarts = 0;
  let lastActive = Date.now();
  /** An agent chat turn or a website export job is running: nothing may restart or replace the app now. */
  const isBusy = () => pendingChatStarts > 0 || websiteJobs.size > 0 || [...chats.values()].some((chat) => chat.busy);
  let server!: ReturnType<typeof Bun.serve>;

  const push = (p: Project, ev: string) => {
    for (const c of p.clients) {
      try {
        c.enqueue(enc.encode(`data: ${ev}\n\n`));
      } catch {
        drop(p, c);
      }
    }
  };
  const pushUndo = (p: Project) => push(p, "undo:" + JSON.stringify(undoState(p.root)));
  const drop = (p: Project, c: ReadableStreamDefaultController) => {
    p.clients.delete(c);
    const id = p.tabOf.get(c);
    p.tabOf.delete(c);
    // a reconnect may register the same tab before its dead stream is noticed
    if (id && ![...p.tabOf.values()].includes(id)) p.tabs.delete(id); // closed tab: the previous one becomes current again
  };
  const presence = (p: Project) => {
    const now = listening(p.root);
    if (now !== p.on) ((p.on = now), push(p, "agent"));
  };

  function addProject(root: string): Project {
    const old = projects.get(projectId(root));
    if (old) return old;
    const p: Project = { id: projectId(root), root, clients: new Set(), tabOf: new Map(), rev: 0, tabs: new Map(), on: false, watchers: [], history: newHistory(), editLock: Promise.resolve(), htmlCache: new Map(), catalogCache: null, commentsCache: null };
    ensureDataDir(root);
    moved.delete(root);
    let ct: Timer | undefined, t: Timer | undefined, ft: Timer | undefined;
    const quiet = (w: FSWatcher) => (w.on("error", () => {}), w);
    p.watchers.push(quiet(watch(dataDir(root), (_e, f) => {
      if (f === "agent.json") return presence(p);
      if (f !== "comments.json") return; // CLI edits (wait/resolve) reach the viewer too
      p.commentsCache = null;
      clearTimeout(ct);
      ct = setTimeout(() => { p.commentsCache = null; push(p, "comments"); }, 50);
    })));
    p.watchers.push(quiet(watch(root, { recursive: true }, (_e, f) => {
      if (!f || f.split(sep).some((s) => SKIP.has(s))) return;
      const rel = f.split(sep).join("/");
      chats.get(p.id)?.noteWatch(rel);
      /** Canvas layout changes (a frame dragged) only refresh the tabs, so the live previews keep their state. */
      if (rel.startsWith("design/flows/") && rel.endsWith(".json")) {
        clearTimeout(ft);
        ft = setTimeout(() => push(p, "flows"), 50);
        return;
      }
      const deps = previewDeps(root);
      if (!deps.change(root, f.split(sep).join("/"))) return;
      const current = deps.current();
      const keepSet = new Set(current);
      for (const key of p.htmlCache.keys()) if (!keepSet.has(key.slice(2))) p.htmlCache.delete(key);
      p.catalogCache = null;
      p.commentsCache = null;
      invalidateReact(root, current);
      clearTimeout(t);
      // `keep` lists the previews this burst cannot have touched; the viewer reloads every other one.
      t = setTimeout(() => { p.rev++; push(p, "reload:" + JSON.stringify({ rev: p.rev, keep: deps.flush() })); }, 80);
    })));
    projects.set(p.id, p);
    persist();
    return p;
  }
  async function removeProject(p: Project) {
    for (const w of p.watchers) w.close();
    for (const c of p.clients) try { c.close(); } catch { /* already closed */ }
    await chats.get(p.id)?.close();
    chats.delete(p.id);
    invalidateReact(p.root);
    forgetPreviewDeps(p.root);
    projects.delete(p.id);
    reviews.delete(p.id);
    persist();
  }
  /** Registered folders that were gone at startup: kept until the user relocates or forgets them. */
  const moved = new Set<string>();
  const persist = () => writeProjects([...projects.values()].map((p) => p.root).concat([...moved]));
  const list = (current: Project | null) => ({
    current: current?.id ?? null,
    instance,
    projects: [...projects.values()].filter((p) => existsSync(p.root)).map((p) => ({ id: p.id, root: p.root, name: basename(p.root), url: `http://${p.id}.localhost:${server.port}/`, tabs: p.clients.size })),
    missing: [...moved, ...[...projects.values()].map((p) => p.root).filter((r) => !existsSync(r))].map((root) => ({ id: projectId(root), root, name: basename(root) })),
  });

  // ----- tunnel: a second listener for the whole viewer (every project, switchable in the UI), exposed by `cloudflared` quick tunnel (random URL) or the fixed domain from `tunnel set`; no auth: whoever has the link can open it -----
  type Tunnel = { url: string; pid: number; port: number; srv: ReturnType<typeof Bun.serve>; proc?: ReturnType<typeof Bun.spawn>; configHash: string };
  let tunnel: Tunnel | null = null;
  let tunnelStarting: Promise<Tunnel> | null = null;
  let tunnelError = "";
  let tunnelHome = ""; // project a visitor lands on until they pick another (cookie)

  const createTunnelServer = (port: number) => Bun.serve({
    port,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch(req) {
      const url = new URL(req.url);
      const cookies = (req.headers.get("cookie") ?? "").split(/;\s*/);
      const cookie = (n: string) => cookies.find((c) => c.startsWith(n + "="))?.slice(n.length + 1);
      const set: string[] = [];
      const pick = url.searchParams.get("project"); // the project switcher: remember the choice in a cookie
      if (pick && projects.has(pick)) { url.searchParams.delete("project"); set.push(`cd_p=${pick}; Path=/; HttpOnly; SameSite=Lax`); }
      if (set.length) {
        const h = new Headers({ location: url.pathname + url.search });
        for (const c of set) h.append("set-cookie", c);
        return new Response(null, { status: 302, headers: h });
      }
      const project = projects.get(cookie("cd_p") ?? "") ?? projects.get(tunnelHome) ?? [...projects.values()][0];
      if (!project) return new Response("no project is open in cdesign", { status: 404 });
      return fetchHandler(req, project, true);
    },
  });

  async function bindTunnelPort(port: number, allowRandomFallback: boolean) {
    if (port === 0) return createTunnelServer(0);
    for (let i = 0; i < 20; i++) {
      try { return createTunnelServer(port); }
      catch (e) { if (i === 19) { if (allowRandomFallback) return createTunnelServer(0); throw e; } await Bun.sleep(50); }
    }
    return createTunnelServer(0);
  }

  const stopTunnel = (preserveProcess = false) => {
    const t = tunnel;
    if (!t) return;
    tunnel = null;
    t.srv.stop(true);
    if (preserveProcess) {
      writeTunnelRuntime({ pid: t.pid, url: t.url, port: t.port, home: tunnelHome, configHash: t.configHash });
      return;
    }
    try { process.kill(t.pid); } catch { /* already gone */ }
    writeTunnelRuntime(null);
  };

  async function adoptTunnel() {
    const saved = readTunnelRuntime();
    if (!saved) return;
    const cfg = readTunnelConfig();
    if (!alivePid(saved.pid) || saved.configHash !== tunnelConfigHash(cfg)) {
      if (alivePid(saved.pid)) try { process.kill(saved.pid); } catch { /* ignore */ }
      writeTunnelRuntime(null);
      return;
    }
    try {
      const srv = await bindTunnelPort(saved.port, false);
      tunnelHome = saved.home ?? "";
      tunnel = { url: saved.url, pid: saved.pid, port: srv.port!, srv, configHash: saved.configHash };
    } catch {
      try { process.kill(saved.pid); } catch { /* ignore */ }
      writeTunnelRuntime(null);
    }
  }

  async function startTunnel(): Promise<Tunnel> {
    if (tunnel) return tunnel;
    const cfg = readTunnelConfig(); // fixed domain, else a random quick tunnel
    const srv = await bindTunnelPort(cfg?.port ?? DEFAULT_TUNNEL_PORT, !cfg);
    const bin = cfg?.provider === "ngrok" ? "ngrok" : cfg?.provider === "tailscale" ? "tailscale" : "cloudflared";
    const tsHttpsPort = cfg?.provider === "tailscale" ? (cfg.httpsPort ?? cfg.port) : 0;
    const args =
      cfg?.provider === "ngrok" ? ["http", `--url=https://${cfg.domain}`, "--log=stdout", "--log-format=json", String(srv.port)]
      : cfg?.provider === "cloudflare" ? ["tunnel", "--no-autoupdate", "run", "--token", cfg.token]
      : cfg?.provider === "tailscale" ? ["serve", `--https=${tsHttpsPort}`, `http://127.0.0.1:${srv.port}`]
      : ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${srv.port}`];
    // what the tool prints when the tunnel is up (quick tunnels and tailscale also print their URL)
    const ready =
      cfg?.provider === "ngrok" ? /started tunnel|obj=tunnels/
      : cfg?.provider === "cloudflare" ? /Registered tunnel connection/
      : cfg?.provider === "tailscale" ? /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net(?::\d+)?/i
      : /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: bin === "cloudflared" ? "ignore" : "pipe", stderr: "pipe", detached: true });
    } catch {
      srv.stop(true);
      throw new Error(
        bin === "ngrok" ? "ngrok not found. Install it: https://ngrok.com/download (then `ngrok config add-authtoken <token>`)"
        : bin === "tailscale" ? "tailscale not found. Install it: https://tailscale.com/download"
        : "cloudflared not found. Install it: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"
      );
    }
    const url = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error(`${bin} did not report a tunnel within 30s${tail ? `: ${tail.trim().slice(-300)}` : ""}`)), 30000);
      let tail = "";
      proc.exited.then(() => (clearTimeout(timer), fail(new Error(`${bin} exited before the tunnel was ready${tail ? `: ${tail.trim().slice(-300)}` : ""}`))));
      const watch = async (stream: ReadableStream<Uint8Array>) => {
        let seen = "";
        for await (const chunk of stream) { // keep draining so the pipe never blocks
          const text = new TextDecoder().decode(chunk);
          tail = (tail + text).slice(-2000);
          seen = (seen + text).slice(-2000);
          const m = seen.match(ready);
          if (m) {
            clearTimeout(timer);
            ok(cfg?.provider === "tailscale" ? m[0].toLowerCase() : cfg ? `https://${cfg.domain}` : m[0]);
            seen = "";
          }
        }
      };
      watch(proc.stderr as ReadableStream<Uint8Array>).catch(() => {});
      if (bin !== "cloudflared") watch(proc.stdout as ReadableStream<Uint8Array>).catch(() => {});
    }).catch((e) => {
      try { proc.kill(); } catch { /* ignore */ }
      srv.stop(true);
      throw e;
    });
    proc.unref();
    const configHash = tunnelConfigHash(cfg);
    const t: Tunnel = { url, pid: proc.pid, port: srv.port!, srv, proc, configHash };
    tunnel = t;
    writeTunnelRuntime({ pid: t.pid, url: t.url, port: t.port, home: tunnelHome, configHash });
    proc.exited.then(() => tunnel === t && stopTunnel());
    return t;
  }

  function ensureTunnel(): Promise<Tunnel> {
    if (tunnel && !alivePid(tunnel.pid)) stopTunnel();
    if (tunnel) return Promise.resolve(tunnel);
    if (!tunnelStarting) {
      tunnelError = "";
      tunnelStarting = startTunnel().catch((e) => { tunnelError = (e as Error).message; throw e; }).finally(() => { tunnelStarting = null; });
    }
    return tunnelStarting;
  }

  const shutdown = async (options?: { preserveTunnel?: boolean }) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { server?.stop(true); } catch { /* already stopped */ }
    stopTunnel(Boolean(options?.preserveTunnel));
    await Promise.all([...chats.values()].map((c) => c.close()));
    try {
      const current = JSON.parse(readFileSync(daemonPath(), "utf8")) as { pid?: number };
      if (current.pid === process.pid) rmSync(daemonPath(), { force: true });
    } catch { /* ignore */ }
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown());
  process.on("SIGINT", () => shutdown());

  setInterval(() => {
    for (const p of projects.values()) push(p, "ping");
    for (const c of chats.values()) c.ping();
  }, 5000); // keep SSE connections alive (including chat over tunnels)
  setInterval(() => {
    for (const p of projects.values()) presence(p);
    if (tunnel && !alivePid(tunnel.pid)) stopTunnel();
  }, 3000); // a killed `wait` stops beating: notice it going stale
  // nothing left to serve (no viewer tab, no listening agent) for a while: exit, so no process is left behind
  setInterval(() => {
    if (ownerPid && !alivePid(ownerPid)) return shutdown({ preserveTunnel: true });
    if (!idleMs) return;
    if (updating || [...projects.values()].some((p) => p.clients.size || listening(p.root) || chats.get(p.id)?.busy)) lastActive = Date.now();
    else if (Date.now() - lastActive > (tunnel ? tunnelIdleMs : idleMs)) shutdown();
  }, Math.min(5000, Math.max(200, idleMs / 4 || 5000)));

  /** `via` is set for requests that came through a tunnel: pinned to that project (the visitor switches with the project cookie); only the project list is readable, no other daemon-level routes. */
  const fetchHandler = async (req: Request, via?: Project, remote = false): Promise<Response> => {
    const url = new URL(req.url);
    const p = decodeURIComponent(url.pathname);
    const hostHeader = req.headers.get("host") ?? "";
    const forwardedHost = (req.headers.get("x-forwarded-host") ?? "").split(",")[0]?.trim() ?? "";
    const sameOrigin = (origin: string) => {
      if (!origin || origin === "null") return false;
      try {
        const h = new URL(origin).host;
        return h === hostHeader || (Boolean(forwardedHost) && h === forwardedHost);
      } catch { return false; }
    };
    const host = hostHeader.replace(/:\d+$/, "").toLowerCase();
    let project: Project | null = via ?? null;
    // A generated review preview has its own origin and only ever gets its own recorded files.
    const site = via || remote ? null : PREVIEW_HOST.exec(host);
    if (site) {
      const owner = projects.get(site[2]);
      return owner ? siteResponse(owner.root, site[1], url, req.method) : new Response("not found", { status: 404 });
    }
    if (via) { /* host was checked by the tunnel */ }
    else if (host.endsWith(".localhost")) {
      project = projects.get(host.slice(0, -".localhost".length)) ?? null;
      if (!project) return new Response("unknown cdesign project", { status: 404 });
    } else if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return new Response("forbidden", { status: 403 }); // DNS rebinding
    else if (url.searchParams.has("project")) project = projects.get(url.searchParams.get("project")!) ?? null;

    if (req.method !== "GET") {
      const origin = req.headers.get("origin");
      if (origin && !sameOrigin(origin)) return new Response("forbidden", { status: 403 });
    }

    const token = req.headers.get(REVIEW_CAPTURE_HEADER);
    const capture = token && project && !via && !remote ? activeReviewCapture(project.root, token) : undefined;
    if (token && (!capture || !reviewResource(p, req.method))) return new Response("forbidden", { status: 403 });
    const captureFailure = (error: unknown, status = 409) => {
      capture?.fail(error);
      return new Response(error instanceof Error ? error.message : String(error), { status });
    };
    const captureBody = (body: Buffer | string, type: string, headers?: Record<string, string>) => {
      // A generated preview is replayed to the viewer from exactly what its verified render received.
      if (req.method === "GET") capture?.served?.set(p, { type, body: Buffer.from(body) });
      return new Response(
        req.method === "HEAD" ? null : typeof body === "string" ? body : Uint8Array.from(body),
        { headers: { "content-type": type, "cache-control": "no-store", "content-length": String(Buffer.byteLength(body)), ...headers } },
      );
    };
    const fixedAsset = (name: string, mime: string, cache = "no-cache") => {
      const file = Bun.file(join(UI, name));
      if (!capture) return new Response(file, { headers: { "content-type": mime, "cache-control": cache } });
      try {
        const bytes = readFileSync(file.name!);
        capture.generated(p, bytes);
        return captureBody(bytes, mime);
      } catch (e) { return captureFailure(e); }
    };
    if (capture && (p === "/" || p === "/sw.js"))
      return captureFailure("Viewer shells and service workers cannot supply verifiable review evidence.");

    if (p === "/__cd/overlay.js") {
      const stamp = overlayStamp();
      const etag = `"overlay-${stamp}"`;
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
      const immutable = url.searchParams.has("v") && url.searchParams.get("v") === stamp;
      return new Response(Bun.file(join(UI, "overlay.js")), {
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          etag,
          "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        },
      });
    }
    if (p.startsWith("/__cd/app/")) {
      const asset = await uiAsset(UI, p.slice("/__cd/app/".length));
      if (!asset) return new Response("not found", { status: 404 });
      return new Response(asset, { headers: { "cache-control": "no-store" } });
    }
    if (p === "/manifest.webmanifest") return fixedAsset("manifest.webmanifest", "application/manifest+json; charset=utf-8", "no-store");
    if (p === "/sw.js") return new Response(Bun.file(join(UI, "sw.js")), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "service-worker-allowed": "/" } });
    if (p === "/__cd/icon.svg" || p === "/favicon.ico") return fixedAsset("icon.svg", "image/svg+xml");
    if (p === "/__cd/icon-192.png" || p === "/__cd/icon-512.png" || p === "/__cd/apple-touch-icon.png") return fixedAsset(p.slice(6), "image/png");
    if (p === "/") return new Response(Bun.file(join(UI, "index.html")), { headers: { "cache-control": "no-store" } });

    // ----- daemon-level API -----
    if (!via && p === "/__cd/health" && req.method === "GET") {
      return json({ ok: true, pid: process.pid, port: server.port, startedAt, instance, fingerprint, runtimeRoot, tunnel: tunnel?.url ?? null, projects: projects.size, busy: isBusy() });
    }
    if (p === "/__cd/update") {
      if (remote) return json({ error: "Updates are available only in the local viewer." }, 403);
      if (req.method === "GET") return json({ ...(updating ? { available: true } : updater.status()), instance, updating });
      if (req.method === "POST") {
        if (req.headers.get("origin") !== `http://${hostHeader}`) return json({ error: "Use the local viewer to update cdesign." }, 403);
        if (!updater.supported) return json({ error: "This installation does not support viewer updates." }, 409);
        if (updating) return json({ error: "An update is already running." }, 409);
        if (isBusy()) {
          return json({ error: "Wait for the agent turn or website job to finish, then try updating again." }, 409);
        }
        updating = true;
        try {
          await updater.apply();
          if (updater.linked) await updater.verifyRuntime();
          Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), "daemon", "--port", String(server.port)], {
            env: { ...process.env, CDESIGN_RESTART_PID: String(process.pid) },
            cwd: homeDir(), stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true,
          }).unref();
          setTimeout(() => shutdown({ preserveTunnel: true }), 150);
          return json({ instance });
        } catch (error) {
          updating = false;
          return json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      }
    }
    if (p === "/__cd/projects" && req.method === "GET") return json(remote ? { current: via!.id, instance, remote: true, projects: [...projects.values()].map((q) => ({ id: q.id, name: basename(q.root), url: `/?project=${q.id}`, tabs: q.clients.size })) } : list(project));
    if (!via && p === "/__cd/tunnel" && req.method === "GET") {
      lastActive = Date.now(); // The project picker has no event stream but is still an open viewer.
      return json({ url: tunnel?.url ?? null, starting: !!tunnelStarting, error: tunnelError });
    }
    if (!via && p === "/__cd/tunnel" && req.method === "POST") {
      try { return json({ url: (await ensureTunnel()).url }); }
      catch (e) { return json({ error: (e as Error).message }, 500); }
    }
    if (!via && p === "/__cd/tunnel/stop" && req.method === "POST") {
      stopTunnel();
      return json({ ok: true });
    }
    if (!via && p === "/__cd/tunnel/restart" && req.method === "POST") {
      stopTunnel();
      try { return json({ url: (await ensureTunnel()).url }); }
      catch (e) { return json({ error: (e as Error).message }, 500); }
    }
    if (via && (p.startsWith("/__cd/projects") || p === "/__cd/shutdown" || p === "/__cd/setup" || p === "/__cd/starter")) return new Response("forbidden", { status: 403 });
    if (p === "/__cd/setup" && req.method === "GET") {
      const root = url.searchParams.get("root") ?? "";
      if (!isAbsolute(root) || !existsSync(root) || !statSync(root).isDirectory()) return json({ error: "root must be an existing absolute folder" }, 400);
      try {
        const config = readConfig(root);
        return json({ root: resolve(root), config, existing: existsSync(join(root, "design/cdesign.json")) || existsSync(join(root, "design/design-system.md")) || config.mode === "html" });
      } catch (e) { return json({ error: String(e) }, 400); }
    }
    if (p === "/__cd/projects" && req.method === "POST") {
      const b = (await req.json().catch(() => ({}))) as { root?: string; mode?: SetupOptions["mode"]; tailwind?: boolean };
      const root = b.root ? resolve(b.root) : "";
      if (!root || !isAbsolute(root) || !existsSync(root) || !statSync(root).isDirectory()) return json({ error: "root must be an existing folder" }, 400);
      try {
        configure(root, { ...(b.mode === undefined ? {} : { mode: b.mode }), ...(b.tailwind === undefined ? {} : { tailwind: b.tailwind }) });
        if (!existsSync(join(root, "design", "design-system.md"))) {
          const init = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), "init", root], { stdio: ["ignore", "pipe", "pipe"] });
          if (init.exitCode) throw new Error(init.stderr.toString());
        }
      } catch (e) { return json({ error: String(e) }, 400); }
      const a = addProject(root);
      lastActive = Date.now();
      return json({ id: a.id, root: a.root, url: `http://${a.id}.localhost:${server.port}/`, tabs: a.clients.size });
    }
    const rm = p.match(/^\/__cd\/projects\/([^/]+)\/remove$/);
    if (rm && req.method === "POST") {
      const a = projects.get(rm[1]);
      for (const root of moved) if (projectId(root) === rm[1]) (moved.delete(root), persist());
      if (a) {
        await removeProject(a);
        if (!projects.size) stopTunnel();
      }
      return json({ ok: true, remaining: projects.size });
    }
    const tn = p.match(/^\/__cd\/projects\/([^/]+)\/tunnel(\/stop)?$/);
    if (tn && req.method === "POST") {
      const a = projects.get(tn[1]);
      if (!a) return json({ error: "unknown project" }, 404);
      if (tn[2]) return (stopTunnel(), json({ ok: true }));
      try {
        const t = await ensureTunnel();
        tunnelHome = a.id;
        lastActive = Date.now();
        return json({ url: `${t.url}/?project=${a.id}` });
      } catch (e) {
        return json({ error: (e as Error).message }, 500);
      }
    }
    if (p === "/__cd/shutdown" && req.method === "POST") {
      const force = url.searchParams.get("force") === "1";
      const preserveTunnel = url.searchParams.get("preserveTunnel") === "1";
      if (updating && !force) return json({ error: "cdesign is updating." }, 409);
      setTimeout(() => shutdown({ preserveTunnel }), 20);
      return json({ ok: true });
    }

    if (!project) return json({ error: "no project: open one via its <id>.localhost address or pass ?project=<id>" }, 404);
    const { root } = project;
    if (p === "/__cd/diagnostics" && req.method === "GET") return json(await diagnose(root));
    if (p === "/__cd/starter" && req.method === "POST") {
      try {
        const before = captureFiles(root, [], [FLOWS_DIR]);
        const res = createStarterPage(root);
        recordFileUndo(root, { label: `Created starter page ${basename(res.page)}`, kind: "starter", before, extraAfterPaths: [res.page], extraAfterDirs: [FLOWS_DIR] });
        pushUndo(project);
        return json(res);
      } catch (e) { return json({ error: (e as Error).message }, 409); }
    }
    lastActive = Date.now();
    const tab = (id: string) => project!.tabs.get(id) ?? (project!.tabs.set(id, { file: null, at: 0, selection: null, selections: [] }), project!.tabs.get(id)!);
    /** A tab with picks on the Components sheet counts too: it has no open page, but "these" still refers to its picks. */
    const current = () => [...project!.tabs.values()].filter((t) => t.file || t.selections.length).sort((a, b) => b.at - a.at)[0] ?? null;

    if (p === "/__cd/design-review" || p.startsWith("/__cd/design-review/")) {
      const origin = req.headers.get("origin");
      if (origin && !sameOrigin(origin)) return new Response("forbidden", { status: 403 });
      const review = reviewOf(project);
      const route = /^\/__cd\/design-review(?:\/([a-z0-9-]+)(?:\/([a-z-]+))?)?$/.exec(p);
      if (!route) return json({ error: "Not found" }, 404);
      const [, id, action] = route;
      try {
        if (req.method === "GET" && !id) return json({ change: review.changeVersion });
        if (req.method === "GET" && id && !action) return json(review.read(id, `http://${project.id}.localhost:${server.port}`));
        if (req.method === "GET" && id && action === "handoff") return json({ text: review.handoff(id), notes: review.handoffNotes(id) });
        if (req.method === "GET" && id && action === "apply-plan") return json(review.applyPlan(id));
        if (req.method === "POST") {
          if (updating) throw new ChatError(409, "Wait for cdesign to finish updating.");
          if (+(req.headers.get("content-length") ?? 0) > MAX_BODY) throw new ChatError(413, "Request too large");
          const raw = await req.text();
          if (raw.length > MAX_BODY) throw new ChatError(413, "Request too large");
          let body: any;
          try { body = JSON.parse(raw); } catch { throw new ChatError(400, "Invalid JSON"); }
          const origin = `http://${project.id}.localhost:${server.port}`;
          if (id === "inspect" && !action) return json(await review.inspect(origin, body));
          if (!id) {
            const started = review.start(origin, body);
            project.commentsCache = null;
            push(project, "comments");
            return json(started, 202);
          }
          if (action === "options") return json({ actions: review.actions(id, body) });
          if (action === "rank") return json({ actions: await review.rankActions(id, body) });
          if (action === "action") return json(await review.action(origin, id, body));
          if (action === "discard") { const res = review.discard(id, body); pushUndo(project); return json(res); }
          if (action === "replace") { const res = review.replace(id, body); pushUndo(project); return json(res); }
          if (action === "cross-apply") { const res = await review.crossApply(origin, id, body?.targets, body?.liveStates); pushUndo(project); return json(res); }
          if (action === "decide") return json(review.decide(id, body));
          if (action === "preview") return json(review.previewFinding(id, body));
          if (action === "close") {
            const closed = review.close(id);
            project.commentsCache = null;
            push(project, "comments");
            return json(closed);
          }
          if (action === "retry-captures") return json(await review.retryCaptures(origin, id, body));
          if (action === "alternatives") return json(review.alternatives(id, body), 202);
          if (action === "select") return json(review.select(id, body));
          if (action === "refine") return json(review.refine(id, body), 202);
          if (action === "apply") { const res = await review.apply(origin, id, body); pushUndo(project); return json(res); }
        }
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, e instanceof ChatError ? e.status : 422);
      }
      return json({ error: "Not found" }, 404);
    }

    if (p === "/__cd/chat" || p.startsWith("/__cd/chat/")) {
      // Deliberately reachable through the tunnel (phone use): the tunnel has no login, so whoever has the link can drive the agent.
      const origin = req.headers.get("origin");
      if (origin && !sameOrigin(origin)) return new Response("forbidden", { status: 403 });
      const chat = chatOf(project);
      try {
        if (p === "/__cd/chat" && req.method === "GET") return json(chat.snapshot(url.searchParams.get("c")), 200);
        if (p === "/__cd/chat/providers" && req.method === "GET") {
          const fresh = url.searchParams.get("fresh") === "1";
          const capWithBudget = async (id: string) => {
            const pending = capabilitiesOf(id, fresh).then((capabilities) => ({ capabilities, defaults: defaultsFor(id, capabilities) }));
            if (fresh) return pending;
            return Promise.race([
              pending,
              new Promise<Awaited<typeof pending>>((r) =>
                setTimeout(() => {
                  const capabilities: Awaited<typeof pending>["capabilities"] = { source: "fallback", note: "Loading models in the background…", models: [], efforts: [], defaultLabel: "Default" };
                  r({ capabilities, defaults: defaultsFor(id, capabilities, true) });
                }, 400)
              ),
            ]);
          };
          return json({ root, providers: await Promise.all(Object.values(PROVIDERS).map(async (x) => ({ ...(await x.discover()), canLogin: Boolean(x.login), ...(await capWithBudget(x.id)) }))) });
        }
        if (p === "/__cd/chat/login" && req.method === "POST") {
          if (via || remote) return json({ error: "Sign-in is available only in the local viewer" }, 403);
          const raw = await req.text();
          let body: any;
          try { body = JSON.parse(raw); } catch { throw new ChatError(400, "Invalid JSON"); }
          const id = typeof body?.provider === "string" ? body.provider : "";
          const provider = Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : undefined;
          if (!provider) throw new ChatError(400, "Unknown agent");
          if (!provider.login) throw new ChatError(400, `${provider.label} does not support in-app sign-in.`);
          const result = await provider.login();
          if (result.ok) void capabilitiesOf(id, true);
          return json(result, result.ok ? 200 : 400);
        }
        if (p === "/__cd/chat/commands" && req.method === "GET") { // what `/` offers in the composer: the agent's own commands and skills
          const id = url.searchParams.get("provider") ?? "";
          if (!PROVIDERS[id]) return json({ error: "Unknown agent" }, 400);
          return json({ provider: id, commands: await commandsOf(id, root) });
        }
        if (p === "/__cd/chat/context" && req.method === "GET") { // the chips for one viewer tab of this project; an unknown tab simply has none
          const t = project.tabs.get(url.searchParams.get("tab") ?? "") ?? null;
          return json(contextChips(root, t && { file: t.file, selection: t.selection, selections: t.selections }));
        }
        if (p === "/__cd/chat/image" && req.method === "POST") { // raw image bytes; the id it returns is what /send names in `images`
          if (+(req.headers.get("content-length") ?? 0) > MAX_IMAGE) throw new ChatError(413, `Images can be at most ${MAX_IMAGE / 1024 / 1024} MB`);
          return json(chat.upload(new Uint8Array(await req.arrayBuffer())), 201);
        }
        if (p.startsWith("/__cd/chat/image/") && req.method === "GET") {
          const f = imageFile(root, p.slice("/__cd/chat/image/".length));
          if (!f) return json({ error: "Not found" }, 404);
          return new Response(Bun.file(f.path), { headers: { "content-type": f.mime, "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
        }
        if (p === "/__cd/chat/events" && req.method === "GET") {
          const after = +(req.headers.get("last-event-id") ?? url.searchParams.get("after") ?? 0) || 0;
          let ctrl!: ReadableStreamDefaultController;
          return new Response(new ReadableStream({
            start(c) { ctrl = c; c.enqueue(enc.encode(": hi\n\n")); chat.subscribe(c, after, url.searchParams.get("epoch")); },
            cancel() { chat.unsubscribe(ctrl); },
          }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
        }
        if ((p === "/__cd/chat/retry" || p === "/__cd/chat/send" || p === "/__cd/chat/stop" || p === "/__cd/chat/approve" || p === "/__cd/chat/settings" || p === "/__cd/chat/rename" || p === "/__cd/chat/delete") && req.method === "POST") {
          if (+(req.headers.get("content-length") ?? 0) > MAX_BODY) throw new ChatError(413, "Request too large");
          const raw = await req.text();
          if (raw.length > MAX_BODY) throw new ChatError(413, "Request too large");
          let body: unknown;
          try { body = JSON.parse(raw); } catch { throw new ChatError(400, "Invalid JSON"); }
          if (p.endsWith("/send") || p.endsWith("/retry")) {
            if (updating) return json({ error: "Wait for cdesign to finish updating." }, 409);
            const attached = (body as { context?: { comments?: unknown } } | null)?.context?.comments;
            if (Array.isArray(attached) && attached.some((id) => reviewOf(project).claims().has(id)))
              throw new ChatError(409, "A comment you attached is in an open review. End that review or remove the comment from the message.");
            pendingChatStarts++;
            try { return json(await (p.endsWith("/retry") ? reviewOf(project).retryChat(`http://${project.id}.localhost:${server.port}`, body) : chat.send(body)), 202); }
            finally { pendingChatStarts--; }
          }
          if (p.endsWith("/settings")) return json(await chat.setSettings(body));
          if (p.endsWith("/rename")) return json(chat.rename(body));
          if (p.endsWith("/delete")) { chat.remove(body); return json({ ok: true }); }
          if (p.endsWith("/approve")) { chat.approve(body); return json({ ok: true }, 202); }
          chat.stop(body);
          return json({ ok: true }, 202);
        }
      } catch (e) {
        if (e instanceof ChatError) return json({ error: e.message, ...e.extra }, e.status);
        throw e;
      }
      return json({ error: "Not found" }, 404);
    }

    if (["/__cd/website", "/__cd/website/check", "/__cd/website/stage", "/__cd/website/export", "/__cd/website/publish"].includes(p)) {
      if (via || remote) return json({error:"Website publishing is available only in the local viewer"},403);
      if (p === "/__cd/website" && req.method === "GET") return json({...websiteDefaults(root), publishing:publishingStatus(root)});
      if (p === "/__cd/website/stage" && req.method === "GET") return json({stage:publishStage(root)});
      if (req.method !== "POST") return json({error:"Method not allowed"},405);
      if (p === "/__cd/website/check") {
        const b = await req.json() as WebsiteOptions;
        if (typeof b.name !== 'string' || typeof b.start !== 'string' || !Array.isArray(b.pages) || b.pages.some(x=>typeof x!=='string')) return json({error:"Invalid website options"},400);
        return json(await checkWebsite(root, {name:b.name,start:b.start,pages:b.pages}));
      }
      if (updating) return json({ error: "Wait for cdesign to finish updating." }, 409);
      if (websiteJobs.has(root)) return json({error:"An export or publication is already running for this project"},409);
      websiteJobs.add(root);
      try {
        const b = await req.json() as WebsiteOptions;
        if (typeof b.name !== 'string' || typeof b.start !== 'string' || b.pages !== undefined && (!Array.isArray(b.pages) || b.pages.some(x=>typeof x!=='string'))) return json({error:"Invalid website options"},400);
        const options = {name:b.name,start:b.start,pages:b.pages};
        if (p.endsWith("/publish")) return json(await publishWebsite(root,options,stagedPublisher(root)));
        const result = await exportWebsite(root,options); saveWebsite(root,options);
        let server = websitePreviews.get(root);
        if (!server) {server=previewWebsite(result.directory);websitePreviews.set(root,server);}
        return json({directory:result.directory,url:`http://127.0.0.1:${server.port}/${options.name}/`});
      } catch (e) {return json({error:e instanceof Error ? e.message : String(e)},400);} finally {websiteJobs.delete(root);clearPublishStage(root);}
    }
    if (p === "/__cd/shares" || p === "/__cd/shares/update" || p === "/__cd/shares/delete") {
      if (via || remote) return json({error:"Sharing is available only in the local viewer"},403);
      if (p === "/__cd/shares" && req.method === "GET") { const status = publishingStatus(root); return json({configured:status.configured, origin:status.origin, setup:status.setup, shares:listShares(root)}); }
      if (req.method !== "POST") return json({error:"Method not allowed"},405);
      if (updating) return json({ error: "Wait for cdesign to finish updating." }, 409);
      if (websiteJobs.has(root)) return json({error:"An export or publication is already running for this project"},409);
      websiteJobs.add(root);
      try {
        const b = await req.json() as {flowId?: unknown; name?: unknown};
        if (p.endsWith("/delete")) { if (typeof b.name !== "string") return json({error:"Invalid share"},400); await deleteShare(root, b.name); return json({ok:true}); }
        if (p.endsWith("/update")) { if (typeof b.name !== "string") return json({error:"Invalid share"},400); return json(await updateShare(root, b.name)); }
        if (typeof b.flowId !== "string") return json({error:"Invalid flow"},400);
        return json(await shareFlow(root, b.flowId));
      } catch (e) {return json({error:e instanceof Error ? e.message : String(e)},400);} finally {websiteJobs.delete(root);}
    }
    if (p === "/__cd/files") return json(listPages(root));
    if (p === "/__cd/config") return json(readConfig(root));
    if (p === "/__cd/components" && req.method === "GET") {
      if (!project.catalogCache) project.catalogCache = componentCatalog(root);
      return json(project.catalogCache);
    }
    if (p === "/__cd/components/preview" && req.method === "POST") {
      if (readConfig(root).mode !== "react") return json({ error: "Components previews require React mode." }, 400);
      const b = (await req.json().catch(() => ({}))) as { file?: unknown; props?: unknown };
      if (typeof b.file !== "string" || !insideProject(root, b.file) || !isReactComponent(b.file)) {
        return json({ error: "Invalid component file." }, 400);
      }
      const cleanProps: Record<string, string | boolean> = {};
      if (b.props && typeof b.props === "object" && !Array.isArray(b.props)) {
        for (const [k, v] of Object.entries(b.props as Record<string, unknown>)) {
          if (typeof v === "string" || typeof v === "boolean") cleanProps[k] = v;
        }
      }
      const name = basename(b.file, ".tsx");
      try {
        const before = captureFiles(root, [b.file]);
        const res = saveGeneratedPreview(root, b.file, name, cleanProps);
        recordFileUndo(root, { label: `Updated preview for ${name}`, kind: "preview", before, extraAfterPaths: [res.previewFile] });
        project.catalogCache = null;
        pushUndo(project);
        return json({ ok: true, ...res });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return json({ error: msg }, /Hand-written/.test(msg) ? 409 : 400);
      }
    }
    if (p === "/__cd/flows" && req.method === "GET") return json({ flows: listFlows(root) });
    if (p.startsWith("/__cd/flows") && req.method === "POST") {
      const b = (await req.json().catch(() => ({}))) as { title?: unknown; frames?: unknown; placementVersion?: unknown };
      const m = p.match(/^\/__cd\/flows(?:\/([a-z0-9-]+)(\/delete)?)?$/);
      if (!m) return json({ error: "not found" }, 404);
      try {
        if (!m[1]) {
          const title = typeof b.title === "string" ? b.title : "Untitled";
          const flow = createFlow(root, title);
          recordFileUndo(root, { label: `Created tab "${flow.title}"`, kind: "flow", before: new Map(), extraAfterPaths: [flow.file] });
          pushUndo(project);
          return json({ flow });
        }
        if (m[2]) {
          const cur = existsSync(join(root, FLOWS_DIR, `${m[1]}.json`)) ? readFlow(root, m[1]) : null;
          const before = cur ? captureFiles(root, [cur.file], variantFoldersInFrames(cur.frames)) : new Map();
          deleteFlow(root, m[1]);
          if (cur) {
            recordFileUndo(root, { label: `Deleted tab "${cur.title}"`, kind: "flow", before });
            pushUndo(project);
          }
          return json({ ok: true });
        }
        const cur = existsSync(join(root, FLOWS_DIR, `${m[1]}.json`)) ? readFlow(root, m[1]) : null;
        const before = cur ? captureFiles(root, [cur.file], variantFoldersInFrames(cur.frames)) : new Map();
        const flow = updateFlow(root, m[1], b);
        if (cur) {
          const label = b.title !== undefined && b.frames === undefined
            ? `Renamed tab to "${flow.title}"`
            : "Updated canvas layout";
          recordFileUndo(root, { label, kind: "flow", before });
          pushUndo(project);
        }
        return json({ flow });
      } catch (e) { return json({ error: (e as Error).message, ...((e as { conflict?: boolean }).conflict ? { conflict: true } : {}) }, (e as { conflict?: boolean }).conflict ? 409 : 400); }
    }
    if (p === "/__cd/style-options") {
      const safe = <T,>(f: () => T[]) => { try { return f(); } catch { return []; } };
      return json({ tailwind: readConfig(root).tailwind, colors: safe(() => colorTokens(root)), sizes: safe(() => sizeTokens(root)) });
    }
    if (p === "/__cd/tokens" && req.method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      const section = url.searchParams.get("section") ?? "";
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      try { return json(queryTokens(root, { q, section: section || undefined, offset, limit })); }
      catch (e) { return json({ error: String((e as Error).message) }, 400); }
    }
    if (p === "/__cd/tokens/usages" && req.method === "GET") {
      const section = url.searchParams.get("section") ?? "";
      const name = url.searchParams.get("name") ?? "";
      if (!section || !name) return json({ error: "section and name are required" }, 400);
      try { return json(tokenUsages(root, section, name)); }
      catch (e) { return json({ error: String((e as Error).message) }, 400); }
    }
    if (p === "/__cd/tokens/preview" && req.method === "POST") {
      const body = await req.json().catch(() => null);
      if (!body || typeof body.section !== "string" || typeof body.name !== "string") return json({ ok: false, error: "Invalid token edit request" }, 400);
      const r = previewTokenEdit(root, body);
      return json(r, r.ok ? 200 : (r as { code?: string }).code === "conflict" ? 409 : 400);
    }
    if (p === "/__cd/tokens/edit" && req.method === "POST") {
      if (via || remote) return json({ ok: false, error: "Token edits are available only in the local viewer" }, 403);
      const body = await req.json().catch(() => null);
      if (!body || typeof body.section !== "string" || typeof body.name !== "string") return json({ ok: false, error: "Invalid token edit request" }, 400);
      return serialEdit(project, () => {
        const before = captureFiles(root, ["design/tailwind.css", "design/tokens.json", "design/tokens.css"]);
        const r = applyTokenEdit(root, body);
        if (r.ok) {
          recordFileUndo(root, { label: `Edited token ${body.section}/${body.name}`, kind: "token", before });
          pushUndo(project);
        }
        return json(r, r.ok ? 200 : (r as { code?: string }).code === "conflict" ? 409 : 400);
      });
    }
    if (p === "/__cd/edit/info" && req.method === "POST") {
      const b = (await req.json()) as { file: string; cdId: string; uses?: string[] };
      try { return json({ ...editInfo(root, b.file, b.cdId, b.uses), history: historyState(project.history) }); } catch (e) { return json({ error: String((e as Error).message) }, 400); }
    }
    if (p === "/__cd/edit" && req.method === "POST") {
      const body = await req.json().catch(() => null);
      return serialEdit(project, () => {
        let r;
        try { r = applyEdit(root, body); } catch (e) { r = { ok: false as const, reason: String((e as Error).message) }; }
        if (!r.ok) return json(r, r.code === "conflict" ? 409 : 422);
        const id = record(project.history, r.file, r.before, r.after);
        recordBufferUndo(root, { label: `Edited ${basename(r.file)}`, kind: "edit", changes: [{ path: r.file, before: r.before, after: r.after }] });
        pushUndo(project);
        return json({ ok: true, file: r.file, hash: r.hash, ...historyState(project.history), id });
      });
    }
    /** Undo/redo of those edits, and `/discard` to drop a step without writing; see history.ts. */
    const hist = /^\/__cd\/edit\/(undo|redo)(\/discard)?$/.exec(p);
    if (hist && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { id?: unknown };
      const want = typeof body?.id === "string" ? body.id : null;
      return serialEdit(project, () => {
        const r = step(root, project.history, hist[1] as "undo" | "redo", want, !!hist[2]);
        return json(r.body, r.status);
      });
    }
    /** Unified project undo/redo for files, flows, stacks, tokens, edits and comments; see undo.ts. */
    if (p === "/__cd/undo" && req.method === "GET") return json(undoState(root));
    if ((p === "/__cd/undo" || p === "/__cd/redo") && req.method === "POST") {
      const dir = p.endsWith("/undo") ? "undo" : "redo";
      const body = (await req.json().catch(() => ({}))) as { id?: unknown; force?: unknown };
      const id = typeof body?.id === "string" ? body.id : null;
      const force = body?.force === true;
      return serialEdit(project, () => {
        const r = stepUndo(root, dir, { id, force });
        if (r.flowsChanged) push(project, "flows");
        if (r.commentsChanged) { project.commentsCache = null; push(project, "comments"); }
        if (r.filesChanged) {
          invalidateReact(root);
          project.htmlCache.clear();
          project.catalogCache = null;
          project.commentsCache = null;
          project.rev++;
          push(project, "reload:" + JSON.stringify({ rev: project.rev, keep: [] }));
        }
        pushUndo(project);
        return json(r.body, r.status);
      });
    }
    if (p.startsWith("/__cd/react/")) {
      if (capture) {
        const asset = capture.assets.get(p);
        if (!asset) return captureFailure("This bundle asset did not come from the current review capture.", 404);
        try {
          const bytes = Buffer.from(await asset.arrayBuffer());
          // Compiler plugins can affect CSS without adding a reported build input.
          if (!p.endsWith(".js")) capture.generated(p, bytes);
          return captureBody(bytes, asset.type);
        } catch (e) { return captureFailure(e); }
      }
      const asset = await reactAsset(root, p);
      return asset ? new Response(asset, { headers: { "cache-control": "public, max-age=31536000, immutable" } }) : new Response("not found", { status: 404 });
    }
    if (p === "/__cd/tailwind.css") {
      try {
        if (!capture) {
          const tw = await tailwindCssWithHash(root);
          const etag = `"tw-${tw.hash}"`;
          if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag, "cache-control": "no-cache" } });
          return new Response(tw.css, { headers: { "content-type": "text/css", etag, "cache-control": "no-cache" } });
        }
        const css = await tailwindCss(root, [], "", false, capture.readBundleInput, capture.variantFolder ?? null, capture.generatedPreview);
        capture.generated(p, css);
        return captureBody(css, "text/css");
      } catch (e) { return capture ? captureFailure(e) : new Response(String(e), { status: 500 }); }
    }

    if (p === "/__cd/preview-heartbeat" && req.method === "GET") {
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    if (p === "/__cd/events") {
      let ctrl!: ReadableStreamDefaultController;
      const tabId = url.searchParams.get("tab");
      const pr = project;
      const stream = new ReadableStream({
        start(c) {
          ctrl = c;
          pr.clients.add(c);
          if (tabId) pr.tabOf.set(c, tabId);
          c.enqueue(enc.encode(`: hi\n\ndata: instance:${instance}\n\ndata: rev:${pr.rev}\n\ndata: undo:${JSON.stringify(undoState(pr.root))}\n\n`));
        },
        cancel() {
          drop(pr, ctrl);
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
    }

    if (p === "/__cd/page" && req.method === "GET") {
      const t = url.searchParams.has("tab") ? project.tabs.get(url.searchParams.get("tab")!) ?? null : current();
      return json({ file: t?.file ?? null, selection: t?.selection ?? null, selections: t ? tabPicks(t) : [] });
    }

    if (p === "/__cd/page" && req.method === "POST") {
      const b = (await req.json()) as { tabId?: string; file?: string | null };
      if (!b.tabId) return json({ error: "tabId required" }, 400);
      const t = tab(b.tabId);
      if (t.file !== (b.file ?? null)) { t.selection = null; t.selections = []; } // a selection belongs to one page
      t.file = b.file ?? null;
      t.at = Date.now();
      return json({ ok: true });
    }

    if (p === "/__cd/selection" && req.method === "POST") {
      const b = (await req.json()) as { tabId?: string; selection?: Omit<Selection, "snippet"> | null; selections?: unknown; seq?: unknown };
      if (!b.tabId) return json({ error: "tabId required" }, 400);
      const t = tab(b.tabId);
      /** writes race on separate connections: one older than the last applied is obsolete and must not undo a newer pick or a clear */
      if (typeof b.seq === "number") {
        if (t.selSeq !== undefined && b.seq < t.selSeq) return json({ ok: true, stale: true, selections: tabPicks(t) });
        t.selSeq = b.seq;
      }
      t.at = Date.now();
      /** The Components space sends every pick at once; each is validated against this project before it is kept. */
      if (b.selections !== undefined) {
        let picks: SheetPick[];
        try {
          picks = parsePicks(root, b.selections ?? [], true, new Set(tabPicks(t).map(pickKey)));
        } catch (e) {
          return json({ error: (e as Error).message }, e instanceof ChatError ? e.status : 400);
        }
        t.selections = picks;
        const last = picks.filter((x) => x.kind === "element").at(-1);
        t.selection = last ? { file: last.file, cdId: last.cdId, uses: [], selector: last.selector, tag: last.tag, text: last.text ?? "", snippet: sourceSnippet(root, last.file, last.cdId) } : null;
        return json({ ok: true, selections: picks });
      }
      t.selections = [];
      if (!b.selection) {
        t.selection = null;
        return json({ ok: true });
      }
      let snippet = "";
      try {
        snippet = sourceSnippet(root, b.selection.file, b.selection.cdId);
      } catch {}
      /** a pick on the map's previews belongs to that preview's page, not the page open in the viewer */
      const page = (b.selection as { page?: unknown }).page;
      if (typeof page === "string" && page && page !== t.file && insideProject(root, page)) t.file = page;
      t.selection = { ...b.selection, uses: b.selection.uses ?? [], snippet };
      return json({ ok: true });
    }

    if (p === "/__cd/agent") return json({ listening: listening(root) });

    if (p === "/__cd/comments" && req.method === "GET") {
      const claims = reviewOf(project).claims();
      const key = [...claims.entries()].map(([id, c]) => `${id}:${c.key}`).sort().join("|");
      if (project.commentsCache?.key === key) return json(project.commentsCache.body);
      const list = readComments(root);
      const checks = inspectCommentTargets(root, list);
      const body = list.map((c, i) => {
        const check = checks[i];
        return {
          ...c,
          ...(claims.has(c.id) ? { claim: claims.get(c.id)!.key } : {}),
          ...(check.detached ? { detached: true, detachedReason: check.reason } : { detached: false }),
        };
      });
      project.commentsCache = { key, body };
      return json(body);
    }

    if (p === "/__cd/comments" && req.method === "POST") {
      const b = (await req.json()) as Pick<Comment, "file" | "cdId" | "selector" | "text"> & { uses?: string[]; page?: unknown; tag?: unknown; targetText?: unknown };
      if (!b.file || !b.cdId || !b.text?.trim()) return json({ error: "file, cdId, text required" }, 400);
      let snippet = "";
      try {
        snippet = sourceSnippet(root, b.file, b.cdId);
      } catch {}
      const c: Comment = {
        id: Math.random().toString(36).slice(2, 8),
        file: b.file,
        cdId: b.cdId,
        uses: b.uses ?? [],
        selector: b.selector ?? "",
        snippet,
        text: b.text.trim(),
        status: "draft",
        createdAt: new Date().toISOString(),
        ...(typeof b.page === "string" && b.page.length <= 2000 && insideProject(root, b.page.split("#")[0]) ? { page: b.page } : {}),
        ...(typeof b.tag === "string" && b.tag.trim() ? { tag: b.tag.trim().slice(0, 80) } : {}),
        ...(typeof b.targetText === "string" && b.targetText.trim() ? { targetText: b.targetText.trim().slice(0, 120) } : {}),
      };
      const beforeComments = readComments(root);
      update(root, (l) => l.push(c));
      recordCommentUndo(root, "Added comment", beforeComments, readComments(root));
      project.commentsCache = null;
      pushUndo(project);
      push(project, "comments");
      return json(c, 201);
    }

    if (p === "/__cd/send" && req.method === "POST") {
      let ids: Set<string> | null = null;
      try {
        const raw = await req.text();
        if (raw.trim()) {
          const b = JSON.parse(raw) as { ids?: unknown };
          if (Array.isArray(b?.ids)) ids = new Set(b.ids.filter((x): x is string => typeof x === "string"));
        }
      } catch { /* empty body: queue all unclaimed drafts */ }
      let n = 0;
      const claims = reviewOf(project).claims();
      const beforeComments = readComments(root);
      update(root, (l) => l.forEach((c) => {
        if (c.status === "draft" && !claims.has(c.id) && (!ids || ids.has(c.id))) {
          c.status = "queued";
          n++;
        }
      }));
      if (n > 0) {
        recordCommentUndo(root, `Queued ${n} ${n === 1 ? "comment" : "comments"}`, beforeComments, readComments(root));
        pushUndo(project);
      }
      project.commentsCache = null;
      push(project, "comments");
      return json({ queued: n });
    }

    const editMatch = p.match(/^\/__cd\/comments\/([^/]+)\/(edit|reattach)$/);
    if (editMatch && req.method === "POST") {
      const id = editMatch[1], action = editMatch[2];
      const claims = reviewOf(project).claims();
      if (claims.has(id)) return json({ error: "Comment is claimed by an active review" }, 409);
      const b = await req.json().catch(() => null) as Record<string, unknown> | null;
      if (!b || typeof b !== "object") return json({ error: "Invalid request body" }, 400);
      if (action === "edit") {
        const text = typeof b.text === "string" ? b.text.trim() : "";
        if (!text) return json({ error: "Comment text is required" }, 400);
        let status = 200;
        let updated: Comment | null = null;
        const beforeComments = readComments(root);
        update(root, (l) => {
          const c = l.find((x) => x.id === id);
          if (!c) { status = 404; return; }
          if (c.status !== "draft" && c.status !== "queued") { status = 409; return; }
          c.text = text;
          updated = { ...c };
        });
        if (status === 404) return json({ error: "Comment not found" }, 404);
        if (status === 409) return json({ error: "Only draft or queued comments can be edited" }, 409);
        recordCommentUndo(root, "Edited comment", beforeComments, readComments(root));
        project.commentsCache = null;
        pushUndo(project);
        push(project, "comments");
        return json(updated);
      }
      // Manual reattachment: validate target exists in source and persist new location + metadata.
      const file = typeof b.file === "string" ? b.file : "";
      const cdId = typeof b.cdId === "string" ? b.cdId : "";
      if (!file || !cdId || !insideProject(root, file)) return json({ error: "Valid project file and cdId required" }, 400);
      let snippet = "";
      try { snippet = sourceSnippet(root, file, cdId); } catch {}
      if (!snippet) return json({ error: `No element found at ${file}:${cdId}` }, 400);
      let updated: Comment | null = null;
      const beforeComments = readComments(root);
      update(root, (l) => {
        const c = l.find((x) => x.id === id);
        if (!c) return;
        c.file = file;
        c.cdId = cdId;
        c.snippet = snippet;
        c.selector = typeof b.selector === "string" ? b.selector : "";
        c.uses = Array.isArray(b.uses) ? b.uses.filter((u): u is string => typeof u === "string") : [];
        if (typeof b.page === "string" && b.page.length <= 2000 && insideProject(root, b.page.split("#")[0])) c.page = b.page;
        else if (b.page === null) delete c.page;
        if (typeof b.tag === "string" && b.tag.trim()) c.tag = b.tag.trim().slice(0, 80);
        else delete c.tag;
        if (typeof b.targetText === "string" && b.targetText.trim()) c.targetText = b.targetText.trim().slice(0, 120);
        else delete c.targetText;
        delete c.detached;
        delete c.detachedReason;
        updated = { ...c };
      });
      if (!updated) return json({ error: "Comment not found" }, 404);
      recordCommentUndo(root, "Reattached comment", beforeComments, readComments(root));
      project.commentsCache = null;
      pushUndo(project);
      push(project, "comments");
      return json(updated);
    }

    const m = p.match(/^\/__cd\/comments\/([^/]+)\/(done|open|delete)$/);
    if (m && req.method === "POST") {
      const claims = reviewOf(project).claims();
      if (claims.has(m[1])) return json({ error: "Comment is claimed by an active review" }, 409);
      const beforeComments = readComments(root);
      update(root, (l) => {
        const i = l.findIndex((c) => c.id === m[1]);
        if (i < 0) return;
        if (m[2] === "delete") l.splice(i, 1);
        else {
          l[i].status = m[2] === "open" ? "draft" : "done";
          if (m[2] === "open") delete l[i].resolution;
        }
      });
      const label = m[2] === "delete" ? "Deleted comment" : m[2] === "open" ? "Reopened comment" : "Resolved comment";
      recordCommentUndo(root, label, beforeComments, readComments(root));
      project.commentsCache = null;
      pushUndo(project);
      push(project, "comments");
      return json({ ok: true });
    }

    // project files (previews live under /p/, bare paths work for absolute asset urls)
    const rel = p.startsWith("/p/") ? p.slice(3) : p.slice(1);
    const abs = resolve(root, rel);
    if (!abs.startsWith(root + sep) && abs !== root) return new Response("forbidden", { status: 403 });
    const f = Bun.file(abs);
    const isPreview = /\.(html|tsx)$/.test(abs) && p.startsWith("/p/");
    if (capture) {
      if (abs === root) return captureFailure("A directory cannot supply verifiable review evidence.");
      const file = relative(root, abs).split(sep).join("/");
      try {
        const bytes = capture.read(file);
        if (!bytes) return new Response("not found", { status: 404 });
        if (!isPreview) return captureBody(bytes, f.type);
      } catch (e) { return captureFailure(e); }
    }
    // Private review preview copies: only their own generated capture reads them, through capture.read above.
    if (!capture && privatePreviewFolder(root, relative(root, abs).split(sep).join("/"))) return new Response("not found", { status: 404 });
    if (!(await f.exists())) return new Response("not found", { status: 404 });
    if (!insideProject(root, rel)) return new Response("forbidden", { status: 403 });
    if (isPreview) {
      if (capture?.stagedEntry !== rel && !(url.searchParams.has("raw") && stagedVariantEntry(root, rel)) && !isPreviewPage(root, rel))
        return new Response("not a preview entry for this mode", { status: 404 });
      let html: string;
      try {
        if (capture && rel.endsWith(".tsx")) {
          const bundle = await buildReact(root, rel, undefined, capture.readBundleInput, capture.generatedPreview);
          for (const [url, asset] of bundle.assets) capture.assets.set(url, asset);
          html = bundle.html;
        } else if (!capture && rel.endsWith(".html")) {
          const htmlKey = `${readConfig(root).tailwind ? "1" : "0"}:${rel}`;
          const cachedHtml = project.htmlCache.get(htmlKey);
          if (cachedHtml !== undefined) {
            html = cachedHtml;
          } else {
            const reads = new Set<string>();
            html = await adapter(root).render(root, rel, (file) => {
              reads.add(file);
              const path = join(root, file);
              if (existsSync(path)) return readFileSync(path, "utf8");
            });
            previewDeps(root).record(rel, reads);
            project.htmlCache.set(htmlKey, html);
          }
        } else html = await adapter(root).render(root, rel, capture?.readText);
      } catch (e) {
        if (capture) return captureFailure(e);
        html = errorDocument(e);
      }
      let tag = "";
      if (!url.searchParams.has("raw")) {
        if (url.searchParams.has("full")) {
          const href = "/#" + rel.split("/").map(encodeURIComponent).join("/");
          tag = `<style>
            #__cd-return{all:initial;box-sizing:border-box;position:fixed;z-index:2147483647;
              left:calc(8px + env(safe-area-inset-left));bottom:calc(8px + env(safe-area-inset-bottom));
              width:24px;height:24px;display:grid;place-items:center;background:#171717;color:#fafafa;
              border:1px solid #737373;border-radius:5px;cursor:pointer;touch-action:manipulation}
            #__cd-return:focus-visible{outline:2px solid #fff;outline-offset:2px;box-shadow:0 0 0 5px #171717}
          </style><a id="__cd-return" href="${href}" aria-label="Return to cdesign" title="Return to cdesign"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="M6 3v10"/></svg></a>
          <script>
            (function() {
              var timer = 0, stopped = false;
              addEventListener("pagehide", function() { stopped = true; clearTimeout(timer); });
              async function heartbeat() {
                if (stopped) return;
                // Keep the daemon available without a persistent connection or automatic navigation.
                try { await fetch("/__cd/preview-heartbeat", { keepalive: true, cache: "no-store" }); } catch {}
                if (!stopped) timer = setTimeout(heartbeat, ${Math.max(100, Math.min(30000, Math.floor(idleMs / 3) || 30000))});
              }
              heartbeat();
            })();
            try {
              document.documentElement.dataset.theme = localStorage.getItem("cd-theme") ||
                (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
            } catch {}
          </script>`;
        } else if (url.searchParams.get("thumb") === "1") {
          tag = `<style>html,body{scrollbar-width:none}::-webkit-scrollbar{display:none}</style>`;
        } else {
          tag = `<script src="/__cd/overlay.js?v=${overlayStamp()}"></script>`;
        }
      }
      const captureTheme = url.searchParams.get("cd-capture");
      if (captureTheme === "light" || captureTheme === "dark") {
        html = html.replace(/<head[^>]*>/i, (head) => head + `<script>localStorage.setItem("cd-theme", "${captureTheme}");document.documentElement.dataset.theme="${captureTheme}";</script>`);
        const headers = { "content-security-policy": `sandbox allow-scripts allow-same-origin; connect-src http://${hostHeader}; form-action 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'` };
        return capture ? captureBody(html, "text/html; charset=utf-8", headers)
          : new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers } });
      }
      const body = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, () => tag + "</body>") : html + tag;
      return capture ? captureBody(body, "text/html; charset=utf-8")
        : new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    return new Response(f, { headers: { "cache-control": "no-store" } });
  };

  const bind = (port: number) => Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 0, fetch: (req) => fetchHandler(req) });
  let bound = false;
  if (preferred !== 0) {
    for (let i = 0; i < 15; i++) {
      try { server = bind(preferred); bound = true; break; }
      catch {
        // the default port is busy: another daemon already runs (then we are redundant) or the previous daemon is still releasing it
        try {
          if ((await fetch(`http://127.0.0.1:${preferred}/__cd/projects`, { signal: AbortSignal.timeout(500) })).ok) process.exit(0);
        } catch { /* not answering: likely releasing the port */ }
        await Bun.sleep(50);
      }
    }
  }
  if (!bound) server = bind(0);
  const known = readProjects();
  for (const root of known) if (!existsSync(root)) moved.add(root);
  for (const root of known) if (existsSync(root)) addProject(root);
  await adoptTunnel();
  mkdirSync(homeDir(), { recursive: true });
  writeFileSync(daemonPath(), JSON.stringify({ port: server.port, pid: process.pid, startedAt, instance, fingerprint }));
  return { server, addProject };
}
