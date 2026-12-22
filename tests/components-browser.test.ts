import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectId } from "../src/store";

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const cli = join(import.meta.dir, "../src/cli.ts");
const fixture = join(import.meta.dir, "fixtures/fake-codex.ts");
async function until<T>(fn: () => T | Promise<T>, timeout = 15000): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { const v = await fn(); if (v) return v as NonNullable<T>; }
    catch (error) { if (!/Inspected target navigated or closed|Execution context was destroyed|Cannot find context/.test(String(error))) throw error; }
    await Bun.sleep(30);
  }
  throw new Error("Timed out waiting for browser state");
}

const CARD = "design/components/ui/Card.tsx", BUTTON = "design/components/ui/Button.tsx", EMPTY = "design/features/Empty.tsx";

test.skipIf(!chrome)("browser: the Components space shows every preview, picks components and elements into Chat, resizes frames and survives edits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-cmp-browser-"));
  const root = join(dir, "project"), home = join(dir, "home"), bin = join(dir, "bin"), profile = join(dir, "chrome"), log = join(dir, "codex.log");
  mkdirSync(root); mkdirSync(home); mkdirSync(bin);
  const put = (file: string, body: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), body); };
  expect(Bun.spawnSync([process.execPath, cli, "init", "--mode", "react", "--no-tailwind"], { cwd: root }).exitCode).toBe(0);
  put(BUTTON, '/** Purpose: Primary action. */\nexport default function Button({ label = "Go" }: { label?: string }) {\n  return <button style={{ padding: 8 }}>{label}</button>;\n}\nexport function Preview() { return <div style={{ padding: 12 }}><Button /></div> }\n');
  put(CARD, 'export default function Card() {\n  return <div className="card" style={{ padding: 16, width: 220 }}>\n    <h2 style={{ margin: 0 }}>Title</h2>\n  </div>;\n}\n');
  put("design/components/ui/previews/Card.preview.tsx", 'import Card from "../Card";\nexport default function Preview() { return <Card /> }\n');
  put(EMPTY, "export default function Empty() { return <p>empty</p> }\n");
  put("design/pages/Home.tsx", 'import Card from "../components/ui/Card";\nexport default function Home() { return <main><Card /></main> }\n');
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`); chmodSync(join(bin, "codex"), 0o755);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n"); chmodSync(join(bin, "claude"), 0o755); // Claude unusable: new chats would prefer it over the fake Codex
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300", FAKE_CODEX_LOG: log }, stdout: "ignore", stderr: "pipe" });
  let browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
  try {
    const { port } = await until(() => existsSync(join(home, "daemon.json")) ? JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) : null);
    const base = `http://${projectId(root)}.localhost:${port}`;
    browser = Bun.spawn([chrome!, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--window-size=1400,900", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "pipe" });
    const ws = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Chrome did not start")), 15000);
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
    await cmd("Page.enable");
    await cmd("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });

    const card = (file: string) => `document.querySelector('#cmp [data-file="${file}"]')`;
    const frameDoc = (file: string) => `${card(file)}?.querySelector('iframe')?.contentDocument`;
    const chips = () => ev("[...document.querySelectorAll('#chat .cc-chip.sel')].map((c) => c.dataset.kind + ':' + c.textContent.trim())");
    /** Real pointer input: in Select the previews do not take events, the sheet maps them onto the stamped elements. */
    const center = async (expr: string) => ev(`(() => { const el = ${expr}; const f = el.ownerDocument.defaultView.frameElement; const r = el.getBoundingClientRect(), o = f ? f.getBoundingClientRect() : { left: 0, top: 0 }; return { x: o.left + r.left + r.width / 2, y: o.top + r.top + r.height / 2 }; })()`);
    const click = async (at: { x: number; y: number }, modifiers = 0) => {
      await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y, modifiers });
      await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount: 1, modifiers });
      await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", clickCount: 1, modifiers });
    };
    const drag = async (from: { x: number; y: number }, dx: number, dy: number) => {
      await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y });
      await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1 });
      for (let i = 1; i <= 4; i++) await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x + dx * i / 4, y: from.y + dy * i / 4, button: "left", buttons: 1 });
      await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: from.x + dx, y: from.y + dy, button: "left", clickCount: 1 });
    };
    const frameSize = (file: string) => ev(`(() => { const f = ${card(file)}.querySelector('iframe'); return f.offsetWidth + 'x' + f.offsetHeight; })()`);

    // The pinned tab opens a grouped sheet: previews (inline and sidecar) render live; a component without one offers Chat.
    await cmd("Page.navigate", { url: `${base}/#design/pages/Home.tsx` });
    await until(() => ev("!!document.querySelector('#components-open') && !!document.querySelector('#chat textarea')"));
    await ev("document.querySelector('#components-open').click()");
    await until(() => ev(`location.hash === '#components' && document.body.classList.contains('sheet') && !!${frameDoc(CARD)}?.querySelector('h2[data-cd-id]') && !!${frameDoc(BUTTON)}?.querySelector('button[data-cd-id]')`));
    expect(await ev("[...document.querySelectorAll('#cmp .cmp-group h2')].map((h) => h.textContent)")).toEqual(["components/ui", "features"]);
    expect(await ev(`${card(EMPTY)}.querySelector('.cmp-empty').textContent`)).toContain("No preview");
    expect(await ev("document.querySelector('#components-open').getAttribute('aria-current')")).toBe("page");
    expect(await ev("getComputedStyle(document.querySelector('main')).display")).toBe("none");
    // auto-fit: the frame shrinks to its content instead of staying at the fallback
    await until(async () => (await frameSize(CARD)) !== "320x180");

    // Both sidebars collapse independently; the left one switches between Chat and Files like the page viewer.
    await ev("document.querySelector('#tl').click()");
    await until(() => ev("document.body.classList.contains('hl')"));
    await ev("document.querySelector('#tl').click()");
    await until(() => ev("!document.body.classList.contains('hl')"));
    await ev("document.querySelector('#files-toggle').click()");
    await until(() => ev("document.querySelector('#lside').dataset.tab === 'files'"));
    await ev("{const i=document.querySelector('.file-filter');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'Home');i.dispatchEvent(new Event('input',{bubbles:true}))}");
    await until(() => ev("[...document.querySelectorAll('#files .f')].map((b) => b.textContent).join() === 'Home.tsx'"));
    await ev("document.querySelector('#files-toggle').click()");
    await until(() => ev("document.querySelector('#lside').dataset.tab === 'chat'"));
    expect(await ev("!!document.querySelector('#cmp .cmp-insp')")).toBe(true);
    await ev("document.querySelector('#insp-toggle').click()");
    await until(() => ev("!document.querySelector('#cmp .cmp-insp')"));
    await ev("document.querySelector('#insp-toggle').click()");
    await until(() => ev("!!document.querySelector('#cmp .cmp-insp')"));

    // Select: the name bar picks the component, a click inside picks the element, Ctrl/⌘ its parent, Shift adds.
    await click(await center(`${card(CARD)}.querySelector('.cmp-name button')`));
    await until(async () => JSON.stringify(await chips()) === '["component:Card"]');
    expect(await ev("document.querySelector('.cmp-insp h3').textContent")).toBe("Card");
    expect(await ev("[...document.querySelectorAll('.cmp-used button')].map((b) => b.textContent)")).toEqual(["pages/Home.tsx"]);
    const h2 = await center(`${frameDoc(CARD)}.querySelector('h2')`);
    await click(h2);
    await until(async () => JSON.stringify(await chips()) === '["element:h2 · Title"]');
    expect(await ev(`${frameDoc(CARD)}.querySelector('h2').classList.contains('__cd-pk')`)).toBe(true);
    await click(h2, 2); // Ctrl
    await until(async () => (await chips())[0]?.startsWith("element:div"));
    const divId = await ev(`${frameDoc(CARD)}.querySelector('div.card').dataset.cdId`);
    await click(await center(`${card(BUTTON)}.querySelector('.cmp-name button')`), 8); // Shift
    await click(h2, 8);
    await until(async () => (await chips()).length === 3);
    expect(await chips()).toEqual(["element:div · Title", "component:Button", "element:h2 · Title"]);
    expect(await ev("!!document.querySelector('#chat .cc-chip.clear')")).toBe(true);
    const page = await (await fetch(`${base}/__cd/page`)).json() as any;
    expect(page.selections.map((p: any) => p.kind)).toEqual(["element", "component", "element"]);

    // Chips are removed one by one; Send attaches the rest and the agent receives them, even when Send beats the (delayed) removal write.
    await ev("window.__realFetch=fetch;window.fetch=(u,o)=>String(u).includes('/__cd/selection')?new Promise((r)=>setTimeout(r,800)).then(()=>__realFetch(u,o)):__realFetch(u,o)");
    await ev("[...document.querySelectorAll('#chat .cc-chip.sel')].find((c) => c.dataset.kind === 'element' && c.textContent.startsWith('h2')).querySelector('button:not(.cc-chip-go)').click()");
    await ev("{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'Tighten these');t.dispatchEvent(new Event('input',{bubbles:true}))}");
    await until(() => ev("!document.querySelector('.cc-form .go')?.disabled"));
    await ev("document.querySelector('.cc-form .go').click()");
    const prompts = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.method === "turn/start") : [];
    await until(() => prompts().length === 1);
    const prompt = prompts()[0].params.input[0].text as string;
    expect(prompt).toStartWith("Tighten these");
    expect(prompt).toContain(`Selected component: Button (${BUTTON})`);
    expect(prompt).toContain(`Selected element: ${CARD} at ${divId} <div>`);
    expect(prompt).not.toContain(`${CARD} at 3:5 <h2>`); // the removed chip was not sent on its own
    expect(prompt.indexOf(`${CARD} at ${divId}`)).toBeLessThan(prompt.indexOf(`Selected component: Button`)); // picks keep their order
    expect(prompt.match(/Selected (element|component)/g)).toHaveLength(2);
    await ev("window.fetch=__realFetch");
    await until(async () => !(await (await fetch(`${base}/__cd/chat`)).json() as any).busy);
    await ev("document.querySelector('#chat .cc-chip.clear').click()");
    await until(async () => (await chips()).length === 0);

    // An edit can make a kept pick stale: it shows red but never blocks adding more, and outlines follow the server's list.
    await click(h2);
    await until(async () => JSON.stringify(await chips()) === '["element:h2 · Title"]');
    put(CARD, readFileSync(join(root, CARD), "utf8").replace("export default function Card() {\n", "export default function Card() {\n  // moved\n"));
    await until(() => ev("document.querySelector('#chat .cc-chip.sel')?.classList.contains('stale')"));
    await click(await center(`${card(BUTTON)}.querySelector('.cmp-name button')`), 8);
    await until(async () => JSON.stringify(await chips()) === '["element:h2 · Title","component:Button"]');
    expect(await ev(`${card(BUTTON)}.classList.contains('on')`)).toBe(true);
    await ev("document.querySelector('#chat .cc-chip.clear').click()");
    await until(async () => (await chips()).length === 0);

    // "No preview" prefills Chat with a request for one (the user still sends it) and picks the component.
    await ev(`${card(EMPTY)}.querySelector('.cmp-empty button').click()`);
    await until(() => ev("document.querySelector('#chat textarea').value.includes('Add a named Preview export to design/features/Empty.tsx')"));
    await until(async () => JSON.stringify(await chips()) === '["component:Empty"]');
    await ev("{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'');t.dispatchEvent(new Event('input',{bubbles:true}))}");

    // Resize: the corner handle sets width and height, the size survives a reload, Reset returns to auto-fit.
    await click(await center(`${card(BUTTON)}.querySelector('.cmp-name button')`));
    const auto = await frameSize(BUTTON);
    const [w0, h0] = auto.split("x").map(Number);
    await drag(await center(`${card(BUTTON)}.querySelector('.cmp-rz.se')`), 80, 50);
    await until(async () => (await frameSize(BUTTON)) === `${w0 + 80}x${h0 + 50}`);
    expect(await ev(`localStorage.getItem('cd-cmp-size:${BUTTON}')`)).toBe(`${w0 + 80}x${h0 + 50}`);
    // Page.reload returns before the old document goes away: wait for the new one, not the old frame.
    await ev("window.__beforeReload = 1");
    await cmd("Page.reload");
    await until(() => ev(`!window.__beforeReload && !!${frameDoc(BUTTON)}?.querySelector('button[data-cd-id]')`));
    await Bun.sleep(400); // past the auto-fit delay: a stored size is never re-measured
    expect(await frameSize(BUTTON)).toBe(`${w0 + 80}x${h0 + 50}`);
    await click(await center(`${card(BUTTON)}.querySelector('.cmp-name button')`));
    await until(() => ev("document.querySelector('.cmp-size')?.textContent.includes('" + `${w0 + 80} × ${h0 + 50}` + "')"));
    await ev("document.querySelector('.cmp-size button').click()");
    await until(async () => (await frameSize(BUTTON)) === auto);
    expect(await ev(`localStorage.getItem('cd-cmp-size:${BUTTON}')`)).toBeNull();

    // Light/Dark reaches the previews; a file edit reloads them in place, keeping sidebar state and manual sizes.
    await ev("document.querySelector('#theme').click()");
    await until(() => ev(`${frameDoc(BUTTON)}.documentElement.dataset.theme === 'dark'`));
    await drag(await center(`${card(BUTTON)}.querySelector('.cmp-rz.e')`), 40, 0);
    const manual = await frameSize(BUTTON);
    await ev("document.querySelector('#insp-toggle').click()");
    await until(() => ev("!document.querySelector('#cmp .cmp-insp')"));
    put(BUTTON, readFileSync(join(root, BUTTON), "utf8").replace('label = "Go"', 'label = "Launch"'));
    await until(() => ev(`${frameDoc(BUTTON)}?.querySelector('button[data-cd-id]')?.textContent === 'Launch'`));
    expect(await frameSize(BUTTON)).toBe(manual);
    expect(await ev("!document.querySelector('#cmp .cmp-insp') && !document.body.classList.contains('hl')")).toBe(true);
    expect(await ev(`${frameDoc(BUTTON)}.documentElement.dataset.theme`)).toBe("dark");

    // "Used in" opens the page in the viewer; Back returns to the sheet.
    await ev("document.querySelector('#insp-toggle').click()");
    await click(await center(`${card(CARD)}.querySelector('.cmp-name button')`));
    await until(() => ev("!!document.querySelector('.cmp-used button')"));
    await ev("document.querySelector('.cmp-used button').click()");
    await until(() => ev("location.hash === '#design/pages/Home.tsx' && !document.body.classList.contains('sheet')"));
    expect(await ev("document.querySelector('#back span').textContent")).toBe("Components");
    await ev("document.querySelector('#back').click()");
    await until(() => ev("location.hash === '#components' && document.body.classList.contains('sheet')"));

    // Filters: a folder (with its subfolders) and "Unused" (no page uses it); both survive a reload of the tab.
    const headings = "[...document.querySelectorAll('#cmp .cmp-group h2')].map((h) => h.textContent)";
    const setFolder = (v: string) => ev(`{const s=document.querySelector('.cmp-filter select');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,${JSON.stringify(v)});s.dispatchEvent(new Event('change',{bubbles:true}))}`);
    expect(await ev("[...document.querySelectorAll('.cmp-filter option')].map((o) => o.value)")).toEqual(["", "components", "components/ui", "features"]);
    await setFolder("components");
    await until(async () => JSON.stringify(await ev(headings)) === '["components/ui"]');
    await setFolder("features");
    await until(async () => JSON.stringify(await ev(headings)) === '["features"]');
    await setFolder("");
    expect(await ev("document.querySelector('.cmp-filter button small').textContent")).toBe("2");
    await ev("document.querySelector('.cmp-filter button').click()");
    await until(() => ev("!document.querySelector('#cmp article[data-file$=\"Card.tsx\"]')"));
    expect(await ev("[...document.querySelectorAll('#cmp article')].map((a) => a.dataset.file)")).toEqual([BUTTON, EMPTY]);
    await setFolder("components/ui");
    await until(async () => JSON.stringify(await ev(headings)) === '["components/ui"]');
    await ev("window.__beforeReload = 1");
    await cmd("Page.reload");
    await until(() => ev("!window.__beforeReload && document.querySelectorAll('#cmp article').length === 1 && !!document.querySelector('.cmp-filter select')"));
    expect(await ev("document.querySelector('.cmp-filter select').value + ' ' + document.querySelector('.cmp-filter button').getAttribute('aria-pressed')")).toBe("components/ui true");

    // A search result opens the Components space on that component; Back returns to where the search started
    await ev("location.hash = '#flow:main'");
    await until(() => ev("!document.body.classList.contains('sheet')"));
    await ev("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }))");
    const found = await until(() => ev("document.querySelector('#pal-list [data-item^=\\'cmp:\\']')?.getAttribute('data-item')"));
    await ev("document.querySelector('#pal-list [data-item^=\\'cmp:\\']').click()");
    await until(() => ev(`location.hash === '#components' && !!document.querySelector('.cmp-card.focus[data-file="${String(found).slice(4)}"]')`));
    await ev("history.back()");
    await until(() => ev("location.hash === '#flow:main' && !document.body.classList.contains('sheet')"));
  } finally {
    socket?.close(); browser?.kill(); daemon.kill();
    await Promise.allSettled([daemon.exited, browser?.exited]);
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);

