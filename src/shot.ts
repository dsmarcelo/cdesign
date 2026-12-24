// Screenshots of a page or one element for coding agents: headless Chrome driven over the DevTools protocol (no dependency).
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { runSteps, type ActResult, type Step } from "./act";
import { pageIssues, type IssueElement } from "./page-checks";
import { REVIEW_CAPTURE_HEADER, reviewResource } from "./review-capture";

export type ShotOpts = {
  url: string;
  selector?: string; // CSS selector; absent = the page
  width: number; // viewport width in CSS px
  height?: number; // viewport height in CSS px (default 900); page shots still cover the page below it
  theme?: "light" | "dark";
  format: "webp" | "jpeg" | "png";
  maxEdge: number; // longest side of the image in px (Claude downsizes anything above ~1568)
  maxHeight: number; // page shots taller than this (CSS px) are cropped from the top; 0 = never crop
  y: number; // page shots: start this many CSS px from the top
  captureReview?: { height: number; inspect: string; inspectOnly?: boolean; token: string };
  comparison?: { label: string; width: number; shot: ShotResult }[];
  validate?: boolean;
  /** For a `#state` URL: report when it renders exactly like the page without it. */
  stateCheck?: boolean;
  /** Only the findings are wanted: no image, unless comparing a state needs one. */
  findingsOnly?: boolean;
  /** Clicks and typing to do before the capture, which then shows the viewport as it ended. */
  steps?: Step[];
  /** Stops the capture: Chrome is killed and its profile removed. */
  signal?: AbortSignal;
  /** Hard limit in ms for the whole capture, Chrome start included. */
  deadline?: number;
  responsive?: boolean; // one image with mobile, tablet (portrait) and desktop side by side; `width` is ignored
};
/** Device viewports for `responsive` shots: iPhone-size phone, tablet in portrait, desktop. */
export const RESPONSIVE_SIZES = [
  { label: "Mobile (iPhone)", width: 390, height: 844 },
  { label: "Tablet (portrait)", width: 768, height: 1024 },
  { label: "Desktop", width: 1280, height: 800 },
] as const;
export type ShotResult = { data: Buffer; mime: string; width: number; height: number; note: string; cssWidth?: number; cssHeight?: number; review?: unknown; issues?: string[]; elements?: IssueElement[]; dom?: string; act?: ActResult };

/** Read lazily so a test or caller can set CDESIGN_CHROME after this module loads. */
const candidates = () => [
  process.env.CDESIGN_CHROME,
  "google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "microsoft-edge",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean) as string[];

export function findBrowser(): string | null {
  for (const c of candidates()) {
    const p = c.includes("/") || c.includes("\\") ? (existsSync(c) ? c : null) : Bun.which(c, { PATH: process.env.PATH ?? "" });
    if (p) return p;
  }
  return null;
}

function findChrome() {
  const found = findBrowser();
  if (found) return found;
  throw new Error("Chrome/Chromium not found. Install Google Chrome or Chromium, or set CDESIGN_CHROME to its executable.");
}

export const IGNORED_STATE = "State looks ignored";
export const ignoredState = (hash: string) => `${IGNORED_STATE}: ${hash} renders exactly like the page without it. If it should open something, read location.hash on load.`;

export const screenshot = (o: ShotOpts) => launch(o, (ws, stop) => capture(ws, o, stop));

export type SharedChrome = ReturnType<typeof sharedChrome>;

/**
 * One Chrome for many trusted captures, started by the first one. Each capture gets its own browser context, so storage
 * never leaks between them, and its own `deadline`. If Chrome dies, the next capture starts another.
 */
export function sharedChrome(tabs = Math.max(3, Math.min(6, Math.floor(availableParallelism() / 2)))) {
  type Browser = Awaited<ReturnType<typeof connect>>;
  let current: { browser: Promise<Browser>; stop: () => Promise<unknown> } | undefined, closed = false, free = tabs;
  const queue: (() => void)[] = [];
  const start = () => {
    const ready = Promise.withResolvers<Browser>(), end = Promise.withResolvers<void>();
    const life = launch({}, async (ws) => {
      const browser = await connect(ws);
      browser.lost.then(() => { if (current === mine) current = undefined; end.resolve(); });
      ready.resolve(browser);
      try { await end.promise; } finally { browser.close(); }
    });
    const mine = { browser: ready.promise, stop: () => { end.resolve(); return life.catch(() => {}); } };
    life.catch((e) => { if (current === mine) current = undefined; ready.reject(e); });
    ready.promise.catch(() => {});
    return mine;
  };
  return {
    async shoot(o: ShotOpts & { deadline: number }): Promise<ShotResult> {
      if (free > 0) free--; else await new Promise<void>((ok) => queue.push(ok));
      let timer: Timer | undefined;
      try {
        if (closed) throw new Error("The capture was stopped.");
        const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(`The capture did not finish within ${Math.round(o.deadline / 1000)}s.`)), o.deadline); });
        late.catch(() => {});
        const browser = await Promise.race([late, (current ??= start()).browser]);
        const { browserContextId } = await Promise.race([late, browser.send("Target.createBrowserContext")]);
        try { return await Promise.race([late, browser.shoot(o, o.captureReview?.height ?? o.height ?? 900, browserContextId)]); }
        finally { browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}); }
      } finally {
        clearTimeout(timer);
        const next = queue.shift();
        if (next) next(); else free++;
      }
    },
    async close() { closed = true; await current?.stop(); },
  };
}

