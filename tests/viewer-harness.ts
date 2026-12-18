/**
 * Shared helpers for viewer browser suites and the opt-in baseline (`scripts/viewer-baseline.ts`).
 * Everything runs in throwaway dirs: a temp project, its own CDESIGN_HOME, a daemon on port 0 and a
 * fresh Chrome profile, so nothing touches ~/.cdesign, port 4747 or tracked project files.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectId } from "../src/store";

export const cli = join(import.meta.dir, "../src/cli.ts");
export const chromePath = (): string | undefined => process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium") ?? undefined;
export const MISSING_CHROME = "Chromium not found: install google-chrome or chromium, or set CDESIGN_CHROME=/path/to/chrome";

export async function until<T>(fn: () => T | Promise<T>, timeout = 15000, what = "browser state"): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await Bun.sleep(30);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export type FixtureOptions = {
  mode: "react" | "html";
  /** Number of frames on the main flow (pages are generated round-robin from a small set). */
  frames?: number;
  /** Seed draft comments on the first page. */
  comments?: boolean;
  /** Put a deterministic fake `claude`/`codex` on the daemon's PATH. */
  agent?: boolean;
};

export type Fixture = { dir: string; root: string; home: string; bin: string; profile: string; pages: string[]; env: Record<string, string>; cleanup(): void };

const LONG = "A Deliberately Very Long Label That Should Truncate Rather Than Push Controls Off Screen";

