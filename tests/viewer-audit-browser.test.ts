import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectId } from "../src/store";
import { OVERFLOW_PROBE } from "./viewer-harness";

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const cli = join(import.meta.dir, "../src/cli.ts");

async function until<T>(fn: () => T | Promise<T>, timeout = 15000): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await Bun.sleep(30);
  }
  throw new Error("Timed out waiting for browser state");
}

test.skipIf(!chrome)("browser: Issue #11 mobile, desktop layout, canvas zoom/comment, and polish checks", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-audit-"));
  const home = join(root, ".cdesign/home");
  const profile = join(root, ".cdesign/chrome");
  mkdirSync(home, { recursive: true });
  const put = (file: string, body: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), body);
  };
  const init = Bun.spawnSync([process.execPath, cli, "init"], { cwd: root });
  expect(init.exitCode).toBe(0);

  put("design/pages/Home.tsx", 'import {useEffect, useState} from "react"; export default function Home(){const [h, setH] = useState(location.hash); useEffect(()=>{const f=()=>setH(location.hash); addEventListener("hashchange",f); return ()=>removeEventListener("hashchange",f);},[]); return <main style={{minHeight:"120vh"}}><button id="cta">Action {h}</button><nav style={{position:"fixed",bottom:0,left:0,right:0,height:48}}>Bottom Nav</nav></main>}');
  put("design/pages/Second.tsx", "export default function Second(){return <main><p>Second screen</p></main>}");
  put("design/flows/main.json", JSON.stringify({
    title: "Main Flow",
    frames: [
      { id: "home", title: "Home Screen With A Very Long Title For Truncation", page: "design/pages/Home.tsx", x: 0, y: 0, w: 402, h: 874 },
      { id: "second", title: "Second Step With A Very Long Title", page: "design/pages/Second.tsx", x: 482, y: 0, w: 402, h: 874 },
    ],
  }));

  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], {
    env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" },
    stdout: "ignore",
    stderr: "pipe",
  });

  let browser: ReturnType<typeof Bun.spawn> | undefined;
  let socket: WebSocket | undefined;

  try {
    const statePath = join(home, "daemon.json");
    const { port } = await until(() => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null));
    const base = `http://${projectId(root)}.localhost:${port}`;

    browser = Bun.spawn(
      [chrome!, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
      { stdout: "ignore", stderr: "pipe" }
    );
    const ws = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Chrome did not start")), 30000);
      (async () => {
        let buffer = "";
        for await (const chunk of browser!.stderr as ReadableStream<Uint8Array>) {
          buffer += new TextDecoder().decode(chunk);
          const match = buffer.match(/DevTools listening on (ws:\/\/\S+)/);
          if (match) { clearTimeout(timer); ok(match[1]); return; }
        }
      })().catch(fail);
    });
    socket = new WebSocket(ws);
    await new Promise<void>((ok, fail) => {
      socket!.onopen = () => ok();
      socket!.onerror = () => fail(new Error("CDP failed"));
    });

    const consoleErrors: string[] = [];
    let id = 0;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    socket.onmessage = (event) => {
      const m = JSON.parse(String(event.data));
      if (m.method === "Runtime.consoleAPICalled" && m.params?.type === "error") {
        consoleErrors.push(m.params.args.map((a: any) => a.value ?? a.description ?? "").join(" "));
      }
      if (m.method === "Runtime.exceptionThrown") {
        consoleErrors.push(m.params?.exceptionDetails?.text ?? "exception");
      }
      if (m.method === "Log.entryAdded" && m.params?.entry?.level === "error") {
        consoleErrors.push(m.params.entry.text ?? "log error");
      }
      const p = pending.get(m.id);
      if (p) {
        pending.delete(m.id);
        m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
      }
    };
    const send = (method: string, params: object = {}, sessionId?: string): Promise<any> =>
      new Promise((resolve, reject) => {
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
    const clickAt = async (x: number, y: number) => {
      await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    };

    await cmd("Page.enable");
    await cmd("Runtime.enable");
    await cmd("Log.enable");

    // 1. Desktop (998x800) checks on the canvas
    await cmd("Emulation.setDeviceMetricsOverride", { width: 998, height: 800, deviceScaleFactor: 1, mobile: false });
    await cmd("Page.navigate", { url: `${base}/#flow:main` });
    await until(() => ev("document.readyState==='complete' && document.querySelectorAll('.cv-canvas .frame').length === 2"));
    expect(await ev("document.querySelector('.tabs .tab.on')?.textContent")).toContain("Main Flow");
    expect(consoleErrors.some((e) => /ResizeObserver/i.test(e))).toBe(false);

    // The baseline's geometry probe reports a deliberate overflow and nothing once it is removed
    const offRight = async () => ((await ev(OVERFLOW_PROBE)) as { sel: string; kind: string }[]).filter((f) => f.sel.includes("cd-wide")).map((f) => f.kind);
    await ev("document.body.insertAdjacentHTML('beforeend', '<div id=cd-wide style=\"position:absolute;top:0;left:0;width:1600px;height:4px\"></div>')");
    expect(await offRight()).toContain("off-right");
    await ev("document.querySelector('#cd-wide').remove()");
    expect(await offRight()).toEqual([]);

    // Zoom in steps smoothly around content instead of jumping into empty space (keyboard: zoom has no toolbar buttons)
    const keyDown = (key: string, code: string, shiftKey = false) => ev(`window.dispatchEvent(new KeyboardEvent("keydown", ${JSON.stringify({ key, code, shiftKey, cancelable: true })}))`);
    await keyDown("!", "Digit1", true);
    const zoom = () => ev("parseFloat(document.querySelector('.cv-canvas').style.transform.slice(6))");
    const initialZoom = Number(await zoom());
    await keyDown("=", "Equal");
    const afterOne = Number(await zoom());
    expect(afterOne).toBeGreaterThan(initialZoom);
    expect(afterOne).toBeLessThan(initialZoom * 1.6);
    await keyDown("=", "Equal");
    expect(await ev(`(() => {
      const vr = document.querySelector('.cv-viewport').getBoundingClientRect();
      return [...document.querySelectorAll('.cv-canvas .frame')].some(n => {
        const r = n.getBoundingClientRect();
        return r.right > vr.left && r.left < vr.right && r.bottom > vr.top && r.top < vr.bottom;
      });
    })()`)).toBe(true);
    // The canvas toolbar stays inside the viewport
    expect(await ev("(() => { const r = document.querySelector('.cv-toolbar').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })()")).toBe(true);

    // Comment tool on an element inside a frame opens .board-comment instead of navigating
    await keyDown("!", "Digit1", true);
    await until(() => ev("!!document.querySelector('.frame[data-frame=home] iframe')?.contentDocument?.querySelector('#cta')"));
    await ev("document.querySelector('.cv-toolbar button[aria-label=Comment]').click()");
    const ctaPos = await ev(`(() => {
      const f = document.querySelector('.frame[data-frame=home] iframe');
      const fr = f.getBoundingClientRect(), z = fr.width / f.offsetWidth;
      const r = f.contentDocument.querySelector('#cta').getBoundingClientRect();
      return { x: fr.left + (r.left + r.width / 2) * z, y: fr.top + (r.top + r.height / 2) * z };
    })()`);
    await clickAt(ctaPos.x, ctaPos.y);
    await until(() => ev("!!document.querySelector('.board-comment textarea')"));
    expect(await ev("location.hash")).toBe("#flow:main");
    expect(await ev("[...document.querySelectorAll('.board-comment .grp button')].map(b => b.textContent)")).toEqual(["Cancel", "Add", "Apply"]);
    await ev("document.querySelector('.board-comment .cancel').click()");
    await ev("document.querySelector('.cv-toolbar button[aria-label=Select]').click()");

    // Issue #32: offline layout saves stay visibly pending; Retry lands them once; external edits surface as a conflict
    const flowFile = join(root, "design/flows/main.json");
    const diskX = () => JSON.parse(readFileSync(flowFile, "utf8")).frames.map((f: any) => f.x);
    await ev(`(() => { const f = window.fetch; window.__offline = false; window.fetch = (u, o) => window.__offline && String(u).startsWith('/__cd/flows') && (window.__offline !== 'post' || o?.method === 'POST') ? Promise.reject(new TypeError('Failed to fetch')) : f(u, o); })()`);
    const dragSecond = async (dx: number) => {
      const p = await ev(`(() => { const r = document.querySelector('.frame[data-frame=second] .frame-label').getBoundingClientRect(); return { x: r.left + 8, y: r.top + r.height / 2 }; })()`);
      await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 5; i++) await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x + (dx * i) / 5, y: p.y, button: "left", buttons: 1 });
      await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x + dx, y: p.y, button: "left", clickCount: 1 });
    };
    const before = diskX();
    await ev("window.__offline = true");
    await dragSecond(60);
    await until(() => ev("document.querySelector('.flow-save.unsaved')?.textContent.includes('Unsaved')"));
    expect(diskX()).toEqual(before);
    const viewX = await ev("parseFloat(document.querySelector('.frame[data-frame=second]').style.left)");
    expect(viewX).toBeGreaterThan(before[1]);
    await ev("window.__offline = false");
    await ev("document.querySelector('.flow-save button').click()");
    await until(() => ev("!document.querySelector('.flow-save')"));
    expect(diskX()).toEqual([before[0], viewX]);
    expect(JSON.parse(readFileSync(flowFile, "utf8")).frames).toHaveLength(2);

    await ev("window.__offline = 'post'"); // saves fail while the SSE refetch still gets through
    await dragSecond(40);
    await until(() => ev("!!document.querySelector('.flow-save.unsaved')"));
    const external = JSON.parse(readFileSync(flowFile, "utf8"));
    external.frames[0].y = 33;
    writeFileSync(flowFile, JSON.stringify(external));
    // The SSE echo of the other write already marks the conflict, on the tab too; nothing can retry past it
    await until(() => ev("!!document.querySelector('.flow-save.conflict') && !!document.querySelector('.flow-mark')"));
    await ev("window.__offline = false");
    expect(JSON.parse(readFileSync(flowFile, "utf8")).frames[0].y).toBe(33);
    await cmd("Page.captureScreenshot", { format: "png" }).then((r) => process.env.CDESIGN_EVIDENCE && writeFileSync(join(process.env.CDESIGN_EVIDENCE, "flow-save-conflict.png"), Buffer.from(r.data, "base64")));
    await ev("[...document.querySelectorAll('.flow-save button')].find(b => b.textContent === 'Reload').click()");
    await until(() => ev("!document.querySelector('.flow-save') && parseFloat(document.querySelector('.frame[data-frame=second]').style.left) === " + viewX));
    expect(await ev("parseFloat(document.querySelector('.frame[data-frame=home]').style.top)")).toBe(33);

    // Open the Home frame as a full page
    await ev("document.querySelector('.frame[data-frame=home] .frame-acts button[aria-label^=Open]').click()");
    await until(() => ev("!!document.querySelector('#fr')?.contentDocument?.querySelector('#cta')"));

    // Phone detail view at 998px: no topbar overflow & single-line #dev
    await ev("document.querySelector('#w button[data-w=phone]').click()");
    await until(() => ev("document.body.classList.contains('phone')"));
    expect(await ev("document.querySelector('#mode').getBoundingClientRect().right <= innerWidth")).toBe(true);
    expect(await ev("document.querySelector('#dev').getBoundingClientRect().height <= 30")).toBe(true);

    // Rotated phone fits inside #stage without overflowing
    await ev("document.querySelector('#rot').click()");
    await Bun.sleep(50);
    expect(await ev("document.querySelector('#d1').getBoundingClientRect().right <= document.querySelector('#stage').getBoundingClientRect().right + 2")).toBe(true);
    await ev("document.querySelector('#rot').click()");

    // Tablet (768px) fits inside #stage without overflowing
    await ev("document.querySelector('#w button[data-w=\"768px\"]').click()");
    await until(() => ev("document.body.classList.contains('tablet')"));
    await Bun.sleep(50);
    expect(await ev("document.querySelector('#d1').getBoundingClientRect().right <= document.querySelector('#stage').getBoundingClientRect().right + 2")).toBe(true);

    // Responsive #dim sits below #fr (no overlap)
    await ev("document.querySelector('#w button[data-w=resp]').click()");
    await until(() => ev("document.body.classList.contains('resp')"));
    expect(await ev("document.querySelector('#dim').getBoundingClientRect().top >= document.querySelector('#fr').getBoundingClientRect().bottom")).toBe(true);

    // Split mode syncs hash state between #fr and #fr2
    await ev("document.querySelector('#w button[data-w=split]').click()");
    await until(() => ev("document.body.classList.contains('split') && !!document.querySelector('#fr2')?.contentDocument?.querySelector('#cta')"));
    await ev("document.querySelector('#fr').contentWindow.location.hash = '#step2'");
    await until(() => ev("document.querySelector('#fr2').contentWindow.location.hash === '#step2'"));

    // Tunnel button.on contrast in dark mode
    await ev("document.documentElement.dataset.theme = 'dark'");
    const tunnelColor = await ev(`(() => {
      const b = document.querySelector('#tunnel');
      b.classList.add('on');
      const c = getComputedStyle(b).color;
      b.classList.remove('on');
      return c;
    })()`);
    expect(tunnelColor).not.toBe("rgb(0, 0, 0)");

    // Files: the top bar's file tree button (full-page view only) swaps the chat for the filterable tree
    await ev("document.querySelector('#tl').click()");
    await until(() => ev("!document.body.classList.contains('hl')"));
    await ev("document.querySelector('#files-toggle').click()");
    expect(await ev("document.querySelector('#files-toggle').getAttribute('aria-pressed')")).toBe("true");
    await ev("{const i=document.querySelector('.file-filter'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'Second'); i.dispatchEvent(new Event('input',{bubbles:true}));}");
    await until(() => ev("document.querySelectorAll('#files button.f').length === 1"));
    expect(await ev("document.querySelector('#files button.f').title")).toBe("design/pages/Second.tsx");
    await ev("document.querySelector('#w button[data-w=\"100%\"]').click()");
    await ev("document.querySelector('#files button.f').click()");
    await until(() => ev("decodeURIComponent(location.hash.slice(1)) === 'design/pages/Second.tsx'"));
    await ev("document.querySelector('#files-toggle').click()");
    await until(() => ev("getComputedStyle(document.querySelector('#chat')).display !== 'none'"));

    // 2. Mobile (390x844) checks: the page fills the width above the bottom bar
    await cmd("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await ev("document.querySelector('#w button[data-w=phone]').click()");
    await ev("if (!document.querySelector('#fit').classList.contains('on')) document.querySelector('#fit').click()");
    await Bun.sleep(50);

    // Full width mobile preview (no 281px shrink)
    expect(await ev("document.querySelector('#d1').getBoundingClientRect().width")).toBeGreaterThanOrEqual(380);
    expect(await ev("document.querySelector('#fr').getBoundingClientRect().width")).toBeGreaterThanOrEqual(380);

    // A real tap on the chat pill opens the chat sheet; the close button collapses it back into the bar
    const pill = await ev(`(() => {
      const r = document.querySelector('#chat textarea').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await clickAt(pill.x, pill.y);
    await until(() => ev("!document.body.classList.contains('hl') && !document.querySelector('#lside').classList.contains('minimized')"));
    expect(await ev("document.activeElement === document.querySelector('#chat textarea')")).toBe(true);
    await ev("document.querySelector('.cc-close').click()");
    await until(() => ev("document.body.classList.contains('hl') && document.querySelector('#lside').classList.contains('minimized')"));

    await cmd("Emulation.setDeviceMetricsOverride", { width: 998, height: 800, deviceScaleFactor: 1, mobile: false });
    // Dialogs opened from the project menu give focus back to the menu button
    const shiftTab = () => cmd("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    await ev("location.hash = '#flow:main'");
    await until(() => ev("document.querySelectorAll('.cv-canvas .frame').length === 2"));
    for (const [item, dialog] of [["#share", "#share-dialog"], ["#tunnel", "#tunnel-dialog"]]) {
      await ev("document.querySelector('#project-tools-toggle').click()");
      await ev(`document.querySelector('${item}').focus(); document.querySelector('${item}').click()`);
      await until(() => ev(`document.querySelector('${dialog}').open`));
      await ev(`document.querySelector('${dialog}').close()`);
      await until(() => ev("document.activeElement?.id === 'project-tools-toggle'"));
    }
    // Escape in the canvas menu returns to its button, and a keyboard focus ring is visible
    // The dialogs can leave the route and canvas still settling: wait for both before using the menu
    await until(() => ev("location.hash === '#flow:main' && !!document.querySelector('.cv-menu-btn')"));
    await ev("document.querySelector('.cv-menu-btn').click()");
    await until(() => ev("!!document.querySelector('.cv-menu')"));
    await ev("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
    await until(() => ev("!document.querySelector('.cv-menu') && document.activeElement?.classList.contains('cv-menu-btn')"));
    await shiftTab();
    expect(await ev("getComputedStyle(document.activeElement).outlineStyle")).toBe("solid");
    // Toolbar and top bar controls share their sizes; phones never scroll the page sideways
    expect(await ev("[...document.querySelectorAll('.cv-toolbar button')].every((b) => b.offsetWidth === 32 && b.offsetHeight === 32)")).toBe(true);
    expect(await ev("[...document.querySelectorAll('.viewer-bar button.ic')].filter((b) => b.offsetParent).every((b) => b.offsetHeight === 28)")).toBe(true);
    await cmd("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await ev("location.hash = '#components'");
    await until(() => ev("!!document.querySelector('#cmp .cmp-head')"));
    expect(await ev("document.documentElement.scrollWidth <= document.documentElement.clientWidth")).toBe(true);
    await cmd("Emulation.setDeviceMetricsOverride", { width: 998, height: 800, deviceScaleFactor: 1, mobile: false });

    // Revisiting a page by hash after Back reloads it: Back restores the iframe's earlier history entry
    await cmd("Emulation.setDeviceMetricsOverride", { width: 998, height: 800, deviceScaleFactor: 1, mobile: false });
    for (let i = 0; i < 2; i++) {
      await ev("location.hash = '#flow:main'");
      await until(() => ev("document.querySelectorAll('.cv-canvas .frame').length === 2"));
      await ev("location.hash = '#design/pages/Home.tsx'");
      await until(() => ev("!!document.querySelector('#fr')?.contentDocument?.querySelector('#cta')"));
      await ev("history.back()");
      // Joint history (iframe entries) decides where Back lands; all that matters is that it left the page.
      await until(() => ev("location.hash !== '#design/pages/Home.tsx'"));
    }

    // Search and commands: Ctrl or ⌘+K, one dialog, results told apart by flow and state, Escape restores focus
    put("design/flows/alt.json", JSON.stringify({ title: "Alt Flow", frames: [{ id: "sheet", title: "Home Screen With A Very Long Title For Truncation", page: "design/pages/Home.tsx#sheet", x: 0, y: 0, w: 402, h: 874 }] }));
    await ev("location.hash = '#flow:main'");
    await until(() => ev("document.querySelectorAll('.tabs [role=tab]').length === 2"));
    const press = async (key: string, code: string, vk: number) => {
      for (const type of ["keyDown", "keyUp"]) await cmd("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: vk });
    };
    const chord = (key: string, mods: string) => ev(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "${key}", ${mods}, bubbles: true, cancelable: true }))`);
    const type = (text: string) => ev(`(() => { const i = document.querySelector('#palette input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(i, ${JSON.stringify(text)}); i.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    for (const mod of ["ctrlKey: true", "metaKey: true"]) {
      await ev("document.querySelector('.tabs [role=tab]').focus()");
      await chord("k", mod);
      await until(() => ev("document.querySelector('#palette[open] input') === document.activeElement"));
      await press("Escape", "Escape", 27);
      // Escape restores native focus before the queued close event clears the search view.
      await until(() => ev("!document.querySelector('#palette').open && !document.querySelector('#palette input') && document.activeElement?.getAttribute('role') === 'tab'"));
    }
    // Keys typed into the composer stay there
    await ev("(() => { const t = document.createElement('textarea'); t.id = 'cd-typing'; document.body.append(t); t.focus(); })()");
    for (const key of ["m", "?", "p"]) await chord(key, "ctrlKey: false");
    expect(await ev("location.hash === '#flow:main' && !document.querySelector('#palette').open")).toBe(true);
    await ev("document.querySelector('#cd-typing').remove()");
    await chord("?", "shiftKey: true");
    await until(() => ev("document.querySelector('#palette[open] .pal-ref')?.textContent.includes('Fit all frames')"));
    await press("Escape", "Escape", 27);
    await until(() => ev("!document.querySelector('#palette').open && !document.querySelector('.pal-ref')"));
    await chord("k", "ctrlKey: true");
    await until(() => ev("!!document.querySelector('#palette[open] input')"));
    await type("very long title");
    const details = () => ev("[...document.querySelectorAll('#pal-list [role=option] em')].map((e) => e.textContent).join('|')");
    await until(async () => String(await details()).includes("Alt Flow · design/pages/Home.tsx #sheet"));
    expect(await details()).toContain("Main Flow · design/pages/Home.tsx");
    await ev("document.querySelector('[data-item=\"frame:alt:sheet\"]').click()");
    await until(() => ev("location.hash === '#flow:alt' && !!document.querySelector('.tabs [aria-selected=true]')?.textContent.includes('Alt Flow') && !document.querySelector('[aria-label=\"Fit selected frame\"]').disabled"));
    await ev("history.back()");
    await until(() => ev("location.hash === '#flow:main'"));

    // Tabs: keyboard menu, pin and order kept in this browser, never in the flow files
    const tabNames = () => ev("[...document.querySelectorAll('.tabs [role=tab] > span')].map((e) => e.textContent).join()");
    const flowFileContent = readFileSync(join(root, "design/flows/main.json"), "utf8");
    expect(await tabNames()).toBe("Alt Flow,Main Flow");
    await ev("document.querySelector('[data-tab=main]').focus()");
    await chord("F10", "shiftKey: true");
    await until(() => ev("document.activeElement?.textContent === 'Rename'"));
    await chord("ArrowDown", "shiftKey: false");
    await ev("document.activeElement.click()");
    await until(async () => (await tabNames()) === "Main Flow,Alt Flow");
    expect(await ev("document.activeElement?.getAttribute('data-tab')")).toBe("main");
    await chord("ArrowRight", "shiftKey: false");
    expect(await ev("document.activeElement?.getAttribute('data-tab')")).toBe("alt");
    expect(readFileSync(join(root, "design/flows/main.json"), "utf8")).toBe(flowFileContent);
    await cmd("Page.reload");
    await until(async () => (await tabNames()) === "Main Flow,Alt Flow");

    // #38: zoom % control, pointer-anchored zoom, parent/child & invalidated selection, and Preview reset to #state
    await until(() => ev("!!document.querySelector('.cv-zoom-btn')"));
    await ev("document.querySelector('.cv-zoom-btn').click()");
    await until(() => ev("!!document.querySelector('.cv-zoom-menu [data-zoom=\"100\"]')"));
    await ev("document.querySelector('.cv-zoom-menu [data-zoom=\"100\"]').click()");
    await until(() => ev("document.querySelector('.cv-zoom-btn')?.textContent === '100%'"));
    await ev("document.querySelector('.cv-zoom-btn').click()");
    await until(() => ev("!!document.querySelector('.cv-zoom-menu')"));
    await press("Escape", "Escape", 27);
    await until(() => ev("!document.querySelector('.cv-zoom-menu') && document.activeElement?.classList.contains('cv-zoom-btn')"));
    // Pointer-anchored zoom keeps the canvas point under the pointer stationary
    const anchored = await ev(`(() => {
      const vp = document.querySelector('.cv-viewport'), cv = document.querySelector('.cv-canvas');
      const vr = vp.getBoundingClientRect();
      const px = vr.left + 320, py = vr.top + 260;
      const before = cv.getBoundingClientRect();
      const z0 = Number(cv.style.transform.match(/scale\\(([^)]+)\\)/)[1]);
      const u0 = (px - before.left) / z0, v0 = (py - before.top) / z0;
      vp.dispatchEvent(new WheelEvent('wheel', { clientX: px, clientY: py, deltaY: -30, ctrlKey: true, bubbles: true, cancelable: true }));
      const after = cv.getBoundingClientRect();
      const z1 = Number(cv.style.transform.match(/scale\\(([^)]+)\\)/)[1]);
      return { zoomed: z1 > z0, dx: Math.abs((after.left + u0 * z1) - px), dy: Math.abs((after.top + v0 * z1) - py) };
    })()`);
    expect(anchored.zoomed).toBe(true);
    expect(anchored.dx).toBeLessThan(1.5);
    expect(anchored.dy).toBeLessThan(1.5);
    // Fit all from the zoom menu so the frames are centered and in view before picking elements
    await ev("document.querySelector('.cv-zoom-btn').click()");
    await until(() => ev("!!document.querySelector('.cv-zoom-menu')"));
    await ev("[...document.querySelectorAll('.cv-zoom-menu button')].find((b) => b.textContent.includes('Fit all')).click()");
    await until(() => ev("!!document.querySelector('[data-frame=home] iframe')?.contentDocument?.querySelector('#cta')"));
    const ctaPoint = await ev(`(() => {
      const f = document.querySelector('[data-frame=home] iframe');
      const fr = f.getBoundingClientRect(), r = f.contentDocument.querySelector('#cta').getBoundingClientRect();
      const s = fr.width / f.clientWidth;
      return { x: fr.left + (r.left + r.width / 2) * s, y: fr.top + (r.top + r.height / 2) * s };
    })()`);
    await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: ctaPoint.x, y: ctaPoint.y, button: "left", buttons: 1, clickCount: 1 });
    await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: ctaPoint.x, y: ctaPoint.y, button: "left", clickCount: 1 });
    await until(() => ev("document.querySelector('.cv-sel-bar .cv-sel-meta')?.textContent.startsWith('<button>')"));
    await ev("document.querySelector('.cv-sel-bar [aria-label=\"Select parent element\"]').click()");
    await until(() => ev("document.querySelector('.cv-sel-bar .cv-sel-meta')?.textContent.startsWith('<main>')"));
    await ev("document.querySelector('.cv-sel-bar [aria-label=\"Select child element\"]').click()");
    await until(() => ev("document.querySelector('.cv-sel-bar .cv-sel-meta')?.textContent.startsWith('<button>')"));
    // Removing the picked element marks the selection as invalidated; empty click clears it
    await ev("document.querySelector('[data-frame=home] iframe').contentDocument.querySelector('#cta').remove()");
    await until(() => ev("!!document.querySelector('.cv-sel-bar.stale')"));
    const emptyPt = await ev("(() => { const r = document.querySelector('.cv-viewport').getBoundingClientRect(); return { x: r.left + 8, y: r.top + 8 }; })()");
    await cmd("Input.dispatchMouseEvent", { type: "mousePressed", ...emptyPt, button: "left", buttons: 1, clickCount: 1 });
    await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", ...emptyPt, button: "left", clickCount: 1 });
    await until(() => ev("!document.querySelector('.cv-sel-bar')"));
    // Preview mode + Reset restores saved #state
    await ev("location.hash = '#flow:alt'");
    await until(() => ev("document.querySelector('[data-frame=sheet] iframe')?.contentDocument?.querySelector('#cta')?.textContent.includes('#sheet')"));
    await ev("document.querySelector('.cv-modes button[aria-label=\"Preview\"]').click()");
    await until(() => ev("!!document.querySelector('.cv-reset-btn')"));
    await ev("document.querySelector('[data-frame=sheet] iframe').contentWindow.location.hash = '#changed'");
    await until(() => ev("document.querySelector('[data-frame=sheet] iframe')?.contentDocument?.querySelector('#cta')?.textContent.includes('#changed')"));
    await ev("document.querySelector('.cv-reset-btn').click()");
    await until(() => ev("document.querySelector('[data-frame=sheet] iframe')?.contentDocument?.querySelector('#cta')?.textContent.includes('#sheet')"));

    // #39: multi-frame Shift selection, keyboard nudge, undo/redo, duplicate/remove without touching source files
    await ev("location.hash = '#flow:main'");
    await ev("document.querySelector('.cv-modes button[aria-label=\"Design\"]').click()");
    await until(() => ev("document.querySelectorAll('.cv-canvas .frame').length === 2"));
    await ev("document.querySelector('[data-frame=home] .frame-name').focus(); document.querySelector('[data-frame=home] .frame-name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))");
    await until(() => ev("document.querySelector('.cv-layout-bar .cv-sel-meta')?.textContent === '1 frame'"));
    await ev("document.querySelector('[data-frame=second] .frame-name').focus(); document.querySelector('[data-frame=second] .frame-name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }))");
    await until(() => ev("document.querySelector('.cv-layout-bar .cv-sel-meta')?.textContent === '2 frames'"));
    const yBefore = await ev("[...document.querySelectorAll('.cv-canvas .frame')].map((f) => parseInt(f.style.top, 10))");
    await ev("document.querySelector('.cv-viewport').focus()");
    await chord("ArrowDown", "shiftKey: true");
    await until(async () => JSON.stringify(await ev("[...document.querySelectorAll('.cv-canvas .frame')].map((f) => parseInt(f.style.top, 10))")) === JSON.stringify(yBefore.map((y: number) => y + 10)));
    await chord("z", "ctrlKey: true");
    await until(async () => JSON.stringify(await ev("[...document.querySelectorAll('.cv-canvas .frame')].map((f) => parseInt(f.style.top, 10))")) === JSON.stringify(yBefore));
    await chord("z", "ctrlKey: true, shiftKey: true");
    await until(async () => JSON.stringify(await ev("[...document.querySelectorAll('.cv-canvas .frame')].map((f) => parseInt(f.style.top, 10))")) === JSON.stringify(yBefore.map((y: number) => y + 10)));
    // Duplicate and remove leave source files untouched
    const homeSourceBefore = readFileSync(join(root, "design/pages/Home.tsx"), "utf8");
    await ev("document.querySelector('[data-frame=home] .frame-name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))");
    await until(() => ev("document.querySelector('.cv-layout-bar .cv-sel-meta')?.textContent === '1 frame'"));
    await ev("document.querySelector('.cv-layout-bar [aria-label=\"Duplicate frames\"]').click()");
    await until(() => ev("document.querySelectorAll('.cv-canvas .frame').length === 3 && !!document.querySelector('.frame-badge')"));
    await ev("document.querySelector('.cv-layout-bar [aria-label=\"Remove selected frames\"]').click()");
    await until(() => ev("document.querySelectorAll('.cv-canvas .frame').length === 2"));
    expect(readFileSync(join(root, "design/pages/Home.tsx"), "utf8")).toBe(homeSourceBefore);
    // Cross-flow move destination save failure leaves both source and destination intact
    await ev("document.querySelector('[data-frame=home] .frame-name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))");
    await until(() => ev("document.querySelector('.cv-layout-bar .cv-sel-meta')?.textContent === '1 frame'"));
    const mainBeforeMove = readFileSync(join(root, "design/flows/main.json"), "utf8");
    const altBeforeMove = readFileSync(join(root, "design/flows/alt.json"), "utf8");
    await ev(`(() => {
      window.__origFetch = window.fetch;
      window.fetch = (u, o) => String(u).startsWith('/__cd/flows/alt') && o?.method === 'POST' ? Promise.reject(new TypeError('Failed to fetch')) : window.__origFetch(u, o);
      const s = document.querySelector('.cv-layout-bar select[aria-label="Move selected frames to another flow"]');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'alt');
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await until(() => ev("document.querySelector('#toast')?.textContent.includes('Original frames were kept.')"));
    await ev("window.fetch = window.__origFetch");
    expect(readFileSync(join(root, "design/flows/main.json"), "utf8")).toBe(mainBeforeMove);
    expect(readFileSync(join(root, "design/flows/alt.json"), "utf8")).toBe(altBeforeMove);
    expect(await ev("document.querySelectorAll('.cv-canvas .frame').length")).toBe(2);

    // #49: live toast region, keyboard sidebar resize, 320px/landscape mobile sheets, and Escape focus restore
    expect(await ev("document.querySelector('#toast')?.getAttribute('role') + ':' + document.querySelector('#toast')?.getAttribute('aria-live')")).toBe("status:polite");
    await ev("location.hash = '#design/pages/Home.tsx'");
    await until(() => ev("!!document.querySelector('#fr')?.contentDocument?.querySelector('#cta')"));
    await ev("if (document.body.classList.contains('hl')) document.querySelector('#tl').click()");
    await until(() => ev("!document.body.classList.contains('hl')"));
    const lw0 = await ev("parseInt(getComputedStyle(document.body).getPropertyValue('--lw'), 10)");
    await ev("document.querySelector('#lrs').focus()");
    expect(await ev("document.activeElement?.id")).toBe("lrs");
    await chord("ArrowRight", "shiftKey: false");
    await until(async () => (await ev("parseInt(getComputedStyle(document.body).getPropertyValue('--lw'), 10)")) > lw0);
    await chord("Enter", "shiftKey: false");
    await until(() => ev("parseInt(getComputedStyle(document.body).getPropertyValue('--lw'), 10) === 340"));
    for (const [width, height] of [[320, 568], [568, 320]] as const) {
      await cmd("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
      await until(() => ev(`innerWidth === ${width}`));
      expect(await ev("document.documentElement.scrollWidth <= document.documentElement.clientWidth")).toBe(true);
    }
    await until(() => ev("!!document.querySelector('#mdock-menu')"));
    await ev("document.querySelector('#mdock-menu').click()");
    await until(() => ev("document.querySelector('#project-tools').matches(':popover-open')"));
    expect(await ev("document.querySelector('#project-tools .pt-sec > button').getBoundingClientRect().height")).toBeGreaterThanOrEqual(44);
    await ev("document.querySelector('#project-tools').hidePopover()");
    await ev("document.querySelector('#chat textarea').click()");
    await until(() => ev("!document.querySelector('#lside').classList.contains('minimized')"));
    await ev("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
    await until(() => ev("document.querySelector('#lside').classList.contains('minimized') && document.activeElement?.id === 'mdock-mode'"));

    // Full page heartbeat uses keepalive
    const fullHtml = await (await fetch(`${base}/p/design/pages/Home.tsx?full=1`)).text();
    expect(fullHtml).toContain("keepalive: true");
    expect(fullHtml).toContain("pagehide");
  } finally {
    socket?.close();
    browser?.kill();
    daemon.kill();
    await daemon.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