export type RenderTarget = { url: string; width: number; height: number };
export type RenderOutcome = { issues: string[]; elements: IssueElement[]; error?: string };

/** Renders many pages in one Chrome, a few tabs at a time; one page that fails or hangs never stops the others. */
export function renderPages(targets: RenderTarget[], tabs = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)))): Promise<RenderOutcome[]> {
  return launch({}, async (ws, stop) => {
    const browser = await connect(ws, stop);
    const out: RenderOutcome[] = [];
    let next = 0;
    const work = async () => {
      while (next < targets.length) {
        const i = next++, t = targets[i];
        const o: ShotOpts = { url: t.url, width: t.width, format: "jpeg", maxEdge: 800, maxHeight: t.height, y: 0, validate: true, stateCheck: true, findingsOnly: true };
        let timer: Timer | undefined;
        const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("The page did not finish rendering within 45s.")), 45_000); });
        try {
          const shot = await Promise.race([browser.shoot(o, t.height), late]);
          out[i] = { issues: shot.issues ?? [], elements: shot.elements ?? [] };
        } catch (e) { out[i] = { issues: [], elements: [], error: (e as Error).message }; }
        finally { clearTimeout(timer); }
      }
    };
    try { await Promise.all(Array.from({ length: Math.min(tabs, targets.length) }, work)); }
    finally { browser.close(); }
    return out;
  });
}

