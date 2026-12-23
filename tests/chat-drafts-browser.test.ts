import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectId } from "../src/store";

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const cli = join(import.meta.dir, "../src/cli.ts");
const fixture = join(import.meta.dir, "fixtures/fake-codex.ts");
async function until<T>(fn: () => T | Promise<T>, timeout = 15000): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeout) { const v = await fn(); if (v) return v as NonNullable<T>; await Bun.sleep(30); }
  throw new Error("Timed out waiting for browser state");
}

test.skipIf(!chrome)("browser: pending text and images stay with the chat they were written in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-drafts-browser-"));
  const root = join(dir, "project"), home = join(dir, "home"), bin = join(dir, "bin"), profile = join(dir, "chrome"), log = join(dir, "codex.log");
  mkdirSync(root); mkdirSync(home); mkdirSync(bin); mkdirSync(join(root, "design/pages"), { recursive: true });
  writeFileSync(join(root, "design/pages/Page.tsx"), "export default () => <main>\n<h1 className=\"t\">Hi</h1>\n<p>Body</p>\n<em>Foot</em>\n</main>;");
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`); chmodSync(join(bin, "codex"), 0o755);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n"); chmodSync(join(bin, "claude"), 0o755); // Claude unusable: new chats would prefer it over the fake Codex
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300", FAKE_CODEX_LOG: log }, stdout: "ignore", stderr: "pipe" });
  let browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
  try {
    const { port } = await until(() => existsSync(join(home, "daemon.json")) ? JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) : null);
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
    await cmd("Page.navigate", { url: `http://${projectId(root)}.localhost:${port}/#design/pages/Page.tsx` });
    await until(() => ev("!!document.querySelector('#chat textarea') && !!document.querySelector('#fr').contentDocument?.querySelector('h1[data-cd-id]')"));
    const prompts = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.method === "turn/start") : [];
    const base = `http://${projectId(root)}.localhost:${port}`;
    const idle = async () => { await until(async () => !(await (await fetch(`${base}/__cd/chat`)).json() as any).busy); await until(() => ev("!document.querySelector('#chat .cc-form .stop')?.offsetParent")); };
    /** Page-side controls: every chat request is logged, and a path named in __hold waits until released. */
    const hook = () => ev(`window.__real=window.fetch;window.__hold={};window.__log=[];window.__gate=(path,reply)=>{let open;const wait=new Promise((r)=>open=r);__hold[path]={wait,reply};window.__release=()=>{delete __hold[path];open()}};
      window.fetch=async(u,o)=>{const path=String(u).split('?')[0].replace('/__cd/chat/','');const h=__hold[path];const entry={path,body:o?.body};__log.push(entry);if(h){await h.wait;if(h.reply)return new Response('{"error":"refused"}',{status:h.reply})}const r=await __real(u,o);if(path==='image')entry.id=(await r.clone().json()).id;return r}`);
    const text = () => ev("document.querySelector('#chat textarea').value");
    const setText = (t: string) => ev("{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t," + JSON.stringify(t) + ");t.dispatchEvent(new Event('input',{bubbles:true}))}");
    const names = () => ev("[...document.querySelectorAll('.cc-att img')].map((i)=>i.alt).join()");
    const ready = () => until(() => ev("!document.querySelector('.cc-att.up, .cc-att.err')"));
    const attach = (name: string) => ev(`new Promise((done)=>{const c=document.createElement('canvas');c.width=c.height=4;c.toBlob((b)=>{const d=new DataTransfer();d.items.add(new File([b],'${name}',{type:'image/png'}));const i=document.querySelector('#chat input[type=file]');i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}));done(true)})})`);
    const send_ = async () => { await until(() => ev("!document.querySelector('.cc-form .go')?.disabled")); await ev("document.querySelector('.cc-form .go').click()"); };
    const newChat = () => ev("document.querySelector('#chat [aria-label=\\\"New chat\\\"]').click()");
    const current = () => ev("document.querySelector('#chat .cc-row.on')?.dataset.id ?? ''");
    const open = async (id: string) => { await ev(`document.querySelector('#chat .cc-row[data-id="${id}"] .cc-open').click()`); await until(async () => (await current()) === id); };
    const draft = async (t: string, files: string) => { await until(async () => (await text()) === t && (await names()) === files); await Bun.sleep(150); expect([await text(), await names()]).toEqual([t, files]); };
    await hook();

    const saved = async (message: string) => { await setText(message); await send_(); await until(async () => (await current()) !== ""); await idle(); return (await current()) as string; };
    const a = await saved("first chat");
    await newChat();
    await until(async () => (await current()) === "");
    const b = await saved("second chat");

    // Two saved chats and the new-chat draft each keep their own text and images.
    await open(a); await setText("for a"); await attach("a.png"); await ready();
    await open(b); await draft("", ""); await setText("for b"); await attach("b.png"); await ready();
    await newChat(); await draft("", ""); await attach("new.png"); await ready();
    await open(a); await draft("for a", "a.png");
    await open(b); await draft("for b", "b.png");
    await newChat(); await draft("", "new.png");

    // Switching while an image uploads: it lands in its own chat, uploaded once.
    await open(a);
    await ev("__gate('image')");
    await attach("slow.png");
    await until(async () => (await names()) === "a.png,slow.png");
    await open(b); await draft("for b", "b.png");
    await ev("__release()");
    await Bun.sleep(300);
    await draft("for b", "b.png");
    await open(a); await draft("for a", "a.png,slow.png"); await ready();
    expect(await ev("__log.filter((x)=>x.path==='image').length")).toBe(4);

    // A Send refused late gives the images back to the chat they came from, whether the server or the chat switch refused it.
    for (const [path, reply] of [["send", 500], ["context", 0]] as const) {
      await ev(`__gate('${path}',${reply})`);
      const before = prompts().length;
      await send_();
      await draft("", "");
      await until(() => ev(`!!__hold['${path}']`));
      await Bun.sleep(300);
      await open(b); await draft("for b", "b.png");
      await ev("__release()");
      await Bun.sleep(600);
      await draft("for b", "b.png");
      expect(prompts()).toHaveLength(before);
      await open(a); await draft("for a", "a.png,slow.png"); await ready();
    }

    // What the other chat sends is only its own image.
    await open(b);
    await ready();
    const bImage = await ev("__log.filter((x)=>x.path==='image')[1].id");
    await ev("__log.length=0");
    const beforeSend = prompts().length;
    await send_();
    // Context collection can leave the daemon idle until the send reaches it.
    await until(() => prompts().length > beforeSend);
    await idle();
    expect(await ev("JSON.parse(__log.find((x)=>x.path==='send').body).images")).toEqual([bImage]);
    await draft("", "");
    await open(a); await draft("for a", "a.png,slow.png");

    // After a reload the reminder shows only where the images were.
    await ev("window.__beforeReload = 1");
    await cmd("Page.reload");
    await until(() => ev("document.readyState === 'complete' && !window.__beforeReload && !!document.querySelector('#chat textarea') && !!document.querySelector('#chat .cc-row.on')").catch(() => false));
    await until(() => ev("!!document.body?.textContent?.includes('Attach again: a.png, slow.png')"));
    await open(b);
    await until(() => ev("!document.body?.textContent?.includes('Attach again')"));
    await newChat();
    await until(() => ev("!!document.body?.textContent?.includes('Attach again: new.png')"));
  } finally {
    socket?.close(); browser?.kill(); daemon.kill();
    await Promise.allSettled([daemon.exited, browser?.exited]);
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);
