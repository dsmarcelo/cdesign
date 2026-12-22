import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectId } from "../src/store";

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const cli = join(import.meta.dir, "../src/cli.ts");
const fixture = join(import.meta.dir, "fixtures/fake-codex.ts");
const claudeFixture = join(import.meta.dir, "fixtures/fake-claude.ts");
async function until<T>(fn: () => T | Promise<T>, timeout = 15000): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeout) { const v = await fn(); if (v) return v as NonNullable<T>; await Bun.sleep(30); }
  throw new Error("Timed out waiting for browser state");
}

test.skipIf(!chrome)("browser: Chat/Files tabs, resize/collapse, Codex send with tool activity hidden, Stop and reload after an agent edit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-chat-browser-"));
  const root = join(dir, "project"), home = join(dir, "home"), bin = join(dir, "bin"), profile = join(dir, "chrome");
  mkdirSync(root); mkdirSync(home); mkdirSync(bin);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`); chmodSync(join(bin, "codex"), 0o755);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec ${process.execPath} ${claudeFixture} "$@"\n`); chmodSync(join(bin, "claude"), 0o755);
  expect(Bun.spawnSync([process.execPath, cli, "init"], { cwd: root }).exitCode).toBe(0);
  mkdirSync(join(root, "design/pages"), { recursive: true });
  writeFileSync(join(root, "design/pages/Home.tsx"), "export default function Home(){return <main>Home</main>}");
  writeFileSync(join(root, "design/pages/Pricing.tsx"), "export default function Pricing(){return <main>Pricing</main>}");
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "pipe" });
  let browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
  try {
    const { port } = await until(() => existsSync(join(home, "daemon.json")) ? JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) : null);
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
    await cmd("Page.enable");
    await cmd("Page.navigate", { url: `http://${projectId(root)}.localhost:${port}/#design/pages/Home.tsx` });
    await until(() => ev("document.readyState==='complete' && !!document.querySelector('#chat textarea') && !!document.querySelector('#fr').contentDocument?.querySelector('main')"));

    await cmd("Emulation.setDeviceMetricsOverride", { width: 760, height: 800, deviceScaleFactor: 1, mobile: false });
    expect(await ev("document.querySelector('#mode').getBoundingClientRect().right <= innerWidth")).toBe(true);
    await cmd("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 1, mobile: true });
    // iOS zooms into fields under 16px: on touch screens every field is 16px
    await cmd("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    expect(await ev("matchMedia('(pointer:coarse)').matches && [...document.querySelectorAll('textarea,select,input:not([type=checkbox],[type=radio],[type=file],[type=hidden])')].every((e) => getComputedStyle(e).fontSize === '16px')")).toBe(true);
    await cmd("Emulation.setTouchEmulationEnabled", { enabled: false });
    // the bottom bar fits the phone: no page overflow; the menu reaches the tunnel and the preview theme
    await until(() => ev("!!document.querySelector('#mdock-menu') && !!document.querySelector('#mdock-mode')"));
    expect(await ev("document.documentElement.scrollWidth <= innerWidth && ['#mdock-menu', '#mdock-mode'].every((s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.width >= 36 && r.height >= 36 && r.right <= innerWidth && r.bottom <= innerHeight; })")).toBe(true);
    await ev("document.querySelector('#mdock-menu').click()");
    expect(await ev("document.querySelector('#project-tools').matches(':popover-open')")).toBe(true);
    await ev("document.querySelector('#tunnel').click()");
    expect(await ev("document.querySelector('#tunnel-dialog').open")).toBe(true);
    await ev("document.querySelector('#tunnel-dialog form button').click()");
    const dark = await ev("document.documentElement.dataset.theme");
    await ev("document.querySelector('#theme-menu').click()");
    await until(() => ev(`document.documentElement.dataset.theme !== ${JSON.stringify(dark)}`));
    await ev("document.querySelector('#theme-menu').click()");
    await cmd("Emulation.clearDeviceMetricsOverride");
    await until(() => ev("innerWidth > 700 && document.querySelector('#chat').offsetParent !== null"));

    // Chat is selected first; Files is hidden but retained
    const shown = (sel: string) => ev(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).display!=='none'`);
    expect(await shown("#chat")).toBe(true);
    expect(await shown("#files")).toBe(false);
    expect(await ev("!document.querySelector('#ltabs') && !document.querySelector('[aria-label=\"Access mode\"]')")).toBe(true); // chat only, always Full access
    await until(() => ev("document.querySelector('.cc-pick-name')?.textContent === 'opus'")); // a new chat prefers Claude; this test is about Codex
    await ev("document.querySelector('.cc-pick').click()");
    await ev("[...document.querySelectorAll('.cc-pmenu [role=tab]')].find(t=>t.textContent==='Codex').click()");
    await ev("document.querySelector('.cc-pmenu .cc-opt').click()");
    await until(() => ev("document.querySelector('.cc-pick-name')?.textContent.startsWith('Codex')"));
    await ev("{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'draft stays');t.dispatchEvent(new Event('input', {bubbles: true}))}");
    await ev("document.querySelector('#files-toggle').click()");
    expect(await shown("#files")).toBe(true);
    expect(await shown("#chat")).toBe(false);
    expect(await ev("document.querySelector('#files').textContent.includes('Home')")).toBe(true);
    expect(await ev("document.querySelector('#files > details > summary').textContent")).toBe("pages");
    expect(await ev("document.querySelector('#files button.f').title")).toBe("design/pages/Home.tsx");
    await ev("document.querySelector('#files-toggle').click()");
    expect(await ev("document.querySelector('#chat textarea').value")).toBe("draft stays");

    // resize by dragging the handle, then collapse/expand with the header button
    const before = await ev("document.querySelector('#lside').getBoundingClientRect().width");
    const hx = await ev("(r=>r.left+r.width/2)(document.querySelector('#lrs').getBoundingClientRect())");
    const mouse = (type: string, x: number) => cmd("Input.dispatchMouseEvent", { type, x, y: 300, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
    await mouse("mousePressed", hx); await mouse("mouseMoved", hx + 80); await mouse("mouseReleased", hx + 80);
    const after = await ev("document.querySelector('#lside').getBoundingClientRect().width");
    expect(after).toBeGreaterThan(before + 40);
    await ev("document.querySelector('#tl').click()");
    expect(await shown("#lside")).toBe(false);
    await ev("document.querySelector('#tl').click()");
    expect(await shown("#lside")).toBe(true);
    expect(await ev("document.querySelector('#chat textarea').value")).toBe("draft stays");

    // No right sidebar; Ctrl+B toggles the sidebar, even while typing in the chat box
    expect(await ev("!document.querySelector('aside.r')")).toBe(true);
    const ctrlB = (target: string) => ev(`document.querySelector(${JSON.stringify(target)}).dispatchEvent(new KeyboardEvent('keydown',{key:'b',ctrlKey:true,bubbles:true,cancelable:true}))`);
    await ev("document.querySelector('#chat textarea').focus()");
    expect(await ctrlB("#chat textarea")).toBe(false); // preventDefault was called
    expect(await shown("#lside")).toBe(false);
    expect(await ev("document.querySelector('#stage').getBoundingClientRect().left")).toBe(0);
    await ctrlB("body");
    expect(await shown("#lside")).toBe(true);

    const type = async (text: string) => {
      await ev(`{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,${JSON.stringify(text)});t.dispatchEvent(new Event('input', {bubbles: true}))}`);
      await until(() => ev("!document.querySelector('.cc-form .go').disabled"));
      await ev("document.querySelector('.cc-form .go').click()");
      await until(() => ev("document.querySelector('#chat textarea').value === ''"));
    };

    // send through fake Codex: streamed reply with tool activity hidden
    await type("hello");
    await until(() => ev("document.querySelector('.cc-msg.message')?.textContent==='Hello from fake Codex' && !document.querySelector('.cc-form .stop').offsetParent"));
    expect(await ev("document.querySelector('.cc-msg.user').textContent")).toBe("hello");
    expect(await ev("document.querySelector('.cc-tool') === null")).toBe(true);

    // Stop keeps the partial reply
    await type("slow task");
    await until(() => ev("[...document.querySelectorAll('.cc-msg.message')].at(-1)?.textContent==='Hello from fake Codex' && !!document.querySelector('.cc-form .stop').offsetParent"));
    await ev("document.querySelector('.cc-form .stop').click()");
    await until(() => ev("[...document.querySelectorAll('.cc-msg.message')].at(-1)?.textContent==='Hello from' && document.querySelector('.cc-note')?.textContent.startsWith('Stopped')"));

    // after a reload the idle snapshot has no turn id: Stop must still work on the next turn
    await cmd("Page.navigate", { url: `http://${projectId(root)}.localhost:${port}/#design/pages/Home.tsx` });
    await until(() => ev("document.readyState==='complete' && !!document.querySelector('#chat textarea') && !!document.querySelector('.cc-msg.user') && document.querySelector('.cc-pick-name')?.textContent.startsWith('Codex')"));
    expect(await ev("document.querySelector('.cc-tool') === null")).toBe(true);
    await type("slow again");
    await until(() => ev("[...document.querySelectorAll('.cc-msg.message')].at(-1)?.textContent==='Hello from fake Codex' && !!document.querySelector('.cc-form .stop').offsetParent"));
    await ev("document.querySelector('.cc-form .stop').click()");
    await until(() => ev("[...document.querySelectorAll('.cc-msg.message')].at(-1)?.textContent==='Hello from' && document.querySelector('.cc-note')?.textContent.startsWith('Stopped')"));
    await until(() => ev("!!document.querySelector('#fr').contentDocument?.querySelector('main')"));

    // an agent edit in the project reloads the preview; chat output alone does not
    await ev("document.querySelector('#fr').contentWindow.__marker=1");
    await type("please edit");
    await until(() => ev("document.querySelector('#fr').contentWindow.__marker===undefined"));
    rmSync(join(root, "fake-agent-edit.txt"), { force: true });

    // an unsafe agent reply is shown as text, never run
    await until(() => ev("!document.querySelector('.cc-form .stop').offsetParent"));
    await type("html please");
    await until(() => ev("[...document.querySelectorAll('.cc-msg.message')].at(-1)?.textContent==='<img src=x onerror=document.title=1>'"));
    expect(await ev("document.querySelectorAll('#chat img').length")).toBe(0);
    expect(await ev("document.title")).toBe("cdesign");

    // Every turn runs in Full access, so no approval card can appear
    expect(await ev("fetch('/__cd/chat').then((r)=>r.json()).then((s)=>s.conversation.fullAccess)")).toBe(true);
    expect(await ev("!document.querySelector('.cc-approval')")).toBe(true);

    // Completion summary card links back to the affected design page
    await type("patch:design/pages/Pricing.tsx");
    await until(() => ev("[...document.querySelectorAll('.cc-summary')].at(-1)?.textContent.includes('Pricing.tsx') && !document.querySelector('.cc-form .stop').offsetParent"));
    expect(await ev("[...document.querySelectorAll('.cc-summary .cc-sum-head')].at(-1)?.textContent")).toBe("Updated 1 file");
    await ev("[...document.querySelectorAll('.cc-summary .cc-sum-link')].at(-1).click()");
    await until(() => ev("location.hash.includes('Pricing.tsx')"));
    await cmd("Page.navigate", { url: `http://${projectId(root)}.localhost:${port}/#design/pages/Home.tsx` });
    await until(() => ev("document.readyState==='complete' && !!document.querySelector('#chat textarea') && location.hash.includes('Home.tsx')"));

    // A pasted image uploads at once, can be sent alone, and shows in the user's message; a refused file is named, not attached
    const paste = (type: string) => ev(`(async()=>{const c=document.createElement('canvas');c.width=c.height=2;const blob=await new Promise((ok)=>c.toBlob(ok,'image/png'));const dt=new DataTransfer();dt.items.add(new File([blob],'shot.png',{type:${JSON.stringify(type)}}));document.querySelector('#chat textarea').dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));return true})()`);
    await paste("image/bmp");
    await until(() => ev("document.querySelector('.cc-note')?.textContent.includes('is not PNG, JPEG, GIF or WebP')"));
    expect(await ev("document.querySelectorAll('.cc-att').length")).toBe(0);
    await paste("image/png");
    await until(() => ev("!!document.querySelector('.cc-att img') && !document.querySelector('.cc-att.up') && !document.querySelector('.cc-form .go').disabled"));
    await ev("document.querySelector('.cc-form .go').click()");
    await until(() => ev("[...document.querySelectorAll('.cc-msg.user')].at(-1)?.textContent==='See the attached image.' && !document.querySelector('.cc-att')"));
    await until(() => ev("[...document.querySelectorAll('.cc-msg.user')].at(-1).querySelector('.cc-imgs img')?.naturalWidth === 2")); // served back by cdesign
    await until(() => ev("!document.querySelector('.cc-form .stop').offsetParent"));

    // A refused send hands the text and the image back; sending again delivers both
    await ev(`{const real=window.fetch;window.fetch=(u,o)=>String(u).endsWith('/__cd/chat/send')?(window.fetch=real,Promise.resolve(new Response(JSON.stringify({error:'Refused for the test'}),{status:409,headers:{'content-type':'application/json'}}))):real(u,o)}`);
    await paste("image/png");
    await until(() => ev("!!document.querySelector('.cc-att img') && !document.querySelector('.cc-att.up')"));
    await ev(`{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'retry me');t.dispatchEvent(new Event('input', {bubbles: true}))}`);
    await until(() => ev("!document.querySelector('.cc-form .go').disabled"));
    await ev("document.querySelector('.cc-form .go').click()");
    await until(() => ev("document.querySelector('.cc-note')?.textContent.includes('Refused for the test') && document.querySelector('#chat textarea').value==='retry me' && document.querySelectorAll('.cc-att').length===1"));
    await until(() => ev("!document.querySelector('.cc-form .go').disabled"));
    await ev("document.querySelector('.cc-form .go').click()");
    await until(() => ev("(()=>{const m=[...document.querySelectorAll('.cc-msg.user')].at(-1);return m?.firstChild?.textContent==='retry me' && m.querySelector('.cc-imgs img')?.naturalWidth===2})()"));
    expect(await ev("document.querySelector('#chat textarea').value")).toBe("");
    await until(() => ev("!document.querySelector('.cc-form .stop').offsetParent"));

    // another provider starts a fresh conversation
    await until(() => ev("(()=>{document.querySelector('.cc-pick').click();const ok=[...document.querySelectorAll('.cc-pmenu [role=tab]')].some((g)=>g.textContent==='Claude');document.querySelector('.cc-pick').click();return ok})()")); // every agent is listed in the model picker
    await ev("document.querySelector('.cc-convs [aria-label=\"New chat\"]').click()");
    await ev("document.querySelector('.cc-pick').click()");
    await ev("[...document.querySelectorAll('.cc-pmenu [role=tab]')].find(t=>t.textContent==='Claude').click()");
    await ev("document.querySelector('.cc-pmenu .cc-opt').click()");
    expect(await ev("document.querySelector('.cc-pick-name').textContent.startsWith('Claude')")).toBe(true);
  } finally {
    socket?.close(); browser?.kill(); await browser?.exited;
    daemon.kill(); await daemon.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);