/** Stands in for a page that did not render, so the sheet keeps its place and says why. */
function failedTile({ width, height }: RenderTarget, message: string): ShotResult {
  const text = message.split("\n")[0].slice(0, 400).match(/.{1,40}/g)!.map((line, i) => `<tspan x="24" y="${60 + i * 26}">${line.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</tspan>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#fee2e2"/><text font-family="sans-serif" font-size="18" fill="#991b1b">${text}</text></svg>`;
  return { data: Buffer.from(svg), mime: "image/svg+xml", width, height, note: "", cssWidth: width, cssHeight: height };
}

export type SheetItem = RenderTarget & { label: string };
export type Sheet = { shot: ShotResult; items: (SheetItem & RenderOutcome)[] };

/** Numbered contact sheets of many screens: six phones or four wider screens each, so every one stays readable. */
export function contactSheets(items: SheetItem[], theme?: "light" | "dark"): Promise<Sheet[]> {
  return launch({}, async (ws, stop) => {
    const browser = await connect(ws, stop);
    try {
      const shots: { shot: ShotResult; outcome: RenderOutcome }[] = [];
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
        while (next < items.length) {
          const i = next++, t = items[i];
          try {
            const shot = await browser.shoot({ url: t.url, width: t.width, theme, format: "png", maxEdge: Infinity, maxHeight: t.height, y: 0, validate: true, stateCheck: true }, t.height);
            shots[i] = { shot: { ...shot, note: "" }, outcome: { issues: shot.issues ?? [], elements: shot.elements ?? [] } };
          } catch (e) { shots[i] = { shot: failedTile(t, (e as Error).message), outcome: { issues: [], elements: [], error: (e as Error).message } }; }
        }
      }));
      const sheets: Sheet[] = [];
      const all = items.map((item, i) => ({ ...item, ...shots[i].outcome, shot: shots[i].shot, n: i + 1 }));
      for (const phones of [true, false]) {
        const group = all.filter((x) => x.width <= 500 === phones), per = phones ? 6 : 4;
        for (let i = 0; i < group.length; i += per) {
          const part = group.slice(i, i + per);
          const shot = await compose(browser.send, part.map((x) => ({ label: `${x.n}. ${x.label}`, width: x.width, shot: x.shot })), { format: "webp", maxEdge: 1568 }, phones ? 3 : 2);
          sheets.push({ shot, items: part.map(({ shot: _, n, ...x }) => ({ ...x, label: `${n}. ${x.label}` })) });
        }
      }
      return sheets;
    } finally { browser.close(); }
  });
}

/** Chromes running now. A process that exits mid-capture never reaches the cleanup in `launch`, so its exit does it. */
const running = new Map<string, ReturnType<typeof Bun.spawn>>();
process.on("exit", () => {
  for (const proc of running.values()) try { proc.kill("SIGKILL"); } catch { /* gone */ }
  // helper processes need a moment to go, and can recreate parts of the profile until then
  for (let i = 0; i < 5 && [...running.keys()].some((dir) => existsSync(dir)); i++) {
    Bun.sleepSync(60);
    for (const dir of running.keys()) try { rmSync(dir, { recursive: true, force: true }); } catch { /* chrome may still hold files */ }
  }
});

/** Runs `use` against a throwaway headless Chrome, which is always killed and its profile removed. */
async function launch<T>(o: { signal?: AbortSignal; deadline?: number }, use: (ws: string, stop?: AbortSignal) => Promise<T>): Promise<T> {
  o.signal?.throwIfAborted();
  const stops = [...(o.signal ? [o.signal] : []), ...(o.deadline ? [AbortSignal.timeout(o.deadline)] : [])];
  const stop = stops.length ? AbortSignal.any(stops) : undefined;
  /** Rejects when the capture is stopped, so a page or Chrome that never answers cannot hold the caller. */
  const stopped = new Promise<never>((_, fail) => {
    if (!stop) return;
    const reject = () => fail(stop.reason instanceof DOMException && stop.reason.name === "TimeoutError"
      ? new Error(`The capture did not finish within ${Math.round(o.deadline! / 1000)}s.`) : stop.reason ?? new Error("The capture was stopped."));
    if (stop.aborted) reject(); else stop.addEventListener("abort", reject, { once: true });
  });
  stopped.catch(() => {});
  /** Resolve Chrome first: a missing browser must not leave a profile behind. */
  const chromePath = findChrome();
  const dir = mkdtempSync(join(tmpdir(), "cdesign-chrome-"));
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(
      [chromePath, "--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--disable-extensions",
        // several tabs render at once: hidden ones must keep their timers and frames
        "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
        "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"],
      { stdout: "ignore", stderr: "pipe", stdin: "ignore" },
    );
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  running.set(dir, proc);
  try {
    const ws = await Promise.race([stopped, new Promise<string>((ok, fail) => {
      const t = setTimeout(() => fail(new Error("Chrome did not start within 15s")), 15000);
      proc.exited.then(() => fail(new Error("Chrome exited before it was ready")));
      (async () => {
        let seen = "";
        for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
          seen += new TextDecoder().decode(chunk);
          const m = seen.match(/DevTools listening on (ws:\/\/\S+)/);
          if (m) { clearTimeout(t); ok(m[1]); seen = ""; }
          seen = seen.slice(-2000);
        }
      })().catch(() => {});
    })]);
    return await Promise.race([stopped, use(ws, stop)]);
  } finally {
    try { proc.kill(); } catch { /* gone */ }
    await Promise.race([proc.exited, Bun.sleep(2000)]);
    if (proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill("SIGKILL"); } catch { /* gone */ }
      await Promise.race([proc.exited, Bun.sleep(2000)]);
    }
    // Chrome's helper processes can still write for a moment after the browser exits and recreate parts of the
    // profile, so remove it with retries, then once more shortly after.
    const sweep = () => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* chrome may still hold files */ } };
    sweep();
    await Bun.sleep(300);
    sweep();
    running.delete(dir);
  }
}

