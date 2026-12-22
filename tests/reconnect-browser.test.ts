import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectId } from "../src/store";

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const cli = join(import.meta.dir, "../src/cli.ts");
const fixture = join(import.meta.dir, "fixtures/fake-codex.ts");

async function until<T>(fn: () => T | Promise<T>, what: string, timeout = 20000): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await Promise.resolve().then(fn).catch(() => null); // a reload drops the page mid-poll
    if (value) return value as NonNullable<T>;
    await Bun.sleep(50);
  }
  throw new Error("Timed out waiting for " + what);
}

/** A TCP relay in front of the daemon: cutting it drops every stream while the daemon (same instance) lives on. */
function relay() {
  type S = { peer?: any; queue: Uint8Array[]; out: Uint8Array[]; upOut?: Uint8Array[]; endAfterDrain: boolean; upEnd: boolean; events: boolean };
  const clients = new Set<any>();
  const state = { target: 0, down: false };
  const sendBuf = (sock: any, out: Uint8Array[], data: Uint8Array) => {
    if (!data.length) return;
    if (out.length) { out.push(new Uint8Array(data)); return; }
    const n = sock.write(data);
    if (n < data.length) out.push(new Uint8Array(data.subarray(n)));
  };
  const drainBuf = (sock: any, out: Uint8Array[], endAfterDrain: boolean) => {
    while (out.length) {
      const n = sock.write(out[0]);
      if (n < out[0].length) { out[0] = out[0].subarray(n); return; }
      out.shift();
    }
    if (endAfterDrain) sock.end();
  };
  const server = Bun.listen<S>({
    hostname: "127.0.0.1", port: 0,
    socket: {
      open(client) {
        client.data = { queue: [], out: [], endAfterDrain: false, upEnd: false, events: false };
        if (state.down) return void client.end();
        clients.add(client);
        const upOut: Uint8Array[] = [];
        Bun.connect({ hostname: "127.0.0.1", port: state.target, socket: {
          open(up) {
            client.data.peer = up;
            client.data.upOut = upOut;
            for (const b of client.data.queue.splice(0)) sendBuf(up, upOut, b);
          },
          data(_, b) { sendBuf(client, client.data.out, b); },
          drain(up) { drainBuf(up, upOut, client.data.upEnd); },
          close() { if (client.data.out.length) client.data.endAfterDrain = true; else client.end(); },
          error() { client.end(); },
        } }).catch(() => client.end());
      },
      data(client, b) {
        const head = new TextDecoder().decode(b.subarray(0, 40));
        if (/^(GET|POST) /.test(head)) client.data.events = head.startsWith("GET /__cd/events?");
        if (client.data.peer && client.data.upOut) sendBuf(client.data.peer, client.data.upOut, b); else client.data.queue.push(new Uint8Array(b));
      },
      drain(client) { drainBuf(client, client.data.out, client.data.endAfterDrain); },
      close(client) {
        clients.delete(client);
        if (client.data.upOut?.length) client.data.upEnd = true;
        else client.data.peer?.end();
      },
    },
  });
  return {
    state, port: server.port,
    streams: () => [...clients].filter((c) => c.data.events).length,
    cut() { state.down = true; for (const c of [...clients]) { c.data.peer?.end(); c.end(); clients.delete(c); } },
    heal() { state.down = false; },
    stop() { server.stop(true); },
  };
}