test.skipIf(!chrome)("browser: HTML projects have no Components tab and #components falls back to the canvas", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-cmp-html-"));
  const root = join(dir, "project"), home = join(dir, "home"), profile = join(dir, "chrome");
  mkdirSync(root); mkdirSync(home);
  expect(Bun.spawnSync([process.execPath, cli, "init", "--mode", "html"], { cwd: root }).exitCode).toBe(0);
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "pipe" });
  let browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
  try {
    const { port } = await until(() => existsSync(join(home, "daemon.json")) ? JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) : null);
    browser = Bun.spawn([chrome!, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "pipe" });
    const ws = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Chrome did not start")), 15000);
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
    const ev = async (expression: string) => { const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
    await send("Page.navigate", { url: `http://${projectId(root)}.localhost:${port}/#components` }, sessionId);
    await until(() => ev("location.hash === '#map:flows'"));
    expect(await ev("!!document.querySelector('#components-open') || document.body.classList.contains('sheet')")).toBe(false);
    await ev("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }))");
    await until(() => ev("document.querySelectorAll('#pal-list [role=option]').length > 0"));
    expect(await ev("!!document.querySelector('[data-item=\\'components.open\\'], #pal-list [data-item^=\\'cmp:\\']')")).toBe(false);
  } finally {
    socket?.close(); browser?.kill(); daemon.kill();
    await Promise.allSettled([daemon.exited, browser?.exited]);
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

test.skipIf(!chrome)("browser: #46 discovery filters, layout density, temporary prop edits, compare, safe save and return state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-cmp-46-"));
  const root = join(dir, "project"), home = join(dir, "home"), bin = join(dir, "bin"), profile = join(dir, "chrome"), log = join(dir, "codex.log");
  mkdirSync(root); mkdirSync(home); mkdirSync(bin);
  const put = (file: string, body: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), body); };
  expect(Bun.spawnSync([process.execPath, cli, "init", "--mode", "react", "--no-tailwind"], { cwd: root }).exitCode).toBe(0);
  const BADGE = "design/components/ui/Badge.tsx";
  const INPUT = "design/components/forms/Input.tsx";
  const ALERT = "design/features/billing/Alert.tsx";
  const badgeSrc = [
    "/** Purpose: Compact status pill.\n * Supports tone and disabled state. */",
    'type BadgeProps = { label?: string; tone?: "ok" | "warn" | "bad"; disabled?: boolean; onClick?: () => void };',
    'export default function Badge({ label = "Ready", tone = "ok", disabled = false }: BadgeProps) {',
    '  return <span data-tone={tone} data-disabled={String(disabled)} style={{ padding: 6 }}>{label}</span>;',
    "}",
    "export function Preview() { return <Badge />; }",
  ].join("\n");
  put(BADGE, badgeSrc);
  put(INPUT, [
    "/** Purpose: Form input field. */",
    'type InputProps = { placeholder?: string; required?: boolean };',
    'export default function Input({ placeholder = "Type here", required = false }: InputProps) {',
    '  return <input placeholder={placeholder} required={required} />;',
    "}",
  ].join("\n"));
  put(ALERT, [
    'export default function Alert({ title = "Notice" }: { title?: string }) { return <div style={{ padding: 12 }}>{title}</div>; }',
    "export function Preview() { return <Alert />; }",
  ].join("\n"));
  put("design/pages/Home.tsx", 'import Badge from "../components/ui/Badge";\nexport default function Home() { return <main><Badge /></main>; }\n');
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`); chmodSync(join(bin, "codex"), 0o755);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n"); chmodSync(join(bin, "claude"), 0o755); // Claude unusable: new chats would prefer it over the fake Codex
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300", FAKE_CODEX_LOG: log }, stdout: "ignore", stderr: "pipe" });
  let browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
  try {
    const { port } = await until(() => existsSync(join(home, "daemon.json")) ? JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) : null);
    const base = `http://${projectId(root)}.localhost:${port}`;
    browser = Bun.spawn([chrome!, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--window-size=1400,900", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "pipe" });
    const ws = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Chrome did not start")), 15000);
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
    await cmd("Page.enable");
    await cmd("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });

    const card = (file: string) => `document.querySelector('#cmp [data-file="${file}"]')`;
    const frameDoc = (file: string) => `${card(file)}?.querySelector('iframe')?.contentDocument`;
    const setInput = (sel: string, v: string) => ev(`{const el=document.querySelector(${JSON.stringify(sel)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(v)});el.dispatchEvent(new Event('input',{bubbles:true}))}`);
    const setSelect = (sel: string, v: string) => ev(`{const el=document.querySelector(${JSON.stringify(sel)});Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,${JSON.stringify(v)});el.dispatchEvent(new Event('change',{bubbles:true}))}`);

    await cmd("Page.navigate", { url: `${base}/#components` });
    await until(() => ev(`!!${frameDoc(BADGE)}?.querySelector('span[data-tone]') && !!${card(INPUT)}?.querySelector('.cmp-sidecar')`));

    // Missing preview guidance shows the supported sidecar path; preview-status filter finds missing previews.
    expect(await ev(`${card(INPUT)}.querySelector('.cmp-sidecar').textContent`)).toBe("design/components/forms/previews/Input.preview.tsx");
    await setSelect(".cmp-status", "none");
    await until(() => ev("[...document.querySelectorAll('#cmp article')].map((a) => a.dataset.file).join() === " + JSON.stringify(INPUT)));
    await setSelect(".cmp-status", "");
    await until(() => ev("document.querySelectorAll('#cmp article').length === 3"));

    // Search filters by prop name ("placeholder" -> Input, "tone" -> Badge) and layout switches to compact.
    await setInput(".cmp-search", "tone");
    await until(() => ev("[...document.querySelectorAll('#cmp article')].map((a) => a.dataset.file).join() === " + JSON.stringify(BADGE)));
    await ev("document.querySelector('.cmp-density button:nth-child(2)').click()");
    await until(() => ev("document.querySelector('.cmp-sheet').classList.contains('compact')"));

    // Selecting a filtered component sends the exact selection to Chat.
    await ev(`${card(BADGE)}.querySelector('.cmp-name button').click()`);
    await until(() => ev("[...document.querySelectorAll('#chat .cc-chip.sel')].map((c) => c.textContent.trim()).join() === 'Badge'"));
    await ev("{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'Check Badge');t.dispatchEvent(new Event('input',{bubbles:true}))}");
    await until(() => ev("!document.querySelector('.cc-form .go')?.disabled"));
    await ev("document.querySelector('.cc-form .go').click()");
    const prompts = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.method === "turn/start") : [];
    await until(() => prompts().length === 1);
    expect(prompts()[0].params.input[0].text).toContain(`Selected component: Badge (${BADGE})`);
    await until(async () => !(await (await fetch(`${base}/__cd/chat`)).json() as any).busy);

    // Inspector shows scannable contract, unsupported prop explanation, and blocks overwriting hand-written inline Preview.
    expect(await ev("document.querySelector('.cmp-contract-lead').textContent")).toContain("Compact status pill");
    expect(await ev("document.querySelector('.cmp-unsupported').textContent")).toContain("Callback prop");
    expect(await ev("document.querySelector('.cmp-save-blocked').textContent")).toContain("Hand-written inline Preview");

    // Temporary boolean, enum and text edits update the live preview without modifying source; Compare and Reset work.
    await setInput(".cmp-props-form input[type=text]", "Shipped");
    await setSelect(".cmp-props-form select", "bad");
    await ev("document.querySelector('.cmp-props-form input[type=checkbox]').click()");
    await until(() => ev(`${frameDoc(BADGE)}?.querySelector('span')?.textContent === 'Shipped' && ${frameDoc(BADGE)}?.querySelector('span')?.dataset.tone === 'bad' && ${frameDoc(BADGE)}?.querySelector('span')?.dataset.disabled === 'true'`));
    expect(readFileSync(join(root, BADGE), "utf8")).toBe(badgeSrc);

    // Side-by-side comparison shows default vs variant simultaneously.
    await ev("[...document.querySelectorAll('.cmp-insp-actions button')].find((b) => b.textContent === 'Compare').click()");
    await until(() => ev("document.querySelectorAll('.cmp-stage-compare iframe').length === 2 && document.querySelectorAll('.cmp-stage-compare iframe')[0].contentDocument?.querySelector('span')?.textContent === 'Ready' && document.querySelectorAll('.cmp-stage-compare iframe')[1].contentDocument?.querySelector('span')?.textContent === 'Shipped'"));
    await ev("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await until(() => ev("!document.querySelector('.cmp-stage')"));

    // Reset returns predictable defaults.
    await ev("[...document.querySelectorAll('.cmp-prop-actions button')].find((b) => b.textContent === 'Reset props').click()");
    await until(() => ev(`${frameDoc(BADGE)}?.querySelector('span')?.textContent === 'Ready' && ${frameDoc(BADGE)}?.querySelector('span')?.dataset.tone === 'ok'`));

    // Navigating to a consuming page from "Used in" and returning preserves filters and layout.
    await ev("document.querySelector('.cmp-used button').click()");
    await until(() => ev("location.hash === '#design/pages/Home.tsx' && !document.body.classList.contains('sheet')"));
    await ev("document.querySelector('#back').click()");
    await until(() => ev("location.hash === '#components' && document.body.classList.contains('sheet') && document.querySelector('.cmp-search').value === 'tone' && document.querySelector('.cmp-sheet').classList.contains('compact')"));

    // Explicit save creates a generated sidecar for a missing-preview component, while hand-written API save returns 409.
    const blockedRes = await fetch(`${base}/__cd/components/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: BADGE, props: { label: "Nope" } }),
    });
    expect(blockedRes.status).toBe(409);
    await setInput(".cmp-search", "");
    await until(() => ev(`!!${card(INPUT)}?.querySelector('.cmp-create-sidecar')`));
    await ev(`${card(INPUT)}.querySelector('.cmp-create-sidecar').click()`);
    await until(() => ev(`!!${frameDoc(INPUT)}?.querySelector('input')`));
    expect(existsSync(join(root, "design/components/forms/previews/Input.preview.tsx"))).toBe(true);
  } finally {
    socket?.close(); browser?.kill(); daemon.kill();
    await Promise.allSettled([daemon.exited, browser?.exited]);
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);