test.skipIf(!chrome)("browser: saved chats (new, reopen, rename, delete), a second tab, closing and reopening mid-turn, and a daemon restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-chat-hist-browser-"));
  const root = join(dir, "project"), home = join(dir, "home"), bin = join(dir, "bin"), profile = join(dir, "chrome");
  mkdirSync(root); mkdirSync(home); mkdirSync(bin);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`); chmodSync(join(bin, "codex"), 0o755);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n"); chmodSync(join(bin, "claude"), 0o755); // Claude unusable: new chats would prefer it over the fake Codex
  expect(Bun.spawnSync([process.execPath, cli, "init"], { cwd: root }).exitCode).toBe(0);
  mkdirSync(join(root, "design/pages"), { recursive: true });
  writeFileSync(join(root, "design/pages/Home.tsx"), "export default function Home(){return <main>Home</main>}");
  writeFileSync(join(root, "design/pages/Pricing.tsx"), "export default function Pricing(){return <main>Pricing</main>}");
  let daemon: ReturnType<typeof Bun.spawn> | undefined, browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
  const start = async () => {
    rmSync(join(home, "daemon.json"), { force: true });
    daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "pipe" });
    return (await until(() => existsSync(join(home, "daemon.json")) ? JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) : null)).port as number;
  };
  try {
    let port = await start();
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
    const tab = async () => {
      const { targetId } = await send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      const ev = async (expression: string) => { const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
      const open = async () => { await send("Page.navigate", { url: `http://${projectId(root)}.localhost:${port}/` }, sessionId); await until(() => ev("document.readyState==='complete' && !!document.querySelector('#chat textarea') && document.querySelector('.cc-pick-name')?.textContent.startsWith('Codex')")); };
      return { ev, open, targetId };
    };
    const A = await tab();
    await A.open();
    const type = async (tab: typeof A, text: string) => {
      await tab.ev(`{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,${JSON.stringify(text)});t.dispatchEvent(new Event('input', {bubbles: true}))}`);
      await until(() => tab.ev("!document.querySelector('.cc-form .go').disabled"));
      await tab.ev("document.querySelector('.cc-form .go').click()");
    };
    const stopShown = (t: typeof A) => t.ev("!!document.querySelector('.cc-form .stop').offsetParent");
    const titles = (t: typeof A) => t.ev("[...document.querySelectorAll('.cc-row .cc-open')].map((o)=>o.textContent)");
    const newChat = (t: typeof A) => t.ev("document.querySelector('.cc-convs [aria-label=\"New chat\"]').click()");
    const row = (t: typeof A, title: string, part: string) => t.ev(`[...document.querySelectorAll('.cc-row')].find((r)=>r.querySelector('.cc-open').textContent===${JSON.stringify(title)}).querySelector('${part}').click()`);

    // two chats; the second keeps working
    await type(A, "hello one");
    await until(async () => (await A.ev("document.querySelector('.cc-msg.message')?.textContent")) === "Hello from fake Codex" && !(await stopShown(A)));
    await newChat(A);
    expect(await A.ev("document.querySelectorAll('.cc-msg').length")).toBe(0);
    await type(A, "slow two");
    await until(async () => (await A.ev("document.querySelector('.cc-msg.message')?.textContent")) === "Hello from fake Codex" ? false : (await stopShown(A)) && !!(await A.ev("document.querySelector('.cc-msg.message')?.textContent")));
    expect(await titles(A)).toEqual(["● slow two", "hello one"]);
    expect(await A.ev("document.querySelector('.cc-title-text').textContent")).toBe("● slow two");

    // a second tab sees the running chat, cannot start another turn, and gets a busy answer pointing at it
    const B = await tab();
    await B.open();
    expect(await stopShown(B)).toBe(true);
    expect(await B.ev("document.querySelector('.cc-msg.user').textContent")).toBe("slow two");
    const busy = await B.ev("fetch('/__cd/chat/send',{method:'POST',body:JSON.stringify({text:'second',provider:'codex'})}).then(async(r)=>({s:r.status,j:await r.json()}))");
    expect(busy.s).toBe(409);
    expect(busy.j.error).toContain("slow two");
    expect(typeof busy.j.activeConversationId).toBe("string");

    // close every viewer mid-turn, reopen: same running chat, partial text not duplicated
    await send("Target.closeTarget", { targetId: B.targetId });
    await send("Target.closeTarget", { targetId: A.targetId });
    const C = await tab();
    await C.open();
    expect(await stopShown(C)).toBe(true);
    expect(await C.ev("document.querySelectorAll('.cc-msg.message').length")).toBe(1);
    expect(await C.ev("document.querySelector('.cc-msg.message').textContent")).toBe("Hello from fake Codex".slice(0, await C.ev("document.querySelector('.cc-msg.message').textContent.length")));
    await C.ev("document.querySelector('.cc-form .stop').click()");
    await until(async () => !(await stopShown(C)));

    // reopen the first chat from the list, then delete it (two clicks on its trash icon; no Rename button exists)
    await C.ev("document.querySelector('.cc-title').click()");
    expect(await C.ev("!document.querySelector('.cc-convs .cc-menu').hidden && [...document.querySelectorAll('.cc-convs button')].every((b)=>b.textContent!=='Rename' && b.textContent!=='Delete')")).toBe(true);
    await row(C, "hello one", ".cc-open");
    await until(() => C.ev("document.querySelector('.cc-msg.user')?.textContent==='hello one'"));
    expect(await C.ev("document.querySelector('.cc-title-text').textContent")).toBe("hello one");
    expect(await C.ev("document.querySelector('.cc-convs .cc-menu').hidden")).toBe(true); // choosing a chat closes the list
    await row(C, "hello one", ".cc-trash");
    expect(await titles(C)).toContain("hello one"); // armed only
    await row(C, "hello one", ".cc-trash");
    await until(async () => !(await titles(C)).includes("hello one"));

    // restart the daemon mid-turn: the chat comes back interrupted, with partial output, and nothing is replayed
    await type(C, "slow three");
    await until(async () => (await stopShown(C)) && !!(await C.ev("document.querySelector('.cc-msg.message')?.textContent")));
    await Bun.sleep(400);
    daemon!.kill("SIGKILL"); await daemon!.exited;
    await until(() => C.ev("document.querySelector('.conn-status')?.textContent.includes('Reconnecting')"));
    expect(await C.ev("document.querySelector('#chat').textContent.includes('Connection to cdesign lost')")).toBe(false); // one indicator
    port = await start();
    const D = await tab();
    await D.open();
    expect(await stopShown(D)).toBe(false);
    expect(await D.ev("document.querySelector('.cc-note').textContent")).toContain("Interrupted");
    expect(await D.ev("document.querySelector('.cc-msg.message').textContent")).toContain("Hello");
    expect(await D.ev("document.querySelectorAll('.cc-msg.user').length")).toBe(2); // both turns of the chat, each once: nothing was replayed
  } finally {
    socket?.close(); browser?.kill(); await browser?.exited;
    daemon?.kill(); await daemon?.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);
