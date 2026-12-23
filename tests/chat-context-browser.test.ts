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

test.skipIf(!chrome)("browser: comments stack in the composer, Send delivers them with the guide, and the preview reloads after the agent edits it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-ctx-browser-"));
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
    await cmd("Page.navigate", { url: `http://${projectId(root)}.localhost:${port}/#design/pages/Page.tsx` });
    await until(() => ev("!!document.querySelector('#chat textarea') && !!document.querySelector('#fr').contentDocument?.querySelector('h1[data-cd-id]')"));
    /** Visual evidence for the reviewer when CDESIGN_SHOTS names a folder. */
    const shot = async (name: string) => { const out = process.env.CDESIGN_SHOTS; if (!out) return; const { data } = await cmd("Page.captureScreenshot", { format: "png" }); writeFileSync(join(out, name), Buffer.from(data, "base64")); };
    const chips = () => ev("[...document.querySelectorAll('.cc-chip:not(.pg)')].map((c) => (c.classList.contains('sel') ? 'sel:' : 'cm:') + c.textContent.trim())");

    // the open page is listed on its own chip; nothing selected yet is fine
    await Bun.sleep(1200);
    expect(await chips()).toEqual([]);
    expect(await ev("document.querySelector('.cc-chip.pg')?.textContent")).toBe("Page.tsx");

    // select the heading in the preview: a blue element chip shows tag and text
    await ev("document.querySelector('#sel').click()");
    await ev("document.querySelector('#fr').contentDocument.querySelector('h1').click()");
    await until(async () => (await chips()).some((c: string) => c.startsWith("sel:")));
    expect((await chips()).find((c: string) => c.startsWith("sel:"))).toStartWith("sel:h1");

    // × on the element chip clears the selection
    await ev("document.querySelector('.cc-chip.sel button:not(.cc-chip-go)').click()");
    await until(async () => (await chips()).length === 0);

    // A project-wide comment update from outside this tab stays a draft and is counted in one purple chip.
    const base = `http://${projectId(root)}.localhost:${port}`;
    const made = await (await fetch(`${base}/__cd/comments`, { method: "POST", body: JSON.stringify({ file: "design/pages/Page.tsx", cdId: "2:1", selector: "h1.t", text: "Larger heading" }) })).json() as any;
    await until(async () => (await chips()).includes("cm:1 comment"));
    expect((await (await fetch(`${base}/__cd/comments`)).json() as any[]).find((c) => c.id === made.id).status).toBe("draft");

    // Saving a comment in the preview with Add only stacks it: nothing is sent until Send is pressed.
    await ev("{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'Please do these');t.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#mode').click()}");
    // One synchronous step per attempt: a live reload of the preview between steps would otherwise drop the popover.
    const addComment = async (text: string, button = ".go") => {
      await until(() => ev("(() => {const d=document.querySelector('#fr')?.contentDocument;const heading=d?.querySelector('h1[data-cd-id]');if(!heading)return false;heading.click();const p=d.querySelector('.__cd-pop');" +
        "if(!p||[...p.querySelectorAll('button')].map((b)=>b.textContent).join()!=='Cancel,Add,Apply')return false;" +
        "p.querySelector('textarea').value=" + JSON.stringify(text) + ";p.querySelector(" + JSON.stringify(button) + ").click();return true})()"));
    };
    await addComment("design-edit now");
    const comments = () => fetch(`${base}/__cd/comments`).then((r) => r.json()) as Promise<any[]>;
    await until(async () => (await chips()).includes("cm:2 comments"));
    await Bun.sleep(300);
    const prompts = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.method === "turn/start") : [];
    expect(prompts()).toHaveLength(0);
    expect((await comments()).every((c) => c.status === "draft")).toBe(true);
    expect(await ev("document.querySelector('#chat textarea').value")).toBe("Please do these");

    // Send delivers every stacked comment with the guide to apply them and mark them done.
    await ev("document.querySelector('.cc-form .go').click()");
    await until(() => prompts().length === 1);
    const delivered = (await comments()).find((c) => c.text === "design-edit now");
    const prompt = prompts()[0].params.input[0].text as string;
    expect(prompt).toStartWith("Please do these");
    expect(prompt).toContain(`Comment ${delivered.id} on design/pages/Page.tsx at 2:1`);
    expect(prompt).toContain(`Comment ${made.id} on design/pages/Page.tsx at 2:1`);
    expect(prompt).toContain(`cdesign resolve ${made.id} ${delivered.id}`);
    expect((await comments()).map((c) => c.status)).toEqual(["sent", "sent"]);
    await until(() => ev("document.querySelector('#fr').contentDocument?.querySelector('h1')?.textContent==='Edited'"));
    await until(async () => !(await (await fetch(`${base}/__cd/chat`)).json() as any).busy);
    expect(await chips().then((c: string[]) => c.filter((x) => x.startsWith("cm:")))).toEqual([]);

    // The sent turn lists what the server recorded: the page and both comments, outside the bubble.
    expect(await ev("document.querySelector('.cc-sent summary').textContent")).toBe("Sent with 3 references");
    expect(await ev("document.querySelector('.cc-msg.user').textContent")).toBe("Please do these");

    await ev("document.querySelector('.cc-sent summary').click()");
    await until(() => ev("document.querySelectorAll('.cc-sent li').length === 3"));
    await shot("sent-context.png");

    // A comment left out of one send stays a draft and is not delivered.
    await addComment("Not this one");
    await until(async () => (await chips()).includes("cm:1 comment"));

    // With no message typed, the comments alone are enough.
    await addComment("Use the brand color");
    await until(async () => (await chips()).includes("cm:2 comments"));
    await ev("document.querySelector('button.cc-chip.cm').click()");
    await shot("context-summary.png");
    await ev("document.querySelector('[aria-label=\"Leave out comment: Not this one\"]').click()");
    await until(async () => (await chips()).includes("cm:1 comment"));
    await ev("document.querySelector('.cc-form .go').click()");
    await until(() => prompts().length === 2);
    expect(prompts()[1].params.input[0].text).toStartWith("Apply the attached comments.");
    expect(prompts()[1].params.input[0].text).toContain("Use the brand color");
    expect(prompts()[1].params.input[0].text).not.toContain("Not this one");
    await until(async () => !(await (await fetch(`${base}/__cd/chat`)).json() as any).busy);
    const skipped = (await comments()).find((c) => c.text === "Not this one");
    expect(skipped.status).toBe("draft");
    await fetch(`${base}/__cd/comments/${skipped.id}/delete`, { method: "POST" });

    await until(() => ev("!document.querySelector('#chat .cc-form .stop')?.offsetParent"));

    // Apply saves the comment and sends that one comment alone, leaving the composer draft untouched.
    await ev("{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'keep me');t.dispatchEvent(new Event('input',{bubbles:true}))}");
    await addComment("Apply me now", ".apply");
    await until(() => prompts().length === 3);
    const applied = (await comments()).find((c) => c.text === "Apply me now");
    const third = prompts()[2].params.input[0].text as string;
    expect(third).toStartWith("Apply this comment: Apply me now");
    expect(third).toContain(`cdesign resolve ${applied.id}`);
    expect(third).not.toContain("Use the brand color");
    expect(applied.status).toBe("sent");
    expect(await ev("document.querySelector('#chat textarea').value")).toBe("keep me");
    await until(async () => !(await (await fetch(`${base}/__cd/chat`)).json() as any).busy);
    await until(() => ev("!document.querySelector('#chat .cc-form .stop')?.offsetParent"));

    // A→B→Send with reversed response timing: A's write is held back so it lands after B; the turn carries B once, never A.
    await ev("window.__realFetch=window.__realFetch||fetch;window.fetch=(u,o)=>String(u).includes('/__cd/selection')&&String(o?.body).includes('\"2:1\"')?new Promise((r)=>setTimeout(r,1200)).then(()=>__realFetch(u,o)):__realFetch(u,o)");
    await ev("document.querySelector('#sel').click()");
    const setText = (t: string) => ev("{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t," + JSON.stringify(t) + ");t.dispatchEvent(new Event('input',{bubbles:true}))}");
    await until(() => ev("(() => {const d=document.querySelector('#fr').contentDocument;const h=d?.querySelector('h1[data-cd-id]'),p=d?.querySelector('p[data-cd-id]');if(!h||!p)return false;h.click();p.click();return true})()"));
    await setText("which one");
    await ev("document.querySelector('.cc-form .go').click()");
    await until(() => prompts().length === 4);
    const fourth = prompts()[3].params.input[0].text as string;
    expect(fourth).toStartWith("which one");
    expect(fourth.match(/Selected element/g)).toHaveLength(1);
    expect(fourth).toContain("design/pages/Page.tsx at 3:1 <p>");
    expect(fourth).not.toContain("at 2:1 <h1>");
    expect(((await (await fetch(`${base}/__cd/page`)).json()) as any).selection?.cdId).toBe("3:1");
    await until(async () => !(await (await fetch(`${base}/__cd/chat`)).json() as any).busy);
    await until(() => ev("!document.querySelector('#chat .cc-form .stop')?.offsetParent"));

    // Context that cannot be confirmed sends nothing, keeps the draft and offers Retry and Send without selection.
    await ev("window.fetch=(u,o)=>String(u).includes('/__cd/chat/context')?Promise.reject(new TypeError('offline')):__realFetch(u,o)");
    await setText("after a failure");
    await ev("document.querySelector('.cc-form .go').click()");
    await until(() => ev("[...document.querySelectorAll('.cc-note button')].some((b)=>b.textContent==='Send without selection')"));
    await Bun.sleep(300);
    expect(prompts()).toHaveLength(4);
    expect(await ev("document.querySelector('#chat textarea').value")).toBe("after a failure");
    await shot("ctx-failed.png");
    await ev("window.fetch=__realFetch");
    await ev("[...document.querySelectorAll('.cc-note button')].find((b)=>b.textContent==='Retry').click()");
    await until(() => prompts().length === 5);
    expect(prompts()[4].params.input[0].text).toStartWith("after a failure");
    expect(prompts()[4].params.input[0].text).toContain("at 3:1 <p>");
    await until(async () => !(await (await fetch(`${base}/__cd/chat`)).json() as any).busy);
    await until(() => ev("!document.querySelector('#chat .cc-form .stop')?.offsetParent"));

    await ev("window.fetch=(u,o)=>String(u).includes('/__cd/chat/context')?Promise.reject(new TypeError('offline')):__realFetch(u,o)");
    await setText("skip it");
    await ev("document.querySelector('.cc-form .go').click()");
    await until(() => ev("[...document.querySelectorAll('.cc-note button')].some((b)=>b.textContent==='Send without selection')"));
    await ev("[...document.querySelectorAll('.cc-note button')].find((b)=>b.textContent==='Send without selection').click()");
    await until(() => prompts().length === 6);
    expect(prompts()[5].params.input[0].text).toStartWith("skip it");
    expect(prompts()[5].params.input[0].text).not.toContain("Selected element");
    await ev("window.fetch=__realFetch");
    const idle = async () => { await until(async () => !(await (await fetch(`${base}/__cd/chat`)).json() as any).busy); await until(() => ev("!document.querySelector('#chat .cc-form .stop')?.offsetParent")); };
    const send_ = () => ev("document.querySelector('.cc-form .go').click()");
    const noteHas = (t: string) => until(() => ev(`document.querySelector('#chat').textContent.includes(${JSON.stringify(t)})`));
    const pick = (tag: string) => ev(`document.querySelector('#fr').contentDocument.querySelector('${tag}').click()`);
    const selChip = (tag: string) => until(async () => (await chips()).some((c: string) => c.startsWith("sel:" + tag)));
    const retry = () => ev("[...document.querySelectorAll('.cc-note button')].find((b)=>b.textContent==='Retry').click()");
    const slowContext = "window.fetch=(u,o)=>String(u).includes('/__cd/chat/context')?new Promise((r)=>setTimeout(r,2500)).then(()=>__realFetch(u,o)):__realFetch(u,o)";
    await idle();

    // A context read slower than the 1 s poll still sends: a poll never supersedes it.
    await ev(slowContext);
    await setText("delayed read");
    await send_();
    await until(() => prompts().length === 7);
    expect(prompts()[6].params.input[0].text).toStartWith("delayed read");
    await ev("window.fetch=__realFetch");
    await idle();

    // The latest selection write failed (network, then HTTP): the server still holds the previous target, so nothing is sent until Retry lands it.
    for (const [tag, fail, at, n] of [["em", "Promise.reject(new TypeError('offline'))", "4:1", 7], ["p", "Promise.resolve(new Response('{}',{status:500}))", "3:1", 8]] as const) {
      await ev(`window.fetch=(u,o)=>String(u).includes('/__cd/selection')?${fail}:__realFetch(u,o)`);
      await pick(tag);
      await setText("target " + tag);
      await send_();
      await noteHas("nothing was sent");
      await send_();
      await Bun.sleep(300);
      expect(prompts()).toHaveLength(n);
      expect(await ev("document.querySelector('#chat textarea').value")).toBe("target " + tag);
      await ev("window.fetch=__realFetch");
      await retry();
      await until(() => prompts().length === n + 1);
      expect(prompts()[n].params.input[0].text).toContain("at " + at + " <" + tag + ">");
      await idle();
      await selChip(tag);
    }

    // Dismissed stays dismissed through polls and a delayed read that still carries it; picking it again brings only it back.
    await ev("window.fetch=async(u,o)=>{const r=await __realFetch(u,o);if(String(u).includes('/__cd/chat/context'))window.__withP=await r.clone().text();return r}");
    await until(() => ev("window.__withP?.includes('3:1')"));
    const dismiss = async () => { await ev("document.querySelector('.cc-chip.sel button:not(.cc-chip-go)').click()"); await until(async () => !(await chips()).some((c: string) => c.startsWith("sel:"))); };
    await dismiss();
    await pick("em");
    await selChip("em");
    await dismiss();
    await ev("window.fetch=(u,o)=>String(u).includes('/__cd/chat/context')?new Promise((r)=>setTimeout(r,1500)).then(()=>new Response(__withP,{headers:{'content-type':'application/json'}})):__realFetch(u,o)");
    await Bun.sleep(3500);
    expect(await chips()).toEqual([]);
    await ev("window.fetch=__realFetch");
    await pick("p");
    await selChip("p");
    await Bun.sleep(1200);
    expect((await chips()).filter((c: string) => c.startsWith("sel:"))).toHaveLength(1);
    await setText("picked again");
    await send_();
    await until(() => prompts().length === 10);
    const again = prompts()[9].params.input[0].text as string;
    expect(again).toStartWith("picked again");
    expect(again.match(/Selected element/g)).toHaveLength(1);
    expect(again).toContain("at 3:1 <p>");
    await idle();

    // Switching chat within the same page while the read is in flight sends nothing and keeps the text and image.
    await ev("{const c=document.createElement('canvas');c.width=c.height=4;c.toBlob((b)=>{const d=new DataTransfer();d.items.add(new File([b],'a.png',{type:'image/png'}));const i=document.querySelector('#chat input[type=file]');i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}))})}");
    await until(() => ev("!!document.querySelector('.cc-att:not(.up):not(.err)')"));
    await ev(slowContext);
    const origin = await ev("document.querySelector('#chat .cc-row.on').dataset.id");
    const openRow = (which: string) => ev(`document.querySelector('#chat .cc-row${which} .cc-open').click()`);
    const value = () => ev("document.querySelector('#chat textarea').value");
    await setText("wrong chat");
    await send_();
    await ev("document.querySelector('#chat [aria-label=\"New chat\"]').click()");
    await noteHas("The chat changed");
    expect(prompts()).toHaveLength(10);
    // The new chat does not get the refused draft; it is back with the chat it was written in, image and all.
    await Bun.sleep(100);
    expect(await value()).toBe("");
    await openRow(`[data-id="${origin}"]`);
    await until(async () => (await value()) === "wrong chat");
    expect(await ev("document.querySelectorAll('.cc-att:not(.err)').length")).toBe(1);

    // Opening a saved chat mid-send is refused the same way.
    // The destination has a draft of its own, which must survive exactly: neither overwritten nor cleared.
    await ev(`document.querySelector('#chat [aria-label="New chat"]').click()`);
    await setText("a second saved chat");
    await send_();
    await until(() => prompts().length === 11);
    await idle();
    await until(() => ev(`!!document.querySelector('#chat .cc-row.on') && document.querySelector('#chat .cc-row.on').dataset.id !== '${origin}'`));
    const target = await ev("document.querySelector('#chat .cc-row.on').dataset.id");
    const open = async (id: string) => { await openRow(`[data-id="${id}"]`); await until(() => ev(`document.querySelector('#chat .cc-row.on')?.dataset.id === '${id}'`)); };
    await open(target);
    await setText("their own draft");

    // Comment popover draft survives a transient Escape close, and Feedback panel lists comments with turn links.
    await ev("document.querySelector('#mode').click()");
    await ev("document.querySelector('#fr').contentDocument.querySelector('h1').click()");
    await until(() => ev("!!document.querySelector('#fr').contentDocument.querySelector('.__cd-pop textarea')"));
    await ev("{const t=document.querySelector('#fr').contentDocument.querySelector('.__cd-pop textarea');t.value='Draft survives close';t.dispatchEvent(new Event('input',{bubbles:true}));t.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))}");
    await until(() => ev("!document.querySelector('#fr').contentDocument.querySelector('.__cd-pop')"));
    await ev("document.querySelector('#fr').contentDocument.querySelector('h1').click()");
    await until(() => ev("document.querySelector('#fr').contentDocument.querySelector('.__cd-pop textarea')?.value === 'Draft survives close'"));
    await ev("document.querySelector('#fr').contentDocument.querySelector('.__cd-pop .x').click()");
    await ev("document.querySelector('#feedback-toggle').click()");
    await until(() => ev("getComputedStyle(document.querySelector('#feedback')).display !== 'none'"));
    expect(await ev("document.querySelectorAll('#feedback .fb-item').length >= 1")).toBe(true);
    await ev("document.querySelector('#feedback-toggle').click()");
    await open(origin);
    await until(async () => (await value()) === "wrong chat");
    await send_();
    await openRow(`[data-id="${target}"]`);
    await noteHas("The chat changed");
    expect(prompts()).toHaveLength(11);
    await Bun.sleep(2000); // past the refused send handing its text back
    expect(await value()).toBe("their own draft");
    await openRow(`[data-id="${origin}"]`);
    await until(async () => (await value()) === "wrong chat");
    await ev("window.fetch=__realFetch");
  } finally {
    socket?.close(); browser?.kill(); daemon.kill();
    await Promise.allSettled([daemon.exited, browser?.exited]);
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);