test.skipIf(!chrome)("browser: an outage and a daemon restart keep drafts, picks, camera and pending layouts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-reconnect-"));
  const root = join(dir, "project"), home = join(dir, "home"), bin = join(dir, "bin"), profile = join(dir, "chrome");
  for (const d of [root, home, bin]) mkdirSync(d);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`); chmodSync(join(bin, "codex"), 0o755);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n"); chmodSync(join(bin, "claude"), 0o755); // Claude unusable: new chats would prefer it over the fake Codex
  expect(Bun.spawnSync([process.execPath, cli, "init"], { cwd: root }).exitCode).toBe(0);
  const put = (f: string, s: string) => { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), s); };
  put("design/pages/Home.tsx", 'export default function Home(){return <main><button style={{width:300,height:200}}>Action</button></main>}');
  put("design/pages/Second.tsx", "export default function Second(){return <main>Second</main>}");
  put("design/flows/main.json", JSON.stringify({ title: "Main", frames: [
    { id: "home", page: "design/pages/Home.tsx", x: 0, y: 0, w: 402, h: 874 },
    { id: "second", page: "design/pages/Second.tsx", x: 482, y: 0, w: 402, h: 874 },
  ] }));
  const flowX = () => JSON.parse(readFileSync(join(root, "design/flows/main.json"), "utf8")).frames[1].x as number;

  const link = relay();
  let daemon: ReturnType<typeof Bun.spawn> | undefined, browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
  const start = async () => {
    rmSync(join(home, "daemon.json"), { force: true });
    daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "ignore" });
    link.state.target = (await until(() => existsSync(join(home, "daemon.json")) && JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")), "daemon")).port;
  };
  const kill = async () => { daemon!.kill("SIGKILL"); await daemon!.exited; };
  try {
    await start();
    browser = Bun.spawn([chrome!, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--window-size=1400,900", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "pipe" });
    const ws = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Chrome did not start")), 30000);
      (async () => { let buffer = ""; for await (const chunk of browser!.stderr as ReadableStream<Uint8Array>) { buffer += new TextDecoder().decode(chunk); const m = buffer.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(timer); ok(m[1]); return; } } })().catch(fail);
    });
    socket = new WebSocket(ws);
    await new Promise<void>((ok, fail) => { socket!.onopen = () => ok(); socket!.onerror = () => fail(new Error("CDP failed")); });
    let id = 0;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    socket.onmessage = (e) => { const m = JSON.parse(String(e.data)); const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); } };
    const send = (method: string, params: object = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => { const n = ++id; pending.set(n, { resolve, reject }); socket!.send(JSON.stringify({ id: n, method, params, sessionId })); });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cmd = (method: string, params = {}) => send(method, params, sessionId);
    const ev = async (expression: string) => { const r = await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
    const mouse = async (from: { x: number; y: number }, dx = 0) => {
      await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
      for (let i = 1; dx && i <= 5; i++) await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x + (dx * i) / 5, y: from.y, button: "left", buttons: 1 });
      await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: from.x + dx, y: from.y, button: "left", clickCount: 1 });
    };
    const drag = async (dx: number) => mouse(await ev("(() => { const r = document.querySelector('.frame[data-frame=second] .frame-label').getBoundingClientRect(); return { x: r.left + 8, y: r.top + r.height / 2 }; })()"), dx);
    const pickHome = async () => { await until(() => ev("!!document.querySelector('.frame[data-frame=home] iframe')?.contentDocument?.querySelector('button')"), "preview"); await Bun.sleep(400); await mouse(await ev("(() => { const f = document.querySelector('.frame[data-frame=home] iframe'), r = f.getBoundingClientRect(), s = r.width / f.offsetWidth, b = f.contentDocument.querySelector('button').getBoundingClientRect(); return { x: r.left + (b.left + b.width / 2) * s, y: r.top + (b.top + b.height / 2) * s }; })()")); };
    const draft = () => ev("document.querySelector('#chat textarea')?.value");
    const type = (text: string) => ev(`{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,${JSON.stringify(text)});t.dispatchEvent(new Event('input', {bubbles: true}))}`);
    const picked = () => ev("fetch('/__cd/page').then(r => r.json()).then(j => j.selection?.tag ?? null)");
    const camera = () => ev("document.querySelector('.cv-canvas').style.transform + document.querySelector('.cv-canvas').parentElement.style.translate");
    const ready = () => until(() => ev("document.readyState === 'complete' && !!document.querySelector('.frame[data-frame=second]') && document.querySelector('.cc-pick-name')?.textContent.startsWith('Codex') && !document.querySelector('.conn-status')"), "viewer");
    const indicator = () => ev("[...document.querySelectorAll('.conn-status')].map(e => e.textContent)");

    await cmd("Page.navigate", { url: `http://${projectId(root)}.localhost:${link.port}/#flow:main` });
    await ready();
    await until(() => ev("!!document.querySelector('.frame[data-frame=home] iframe')?.contentDocument?.querySelector('button')"), "preview");
    await Bun.sleep(500);
    await pickHome();
    await until(async () => (await picked()) === "button", "pick");
    await Bun.sleep(300);
    await type("keep this draft");

    // Same instance: the stream drops and comes back without a page reload.
    await ev("window.__loaded = 1");
    link.cut();
    await until(async () => (await indicator()).length === 1, "indicator");
    await Bun.sleep(4000);
    expect(await indicator()).toEqual(["Reconnecting to cdesign…"]);
    link.heal();
    await until(async () => (await indicator()).length === 0, "reconnect");
    expect(await ev("window.__loaded")).toBe(1);
    expect(await draft()).toBe("keep this draft");
    await until(async () => (await picked()) === "button", "pick after outage"); // the server had dropped the tab
    await until(() => link.streams() === 1, "one subscription");

    // Real restart with a layout still unsaved: written first, then the viewer reloads itself.
    const before = flowX();
    await ev("{ const i = document.querySelector('#chat input[type=file]'), t = new DataTransfer(); t.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), c => c.charCodeAt(0))], 'shot.png', { type: 'image/png' })); i.files = t.files; i.dispatchEvent(new Event('change', { bubbles: true })); }");
    await until(() => ev("!!document.querySelector('.cc-att img') && !document.querySelector('.cc-att.up')"), "attachment");
    const view = await camera();
    await kill();
    await drag(60);
    await until(() => ev("!!document.querySelector('.flow-save.unsaved')"), "unsaved");
    expect(flowX()).toBe(before);
    link.cut(); await start(); link.heal();
    await until(async () => (await ev("window.__loaded")) !== 1, "reload");
    await ready();
    expect(flowX()).toBeGreaterThan(before);
    expect(await ev("location.hash")).toBe("#flow:main");
    expect(await camera()).toBe(view);
    // Dragging selected the second frame, so its (empty) draft shows; the first one returns with its page.
    expect(await draft()).toBe("");
    await pickHome();
    await until(async () => (await draft()) === "keep this draft", "draft");
    expect(await ev("document.querySelector('#chat').textContent.includes('Attach again: shot.png')")).toBe(true);
    await until(async () => (await picked()) === "button", "pick after restart");
    expect(await ev("document.querySelectorAll('.cc-msg').length")).toBe(0); // nothing was submitted
    await until(() => link.streams() === 1, "one subscription after restart");

    // A restart that would lose a layout waits for the user to resolve the conflict.
    await ev("window.__loaded = 2");
    await kill();
    await drag(40);
    await until(() => ev("!!document.querySelector('.flow-save.unsaved')"), "unsaved again");
    const external = JSON.parse(readFileSync(join(root, "design/flows/main.json"), "utf8"));
    external.frames[0].y = 33;
    put("design/flows/main.json", JSON.stringify(external));
    link.cut(); await start(); link.heal();
    await until(() => ev("!!document.querySelector('.conn-status.held') && !!document.querySelector('.flow-save.conflict')"), "held");
    await Bun.sleep(1500);
    expect(await ev("window.__loaded")).toBe(2);
    expect(JSON.parse(readFileSync(join(root, "design/flows/main.json"), "utf8")).frames[0].y).toBe(33);
    if (process.env.CDESIGN_EVIDENCE) writeFileSync(join(process.env.CDESIGN_EVIDENCE, "restart-held.png"), Buffer.from((await cmd("Page.captureScreenshot", { format: "png" })).data, "base64"));
    await ev("[...document.querySelectorAll('.flow-save button')].find(b => b.textContent === 'Reload').click()");
    await until(async () => (await ev("window.__loaded")) !== 2, "reload after resolving");
    await ready();
    await pickHome();
    await until(async () => (await draft()) === "keep this draft", "draft after held restart");

    // Another scope never shows this draft; a confirmed send forgets it, across a reload too.
    await ev("location.hash = 'design/pages/Second.tsx'");
    await until(async () => (await draft()) === "", "other page draft");
    await type("second page draft");
    await ev("location.hash = 'flow:main'");
    await until(async () => (await draft()) === "keep this draft", "board draft back");
    await ev("document.querySelector('.cc-send.go').click()");
    await until(() => ev("document.querySelector('.cc-msg.message')?.textContent === 'Hello from fake Codex'"), "reply");
    await cmd("Page.reload");
    await ready();
    await until(() => ev("!!document.querySelector('.cc-msg.user')"), "history");
    await Bun.sleep(500);
    expect(await draft()).toBe("");
    await ev("location.hash = 'design/pages/Second.tsx'");
    await until(async () => (await draft()) === "second page draft", "second page draft restored");
  } finally {
    socket?.close(); browser?.kill(); await browser?.exited;
    daemon?.kill(); await daemon?.exited;
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);
