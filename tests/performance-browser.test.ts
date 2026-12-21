import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectId } from "../src/store";

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const cli = join(import.meta.dir, "../src/cli.ts");

async function until<T>(fn: () => T | Promise<T>, timeout = 15000): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (error) {
      if (!/Inspected target navigated or closed|Execution context was destroyed|Cannot find context/.test(String(error))) throw error;
    }
    await Bun.sleep(30);
  }
  throw new Error("Timed out waiting for browser state");
}

test.skipIf(!chrome)("browser: StackViewer keeps iframes alive across switches, uses overlay-free thumbs/grid, avoids comment storms, and Components shares vendor/CSS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-perf-browser-"));
  const root = join(dir, "project"), home = join(dir, "home"), profile = join(dir, "chrome");
  mkdirSync(root); mkdirSync(home);
  const put = (file: string, body: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), body);
  };
  expect(Bun.spawnSync([process.execPath, cli, "init", "--mode", "react", "--tailwind"], { cwd: root }).exitCode).toBe(0);
  put("design/components/ui/Badge.tsx", 'export default function Badge({ text = "Ready" }: { text?: string }) { return <span className="inline-block px-3 py-1 rounded bg-blue-600 text-white">{text}</span>; }\nexport function Preview() { return <div className="p-2"><Badge /></div>; }\n');
  for (let i = 0; i < 6; i++) {
    put(`design/components/ui/Tile${i}.tsx`, `export default function Tile${i}() { return <div className="p-3 bg-slate-100 rounded w-44">Tile ${i}</div>; }\nexport function Preview() { return <Tile${i} />; }\n`);
  }
  const stackPages = ["Original", "AltA", "AltB", "AltC", "AltD", "AltE"];
  for (const name of stackPages) {
    put(`design/pages/${name}.tsx`, `import { useState } from "react";\nimport Badge from "../components/ui/Badge";\nexport default function ${name}() { const [n, setN] = useState(0); return <main className="p-6 space-y-3"><h1 className="text-xl font-bold">${name}</h1><Badge text="${name}" /><button onClick={() => setN(n + 1)}>{n}</button></main>; }\n`);
  }
  put("design/flows/stack.json", JSON.stringify({
    title: "Stack Flow",
    frames: [{
      id: "main-stack",
      title: "Comparison",
      page: "design/pages/Original.tsx",
      originalPage: "design/pages/Original.tsx",
      x: 40, y: 40, w: 402, h: 700,
      stack: stackPages.map((name) => ({ page: `design/pages/${name}.tsx`, title: name })),
    }],
  }, null, 2));

  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], {
    env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" },
    stdout: "ignore",
    stderr: "pipe",
  });
  let browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
  try {
    const { port } = await until(() => existsSync(join(home, "daemon.json")) ? JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) : null);
    const base = `http://${projectId(root)}.localhost:${port}`;
    browser = Bun.spawn([chrome!, "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-extensions", "--no-first-run", "--window-size=1400,900", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "pipe" });
    const ws = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Chrome did not start")), 15000);
      (async () => {
        let buffer = "";
        for await (const chunk of browser!.stderr as ReadableStream<Uint8Array>) {
          buffer += new TextDecoder().decode(chunk);
          const m = buffer.match(/DevTools listening on (ws:\/\/\S+)/);
          if (m) { clearTimeout(timer); ok(m[1]); return; }
        }
      })().catch(fail);
    });
    socket = new WebSocket(ws);
    await new Promise<void>((ok, fail) => { socket!.onopen = () => ok(); socket!.onerror = () => fail(new Error("CDP failed")); });
    let id = 0;
    const requests: string[] = [];
    const errors: string[] = [];
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    socket.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.method === "Network.requestWillBeSent") requests.push(m.params.request.url);
      if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails?.text || "exception");
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
    };
    const send = (method: string, params: object = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, { resolve, reject });
      socket!.send(JSON.stringify({ id: n, method, params, sessionId }));
    });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cmd = (method: string, params = {}) => send(method, params, sessionId);
    const ev = async (expression: string) => {
      const r = await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description);
      return r.result.value;
    };
    await cmd("Page.enable");
    await cmd("Network.enable");
    await cmd("Runtime.enable");
    await cmd("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });

    await cmd("Page.navigate", { url: `${base}/#flow:stack` });
    await until(() => ev("!!document.querySelector('[data-frame=\"main-stack\"] iframe')?.contentDocument?.querySelector('h1')"));
    // Hidden full-page preview iframe must not eagerly load when landing on a flow route.
    expect(await ev("document.querySelector('#fr')?.getAttribute('src') || ''")).toBe("");

    const commentsBeforeStack = requests.filter((u) => u.includes("/__cd/comments")).length;
    await ev("document.querySelector('[data-frame=\"main-stack\"] [title=\"Open stack viewer\"]').click()");
    await until(() => ev("!!document.querySelector('.sv-overlay .sv-iframe[data-active=\"true\"]')?.contentDocument?.querySelector('h1')"));
    const initialPage = await ev("document.querySelector('.sv-overlay .sv-iframe[data-active=\"true\"]').dataset.page");
    expect(initialPage).toBe("design/pages/AltE.tsx");

    // Mark the initial stage iframe window so any remount loses __kept.
    await ev("document.querySelector('.sv-overlay .sv-iframe[data-page=\"design/pages/AltE.tsx\"]').contentWindow.__kept = 42");
    await ev("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))");
    await until(() => ev("document.querySelector('.sv-overlay .sv-iframe[data-active=\"true\"]')?.dataset.page === 'design/pages/AltD.tsx'"));
    await until(() => ev("!!document.querySelector('.sv-overlay .sv-iframe[data-page=\"design/pages/AltD.tsx\"]')?.contentDocument?.querySelector('h1')"));
    expect(await ev("document.querySelector('.sv-overlay .sv-iframe[data-page=\"design/pages/AltE.tsx\"]').contentWindow.__kept")).toBe(42);

    await ev("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))");
    await until(() => ev("document.querySelector('.sv-overlay .sv-iframe[data-active=\"true\"]')?.dataset.page === 'design/pages/AltE.tsx'"));
    expect(await ev("document.querySelector('.sv-overlay .sv-iframe[data-page=\"design/pages/AltE.tsx\"]').contentWindow.__kept")).toBe(42);

    // Hold O to show original, release O to return without remounting.
    await ev("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', bubbles: true }))");
    await until(() => ev("document.querySelector('.sv-overlay .sv-iframe[data-active=\"true\"]')?.dataset.page === 'design/pages/Original.tsx'"));
    await until(() => ev("!!document.querySelector('.sv-overlay .sv-iframe[data-page=\"design/pages/Original.tsx\"]')?.contentDocument?.querySelector('h1')"));
    await ev("window.dispatchEvent(new KeyboardEvent('keyup', { key: 'o', bubbles: true }))");
    await until(() => ev("document.querySelector('.sv-overlay .sv-iframe[data-active=\"true\"]')?.dataset.page === 'design/pages/AltE.tsx'"));
    expect(await ev("document.querySelector('.sv-overlay .sv-iframe[data-page=\"design/pages/AltE.tsx\"]').contentWindow.__kept")).toBe(42);

    // Wait for progressive dock thumbs to mount and verify they omit overlay.js.
    await until(() => ev("document.querySelectorAll('.sv-thumb iframe').length === 6"));
    await until(() => ev("[...document.querySelectorAll('.sv-thumb iframe')].every(f => f.contentDocument?.querySelector('h1'))"));
    const thumbHasOverlay = await ev("[...document.querySelectorAll('.sv-thumb iframe')].some(f => f.contentDocument?.querySelector('script[src*=\"overlay.js\"]'))");
    expect(thumbHasOverlay).toBe(false);
    expect(await ev("[...document.querySelectorAll('.sv-thumb iframe')].every(f => f.dataset.thumb === '1' && f.getAttribute('src').includes('?thumb=1'))")).toBe(true);

    // Toggle screen-size presets and bottom bar and confirm persistent stage iframe survived.
    await ev("document.querySelector('.sv-sizes [data-size=\"tablet\"]').click()");
    await until(() => ev("document.querySelector('.sv-overlay .sv-iframe[data-active=\"true\"]').style.width === '768px'"));
    await ev("document.querySelector('.sv-sizes [data-size=\"phone\"]').click()");
    await until(() => ev("document.querySelector('.sv-overlay .sv-iframe[data-active=\"true\"]').style.width === '402px'"));
    expect(await ev("document.querySelector('.sv-overlay .sv-iframe[data-page=\"design/pages/AltE.tsx\"]').contentWindow.__kept")).toBe(42);
    await ev("document.querySelector('.sv-mode button').click()");
    await until(() => ev("!document.querySelector('.sv-dock')"));
    await ev("document.querySelector('.sv-mode button').click()");
    await until(() => ev("!!document.querySelector('.sv-dock')"));
    expect(await ev("document.querySelector('.sv-overlay .sv-iframe[data-page=\"design/pages/AltE.tsx\"]').contentWindow.__kept")).toBe(42);

    // Stack iframes must not trigger a comment request storm.
    const commentsAfterStack = requests.filter((u) => u.includes("/__cd/comments")).length;
    expect(commentsAfterStack - commentsBeforeStack).toBeLessThanOrEqual(1);

    // Open Components space: previews load with shared vendor + Tailwind CSS and auto-fit.
    await ev("document.querySelector('#components-open').click()");
    await until(() => ev("location.hash === '#components' && !!document.querySelector('#cmp [data-file=\"design/components/ui/Badge.tsx\"] iframe')?.contentDocument?.querySelector('span[data-cd-id]')"));
    await until(() => ev("(() => { const f = document.querySelector('#cmp [data-file=\"design/components/ui/Tile0.tsx\"] iframe'); return f && f.offsetWidth > 0 && f.offsetWidth !== 320; })()"));
    const cmpShared = await ev(`(() => {
      const frames = [...document.querySelectorAll('#cmp iframe[src]')];
      const vendors = new Set(), css = new Set();
      for (const f of frames) {
        const html = f.contentDocument?.head?.innerHTML || '';
        const v = html.match(/\\/__cd\\/react\\/vendor\\/[a-f0-9]+\\//)?.[0];
        const c = html.match(/\\/__cd\\/react\\/css\\/[a-f0-9]+-tailwind\\.css/)?.[0];
        if (v) vendors.add(v);
        if (c) css.add(c);
      }
      return { count: frames.length, vendors: vendors.size, css: css.size };
    })()`);
    expect(cmpShared.count).toBeGreaterThanOrEqual(2);
    expect(cmpShared.vendors).toBe(1);
    expect(cmpShared.css).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    try { socket?.close(); } catch {}
    browser?.kill();
    daemon.kill();
    await daemon.exited.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);