/** One DevTools connection, able to load and capture pages in their own tabs. */
async function connect(wsUrl: string, stop?: AbortSignal) {
  const sock = new WebSocket(wsUrl);
  // A stopped capture closes the connection, which fails every pending command so this function settles too.
  const onStop = () => sock.close();
  stop?.addEventListener("abort", onStop, { once: true });
  await new Promise<void>((ok, fail) => { sock.onopen = () => ok(); sock.onerror = () => fail(new Error("cannot connect to Chrome")); });
  let n = 0;
  const waiting = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  const lost = Promise.withResolvers<void>();
  sock.onclose = () => {
    lost.resolve();
    for (const w of waiting.values()) w.fail(new Error("The connection to Chrome closed."));
    waiting.clear();
  };
  const events: ((m: any) => void)[] = [];
  sock.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w?.fail(new Error(m.error.message)); else w?.ok(m.result);
    } else events.forEach((f) => f(m));
  };
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((ok, fail) => {
      if (sock.readyState !== WebSocket.OPEN) return fail(new Error("The connection to Chrome closed."));
      const id = ++n; waiting.set(id, { ok, fail }); sock.send(JSON.stringify({ id, method, params, sessionId }));
    });
  const until = (method: string, ms: number, id: string) => new Promise<void>((ok) => {
    const done = () => { clearTimeout(t); events.splice(events.indexOf(listener), 1); ok(); };
    const listener = (m: any) => { if (m.method === method && m.sessionId === id) done(); };
    const t = setTimeout(done, ms);
    events.push(listener);
  });

  // One page load + capture at a given viewport, in its own tab.
  const load = async (o: ShotOpts, height: number, browserContextId?: string): Promise<ShotResult> => {
    const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cmd = (method: string, params: object = {}) => send(method, params, sessionId);
    const ev = async (expression: string) => {
      const r = await cmd("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "page script failed");
      return r.result.value;
    };

    await cmd("Page.enable");
    await cmd("Emulation.setFocusEmulationEnabled", { enabled: true });
    const issues: string[] = [];
    let elements: IssueElement[] = [];
    if (o.validate) {
      events.push((m) => {
        if (m.sessionId === sessionId && m.method === "Runtime.exceptionThrown" && issues.length < 5)
          issues.push("Runtime error: " + String(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text).slice(0, 200));
      });
      await cmd("Runtime.enable");
    }
    let responseStatus = 0;
    const inFlight = new Set<string>();
    let networkChange = Date.now();
    if (o.captureReview) {
      await cmd("Network.enable");
      await cmd("Network.setCacheDisabled", { cacheDisabled: true });
      await cmd("Network.setBypassServiceWorker", { bypass: true });
      events.push((m) => {
        if (m.sessionId !== sessionId) return;
        if (m.method === "Network.responseReceived" && m.params.type === "Document") responseStatus = m.params.response.status;
        if (m.method === "Network.requestWillBeSent") {
          inFlight.add(m.params.requestId);
          networkChange = Date.now();
        } else if (m.method === "Network.loadingFinished" || m.method === "Network.loadingFailed") {
          inFlight.delete(m.params.requestId);
          networkChange = Date.now();
        }
      });
      await cmd("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      events.push((m) => {
        if (m.method !== "Fetch.requestPaused" || m.sessionId !== sessionId) return;
        const { request, requestId } = m.params;
        const target = new URL(request.url);
        let path: string | undefined;
        try { path = decodeURIComponent(target.pathname); } catch { /* Malformed paths are not review resources. */ }
        const allowed = path && target.origin === new URL(o.url).origin && reviewResource(path, request.method);
        const headers = Object.entries(request.headers as Record<string, string>)
          .filter(([name]) => name.toLowerCase() !== REVIEW_CAPTURE_HEADER)
          .map(([name, value]) => ({ name, value }));
        headers.push({ name: REVIEW_CAPTURE_HEADER, value: o.captureReview!.token });
        void (allowed ? cmd("Fetch.continueRequest", { requestId, headers })
          : cmd("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })).catch(() => {});
      });
    }
    await cmd("Emulation.setDeviceMetricsOverride", { width: o.width, height, deviceScaleFactor: 1, mobile: !o.captureReview && o.width <= 500 });
    if (o.theme) await cmd("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: o.theme }] });
    const loaded = until("Page.loadEventFired", 12000, sessionId);
    const nav = await cmd("Page.navigate", { url: o.url });
    if (nav.errorText) throw new Error(`could not load ${o.url}: ${nav.errorText}`);
    await loaded;
    if (o.captureReview) {
      if ((await ev("location.pathname")) !== new URL(o.url).pathname)
        throw new Error("Preview redirected during capture");
      if (nav.isDownload) throw new Error("Preview downloaded instead of rendering");
      if (responseStatus >= 400) throw new Error(`Preview returned HTTP ${responseStatus}.`);
    }
    if (o.theme) await ev(`document.documentElement.setAttribute("data-theme", ${JSON.stringify(o.theme)})`);
    await ev(`new Promise((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        if (window.__cdReady !== false) return resolve();
        if (Date.now() - start > 15000) return reject(new Error('React preview did not become ready'));
        setTimeout(check, 25);
      }; check();
    })`);
    const previewError = await ev(`document.getElementById('__cd-error')?.textContent`);
    if (previewError) throw new Error(previewError);
    // fonts and images settle, then two frames so layout/transitions are done
    await ev(`Promise.race([new Promise(r => setTimeout(r, 2000)), Promise.all([document.fonts.ready, ...[...document.images].map(i => i.decode().catch(() => {}))])]).then(() => new Promise(r => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 150)))`);
    if (o.captureReview) {
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline && (inFlight.size || Date.now() - networkChange < 120)) await Bun.sleep(30);
      if (inFlight.size) throw new Error("Preview requests did not finish before review evidence could be verified.");
    }

    let act: ActResult | undefined;
    if (o.steps) {
      // an open alert() would hold every command after it
      events.push((m) => { if (m.sessionId === sessionId && m.method === "Page.javascriptDialogOpening") void cmd("Page.handleJavaScriptDialog", { accept: true }).catch(() => {}); });
      act = await runSteps(o.steps, cmd, ev);
    }

    let x = 0, y = 0, w: number, h: number, note = "";
    if (o.validate) {
      const found = await ev(`(${pageIssues.toString()})(document)`) as ReturnType<typeof pageIssues>;
      issues.push(...found.issues);
      elements = found.elements;
    }
    const dom = o.stateCheck ? await ev("document.body.innerHTML") as string : undefined;
    if (o.findingsOnly) {
      send("Target.closeTarget", { targetId }).catch(() => {});
      return { data: Buffer.alloc(0), mime: `image/${o.format}`, width: o.width, height, note: "", issues, elements, dom };
    }
    const review = o.captureReview ? await ev(o.captureReview.inspect) : undefined;
    if (o.captureReview?.inspectOnly) return { data: Buffer.alloc(0), mime: `image/${o.format}`, width: o.width, height, note: "", review, issues, elements };
    if (o.steps) { w = o.width; h = height; y = await ev("scrollY"); }
    else if (o.captureReview) { w = o.width; h = height; }
    else if (o.selector) {
      const r = await ev(`(() => {
        const el = document.querySelector(${JSON.stringify(o.selector)});
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { x: b.left + scrollX, y: b.top + scrollY, w: b.width, h: b.height };
      })()`);
      if (!r) throw new Error(`no element matches ${o.selector}`);
      if (r.w < 1 || r.h < 1) throw new Error(`element ${o.selector} has no size (hidden or empty)`);
      ({ x, y, w, h } = r);
    } else {
      const total = await ev(`Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)`);
      y = Math.min(o.y, Math.max(0, total - 1));
      w = o.width;
      h = total - y;
      if (o.maxHeight && h > o.maxHeight) {
        note = `page is ${Math.round(total)}px tall; showing ${Math.round(y)}-${Math.round(y + o.maxHeight)}px (use --y, --full or a selector for the rest)`;
        h = o.maxHeight;
      }
    }
    // small elements are rendered at 2x so they stay sharp; large ones at 1x, downscaled so the longest side stays under maxEdge
    const scale = Math.min(Math.max(w, h) <= 600 ? 2 : 1, o.maxEdge / Math.max(w, h));
    const params: Record<string, unknown> = {
      format: o.format,
      captureBeyondViewport: true,
      clip: { x, y, width: w, height: h, scale },
    };
    if (o.format !== "png") params.quality = 80;
    const { data } = await cmd("Page.captureScreenshot", params);
    if (scale < 1 && !note) note = `scaled to ${Math.round(scale * 100)}% to fit ${o.maxEdge}px`;
    send("Target.closeTarget", { targetId }).catch(() => {});
    return { data: Buffer.from(data, "base64"), mime: `image/${o.format}`, width: Math.round(w * scale), height: Math.round(h * scale), note, cssWidth: w, cssHeight: h, review, issues, elements, dom, act };
  };

  /** Pages without their state, kept so several states of one page load it once. */
  const plain = new Map<string, Promise<ShotResult | null>>();
  const shoot = async (o: ShotOpts, height: number, context?: string): Promise<ShotResult> => {
    const shot = await load(o, height, context);
    const [url, hash] = [o.url.split("#")[0], new URL(o.url).hash];
    if (!o.stateCheck || hash.length < 2) return shot;
    const without = (findingsOnly?: boolean) => {
      const key = JSON.stringify([url, o.width, height, o.theme, o.selector, o.format, findingsOnly, context]);
      if (!plain.has(key)) plain.set(key, load({ ...o, url, validate: false, findingsOnly }, height, context).catch(() => null)); // e.g. the selector exists only in the state
      return plain.get(key)!;
    };
    // both must match: a CSS :target changes only the pixels, and content below the crop only the document
    let base = await without(o.findingsOnly), image: ShotResult | null = shot;
    if (base?.dom !== shot.dom) return shot;
    if (o.findingsOnly) [base, image] = await Promise.all([without(), load({ ...o, validate: false, findingsOnly: false }, height, context)]);
    if (base && image && base.data.equals(image.data)) {
      shot.issues?.push(ignoredState(hash));
      if (!o.validate) shot.note = [shot.note, ignoredState(hash)].filter(Boolean).join("\n");
    }
    return shot;
  };
  return { send, shoot, lost: lost.promise, close: () => { stop?.removeEventListener("abort", onStop); sock.close(); } };
}

async function capture(wsUrl: string, o: ShotOpts, stop?: AbortSignal): Promise<ShotResult> {
  const { send, shoot, close } = await connect(wsUrl, stop);

  try {
    if (o.comparison) return await compose(send, o.comparison, o);
    if (!o.responsive) return await shoot(o, o.captureReview?.height ?? o.height ?? 900);
    // Capture each device at its natural size (lossless, never downscaled), then compose one labelled image.
    const parts: { label: string; width: number; shot: ShotResult }[] = [];
    for (const d of RESPONSIVE_SIZES)
      parts.push({ label: d.label, width: d.width, shot: await shoot({ ...o, width: d.width, format: "png", maxEdge: Infinity }, d.height) });
    return await compose(send, parts, o);
  } finally { close(); }
}

type Send = (method: string, params?: object, sessionId?: string) => Promise<any>;

/** Lay the device shots side by side (top aligned, labelled) on a canvas inside Chrome and export one image. */
async function compose(send: Send, parts: { label: string; width: number; shot: ShotResult }[], o: Pick<ShotOpts, "format" | "maxEdge">, maxCols = 3): Promise<ShotResult> {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const items = parts.map((p) => ({ label: `${p.label} ${p.width}px`, src: `data:${p.shot.mime};base64,${p.shot.data.toString("base64")}`, w: p.shot.cssWidth, h: p.shot.cssHeight }));
  const r = await send("Runtime.evaluate", {
    expression: `(async () => {
      const items = ${JSON.stringify(items)}, gap = 40, pad = 24, maxEdge = ${o.maxEdge}, mime = ${JSON.stringify(`image/${o.format}`)};
      const imgs = await Promise.all(items.map((it) => new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => fail(new Error('compose failed')); i.src = it.src; })));
      const cols = Math.min(${maxCols}, items.length), rows = Math.ceil(items.length / cols);
      const widths = Array.from({length:cols}, (_, i) => Math.max(...items.filter((_, k) => k % cols === i).map(it => it.w)));
      const rowHeight = Math.max(...items.map(it => it.h));
      const W = pad * 2 + gap * (cols - 1) + widths.reduce((sum,w) => sum + w, 0);
      const s = Math.min(1, maxEdge / W, (maxEdge - 34 * rows) / (2 * pad + rows * rowHeight + gap * (rows - 1))), f = 1 / s;
      const H = 2 * pad + rows * (rowHeight + 34 * f) + gap * (rows - 1);
      const c = document.createElement('canvas'); c.width = Math.round(W * s); c.height = Math.round(H * s);
      const g = c.getContext('2d'); g.scale(s, s); g.imageSmoothingQuality = 'high';
      g.fillStyle = '#e5e7eb'; g.fillRect(0, 0, W, H);
      g.font = 'bold ' + 15 * f + 'px sans-serif'; g.textBaseline = 'alphabetic';
      let x = pad;
      items.forEach((it, k) => {
        const col = k % cols;
        if (!col) x = pad;
        const y = pad + Math.floor(k / cols) * (rowHeight + 34 * f + gap) + 34 * f;
        g.fillStyle = '#374151'; g.fillText(it.label, x, y - 12 * f, widths[col]);
        g.drawImage(imgs[k], x, y, it.w, it.h);
        g.strokeStyle = '#9ca3af'; g.lineWidth = f; g.strokeRect(x - f / 2, y - f / 2, it.w + f, it.h + f);
        x += widths[col] + gap;
      });
      return { url: c.toDataURL(mime, 0.8), w: c.width, h: c.height };
    })()`,
    awaitPromise: true, returnByValue: true,
  }, sessionId);
  send("Target.closeTarget", { targetId }).catch(() => {});
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "could not compose the responsive image");
  const { url, w, h } = r.result.value as { url: string; w: number; h: number };
  const notes = parts.filter((p) => p.shot.note).map((p) => `${p.label}: ${p.shot.note}`);
  const note = `${parts.map((p) => `${p.label.split(" ")[0].toLowerCase()} ${p.width}px`).join(", ")}, left to right${notes.length ? `\n${notes.join("\n")}` : ""}`;
  return { data: Buffer.from(url.slice(url.indexOf(",") + 1), "base64"), mime: `image/${o.format}`, width: w, height: h, note };
}