/** Builds a temp project with long labels, nested frames (scroll areas inside fixed shells), state fragments and component previews. */
export function makeFixture(o: FixtureOptions): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-vh-"));
  const root = join(dir, "project"), home = join(dir, "home"), bin = join(dir, "bin"), profile = join(dir, "chrome");
  for (const d of [root, home, bin]) mkdirSync(d, { recursive: true });
  const put = (file: string, body: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), body); };
  const pages: string[] = [];
  if (o.mode === "react") {
    if (Bun.spawnSync([process.execPath, cli, "init"], { cwd: root }).exitCode !== 0) throw new Error("cdesign init failed");
    put("design/components/Card.tsx", `export function Card({ title }: { title: string }) { return <section style={{border:"1px solid #ccc",padding:12,borderRadius:8}}><h3 style={{margin:0}}>{title}</h3><div style={{maxHeight:80,overflow:"auto"}}>{Array.from({length:12},(_,i)=><p key={i}>Row {i}</p>)}</div></section>; }
export const Preview = () => <Card title="${LONG}" />;
`);
    put("design/components/Badge.tsx", `export function Badge({ label }: { label: string }) { return <span style={{padding:"2px 6px",background:"#eef"}}>{label}</span>; }
`);
    const kinds = [
      ["Home", `import {Card} from "../components/Card"; import {Badge} from "../components/Badge"; import {useEffect,useState} from "react";
export default function Home(){const [h,setH]=useState(location.hash);useEffect(()=>{const f=()=>setH(location.hash);addEventListener("hashchange",f);return()=>removeEventListener("hashchange",f)},[]);
return <main style={{minHeight:"120vh",fontFamily:"sans-serif"}}><header style={{position:"sticky",top:0,background:"#fff"}}><h1 id="title">${LONG}</h1><Badge label="New"/></header><button id="cta">Action</button>{h==="#dialog"&&<div role="dialog" id="dlg" style={{position:"fixed",inset:40,background:"#fff",border:"1px solid"}}>Dialog state</div>}<Card title="Nested scroll"/></main>}`],
      ["Settings", `export default function Settings(){return <main style={{background:"#111",color:"#eee",minHeight:"100vh"}}><h1>Settings</h1><input id="name" defaultValue="${LONG}"/></main>}`],
      ["List", `export default function List(){return <main><ul>{Array.from({length:40},(_,i)=><li key={i}>Item {i}</li>)}</ul></main>}`],
    ] as const;
    for (const [n, body] of kinds) { put(`design/pages/${n}.tsx`, body); pages.push(`design/pages/${n}.tsx`); }
  } else {
    put("design/index.html", `<!doctype html><html><head><meta charset="utf-8"><title>Home</title></head><body><h1 id="title">${LONG}</h1><button id="cta">Action</button><div style="max-height:80px;overflow:auto">${Array.from({ length: 12 }, (_, i) => `<p>Row ${i}</p>`).join("")}</div></body></html>`);
    put("design/settings.html", `<!doctype html><html><body style="background:#111;color:#eee"><h1>Settings</h1><input id="name" value="${LONG}"></body></html>`);
    put("design/list.html", `<!doctype html><html><body><ul>${Array.from({ length: 40 }, (_, i) => `<li>Item ${i}</li>`).join("")}</ul></body></html>`);
    pages.push("design/index.html", "design/settings.html", "design/list.html");
  }
  const n = o.frames ?? 2, cols = Math.max(1, Math.ceil(Math.sqrt(n)));
  const frames = Array.from({ length: n }, (_, i) => ({
    id: `f${i}`, title: i === 0 ? LONG : `Frame ${i}`,
    page: pages[i % pages.length] + (i === 3 && o.mode === "react" ? "#dialog" : ""),
    x: (i % cols) * 480, y: Math.floor(i / cols) * 940, w: 402, h: 874,
  }));
  put("design/flows/main.json", JSON.stringify({ title: `Main Flow ${LONG}`, frames }, null, 2));
  put("design/flows/empty.json", JSON.stringify({ title: "Empty", frames: [] }));
  if (o.comments) {
    mkdirSync(join(root, ".cdesign"), { recursive: true });
    writeFileSync(join(root, ".cdesign/comments.json"), JSON.stringify([
      { id: "c1", file: pages[0], cdId: "1:1", uses: [], selector: "main", snippet: "<main>", text: `Fix this ${LONG}`, status: "draft", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "c2", file: pages[0], cdId: "1:1", uses: [], selector: "main", snippet: "<main>", text: "Short note", status: "queued", createdAt: "2026-01-01T00:00:01.000Z" },
    ]));
  }
  const env: Record<string, string> = { CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" };
  if (o.agent) {
    for (const [name, file] of [["claude", "fake-claude.ts"], ["codex", "fake-codex.ts"]]) {
      writeFileSync(join(bin, name), `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "fixtures", file)} "$@"\n`);
      chmodSync(join(bin, name), 0o755);
    }
    env.PATH = `${bin}:${process.env.PATH}`;
  }
  return { dir, root, home, bin, profile, pages, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export type Daemon = { base: string; port: number; proc: ReturnType<typeof Bun.spawn>; stop(): Promise<void> };

export async function startDaemon(f: Fixture): Promise<Daemon> {
  const proc = Bun.spawn([process.execPath, cli, "serve", f.root, "--port", "0"], { env: { ...process.env, ...f.env }, stdout: "ignore", stderr: "pipe" });
  const statePath = join(f.home, "daemon.json");
  const { port } = await until(() => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null), 15000, "daemon.json");
  return { base: `http://${projectId(f.root)}.localhost:${port}`, port, proc, stop: async () => { proc.kill(); await proc.exited; } };
}

export type Browser = {
  version: string;
  consoleErrors: string[];
  cmd(method: string, params?: object): Promise<any>;
  /** Every protocol event of the page session (enable its domain first). */
  on(listener: (method: string, params: any) => void): void;
  ev(expression: string): Promise<any>;
  /** Loads a fresh document and waits for `ready` (a JS expression) to be truthy. */
  open(url: string, ready: string, timeout?: number): Promise<void>;
  viewport(width: number, height: number, mobile?: boolean): Promise<void>;
  /** Disables animations and caret blink, waits for fonts: captures differ only when the UI does. */
  stabilize(): Promise<void>;
  screenshot(): Promise<Buffer>;
  clickAt(x: number, y: number): Promise<void>;
  close(): void;
};

export async function launchBrowser(chrome: string, profile: string): Promise<Browser> {
  const proc = Bun.spawn([chrome, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--hide-scrollbars", "--font-render-hinting=none", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "pipe" });
  const ws = await new Promise<string>((ok, fail) => {
    const timer = setTimeout(() => fail(new Error("Chrome did not start")), 15000);
    (async () => {
      let buffer = "";
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
        buffer += new TextDecoder().decode(chunk);
        const m = buffer.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) { clearTimeout(timer); ok(m[1]); return; }
      }
    })().catch(fail);
  });
  const socket = new WebSocket(ws);
  await new Promise<void>((ok, fail) => { socket.onopen = () => ok(); socket.onerror = () => fail(new Error("CDP failed")); });
  const consoleErrors: string[] = [];
  const listeners: ((method: string, params: any) => void)[] = [];
  let id = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  socket.onmessage = (event) => {
    const m = JSON.parse(String(event.data));
    if (m.method === "Runtime.consoleAPICalled" && m.params?.type === "error") consoleErrors.push(m.params.args.map((a: any) => a.value ?? a.description ?? "").join(" "));
    if (m.method) for (const listener of listeners) listener(m.method, m.params);
    if (m.method === "Runtime.exceptionThrown") consoleErrors.push(m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text ?? "exception");
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
  };
  const send = (method: string, params: object = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
    const n = ++id;
    // A wedged page never answers an awaitPromise evaluate; fail instead of hanging the run.
    const timer = setTimeout(() => { if (pending.delete(n)) reject(new Error(`CDP ${method} timed out`)); }, 30000);
    pending.set(n, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    socket.send(JSON.stringify({ id: n, method, params, sessionId }));
  });
  const { product } = await send("Browser.getVersion");
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const cmd = (method: string, params: object = {}) => send(method, params, sessionId);
  const ev = async (expression: string) => {
    const r = await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await cmd("Page.enable");
  await cmd("Runtime.enable");
  await cmd("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: "light" }] });
  return {
    version: product,
    consoleErrors,
    cmd,
    ev,
    on: (listener) => void listeners.push(listener),
    async open(url, ready, timeout = 20000) {
      // Through about:blank: a hash-only navigation would keep the previous checkpoint's document and state.
      await cmd("Page.navigate", { url: "about:blank" });
      await until(() => ev("location.href === 'about:blank'"), timeout, "blank page");
      await cmd("Page.navigate", { url });
      await until(() => ev(`document.readyState==='complete' && !!(${ready})`), timeout, ready);
    },
    async viewport(width, height, mobile = width < 600) {
      await cmd("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
      await Bun.sleep(60);
    },
    async stabilize() {
      await ev(`(async () => {
        if (!document.getElementById('cd-stable')) {
          const s = document.createElement('style'); s.id = 'cd-stable';
          s.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
          document.head.appendChild(s);
        }
        await document.fonts.ready;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`);
    },
    async screenshot() {
      const { data } = await cmd("Page.captureScreenshot", { format: "png" });
      return Buffer.from(data, "base64");
    },
    async clickAt(x, y) {
      await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    },
    close() { socket.close(); proc.kill(); },
  };
}

/**
 * JS expression listing visible viewer elements that overflow the viewport horizontally or clip their own text
 * (scrollWidth > clientWidth without an ellipsis or scroll container). Ignores iframe contents: prototypes own their layout.
 */
export const OVERFLOW_PROBE = `(() => {
  const out = [], vw = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > vw + 1) out.push({ sel: 'html', kind: 'page-scroll', by: document.documentElement.scrollWidth - vw });
  const name = (n) => n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\\s+/).join('.') : '');
  for (const n of document.querySelectorAll('body *')) {
    if (n.closest('iframe, .cv-canvas, svg, [data-overflow-ok]')) continue;
    const cs = getComputedStyle(n);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.position === 'fixed' && cs.opacity === '0') continue;
    const r = n.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (r.right > vw + 1 && r.left < vw) out.push({ sel: name(n), kind: 'off-right', by: Math.round(r.right - vw) });
    if (r.left < -1 && r.right > 0) out.push({ sel: name(n), kind: 'off-left', by: Math.round(-r.left) });
    const scrolls = /(auto|scroll)/.test(cs.overflowX), clips = cs.overflowX !== 'visible';
    if (clips && !scrolls && cs.textOverflow !== 'ellipsis' && n.scrollWidth > n.clientWidth + 1 && [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim()))
      out.push({ sel: name(n), kind: 'clipped-text', by: n.scrollWidth - n.clientWidth });
  }
  return out;
})()`;
