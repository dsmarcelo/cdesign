import { expect, test } from "bun:test";
import { appendFileSync, cpSync, symlinkSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectId } from "../src/store";
import { screenshot } from "../src/shot";

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const cli = join(import.meta.dir, "../src/cli.ts");
async function until<T>(fn: () => T | Promise<T>, timeout = 15000): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const value = await fn(); if (value) return value as NonNullable<T>;
    } catch (error) {
      // A reload can replace the execution context between polls.
      if (!/Inspected target navigated or closed|Execution context was destroyed|Cannot find context/.test(String(error))) throw error;
    }
    await Bun.sleep(30);
  }
  throw new Error("Timed out waiting for browser state");
}

async function runBrowserChecks(mapsOnly = false, mobile = false) {
  const root = mkdtempSync(join(tmpdir(), "cdesign-browser-"));
  const home = join(root, ".cdesign/home"), profile = join(root, ".cdesign/chrome");
  mkdirSync(home, {recursive: true});
  const put = (file: string, body: string) => { mkdirSync(dirname(join(root, file)), {recursive: true}); writeFileSync(join(root, file), body); };
  const init = Bun.spawnSync([process.execPath, cli, "init"], {cwd: root}); expect(init.exitCode).toBe(0);
  const button = '/** Purpose: Stateful button. */\nimport {useState} from "react";\nexport default function Button(){ const [n,setN]=useState(0); return <button className="p-4 bg-red-500" onClick={()=>setN(n+1)}>Count {n}</button>}\nexport function Preview(){const [wide,setWide]=useState(false);return <section style={{padding:wide?32:8}}><input type="checkbox" onChange={()=>setWide(!wide)}/><Button/><Button/></section>}';
  put("design/components/ui/Button.tsx", button);
  put("design/pages/Home.tsx", 'import Button from "../components/ui/Button"; export default function Home(){return <main><Button/><Button/></main>}');
  const runtime = join(home, "runtime"), link = join(home, "linked");
  mkdirSync(runtime);
  for (const dir of ["src", "ui"]) cpSync(join(import.meta.dir, "..", dir), join(runtime, dir), { recursive: true });
  symlinkSync(join(import.meta.dir, "../node_modules"), join(runtime, "node_modules"), "dir");
  symlinkSync(runtime, link, "dir");
  const runtimeCli = join(link, "src/cli.ts");
  const daemon = Bun.spawn([process.execPath, runtimeCli, "serve", root, "--port", "0"], {env: {...process.env, CDESIGN_HOME: home, CDESIGN_INSTALL_LINK: link, CDESIGN_IDLE_SECONDS: "300"}, stdout: "ignore", stderr: "pipe"});
  let browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
  try {
    const statePath = join(home, "daemon.json");
    const {port} = await until(() => existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null);
    const base = `http://${projectId(root)}.localhost:${port}`;
    browser = Bun.spawn([chrome!, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], {stdout: "ignore", stderr: "pipe"});
    const ws = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Chrome did not start")), 15000);
      (async () => { let buffer = ""; for await (const chunk of browser!.stderr as ReadableStream<Uint8Array>) {
        buffer += new TextDecoder().decode(chunk); const match = buffer.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) { clearTimeout(timer); ok(match[1]); return; }
      } })().catch(fail);
    });
    socket = new WebSocket(ws);
    await new Promise<void>((ok, fail) => {socket!.onopen = () => ok(); socket!.onerror = () => fail(new Error("CDP failed"));});
    let id = 0;
    const pending = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void}>();
    socket.onmessage = event => {const m = JSON.parse(String(event.data)); const p = pending.get(m.id); if (p) {pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);}};
    const send = (method: string, params: object = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {const n = ++id; pending.set(n, {resolve, reject}); socket!.send(JSON.stringify({id:n, method, params, sessionId}));});
    const {targetId} = await send("Target.createTarget", {url: "about:blank"});
    const {sessionId} = await send("Target.attachToTarget", {targetId, flatten: true});
    const cmd = (method: string, params = {}) => send(method, params, sessionId);
    const ev = async (expression: string) => { const r = await cmd("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true}); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
    const navigate = async (path: string, selector: string) => {
      await cmd("Page.navigate", {url: base + path});
      await until(async () => ev(`document.readyState==='complete' && document.querySelector(${JSON.stringify(selector)}) && window.__cdReady!==false`));
    };
    await cmd("Page.enable");
    if (mobile) {
      // A viewport-dependent page with a bottom CTA, as in a phone checkout flow.
      const phonePage = (name: string) => `<style>body{margin:0}</style><main style="height:100vh;display:flex;flex-direction:column"><h1>${name}</h1><button id="cta" style="margin-top:auto;height:56px">Continue</button></main>`;
      for (const name of ["Cart", "Payment", "Edit"]) put(`design/pages/${name}.html`, phonePage(name));
      put("design/flows/other.json", JSON.stringify({title: "Other", frames: [{id: "cart", page: "design/pages/Cart.html", x: 0, y: 0, w: 402, h: 874}]}));
      put("design/flows/sale.json", JSON.stringify({title: "Sale", frames: ["Cart", "Payment", "Edit"].map((name, i) => ({id: name.toLowerCase(), states: i ? undefined : {"": "Default", empty: "Empty"}, title: name, page: `design/pages/${name}.html`, x: i * 482, y: 0, w: 402, h: 874}))}));
      const saleFile = readFileSync(join(root, "design/flows/sale.json"), "utf8");
      // Touch canvas: tablets keep it (phones open pages full-screen, checked at the end).
      await cmd("Emulation.setDeviceMetricsOverride", {width: 768, height: 1024, deviceScaleFactor: 2, mobile: true});
      await cmd("Emulation.setTouchEmulationEnabled", {enabled: true, maxTouchPoints: 5});
      await navigate("/#flow:sale", "#map .frame iframe");
      expect(await ev("document.querySelectorAll('.frame-state').length")).toBe(1);
      await ev(`(() => { const s = document.querySelector('.frame-state'); s.value = 'empty'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await until(() => ev(`document.querySelector('[data-frame="cart"] iframe').contentWindow.location.hash === '#empty'`));
      await ev(`document.querySelector('[data-frame="cart"] [title="Reset to saved state"]').click()`);
      await until(() => ev(`document.querySelector('.frame-state').value === '' && document.querySelector('[data-frame="cart"] iframe').contentWindow.location.hash === ''`));
      const key = (key: string, code: string, shiftKey = false) => ev(`window.dispatchEvent(new KeyboardEvent("keydown", ${JSON.stringify({key, code, shiftKey, cancelable: true})}))`);
      const scale = async () => Number(await ev(`document.querySelector('.cv-canvas').style.transform.match(/scale\\(([^)]+)\\)/)?.[1]`));
      const camera = () => ev("document.querySelector('.cv-position').style.translate");
      const onScreen = (id: string) => ev(`(() => {
        const r = document.querySelector('[data-frame="${id}"] .frame-body').getBoundingClientRect(), v = document.querySelector('.cv-viewport').getBoundingClientRect();
        return r.left >= v.left - 1 && r.right <= v.right + 1 && r.top >= v.top - 1 && r.bottom <= v.bottom + 1;
      })()`);
      // A fresh touch viewport starts on the first frame, not the whole tab.
      expect(await onScreen("cart")).toBe(true);
      expect(await scale()).toBeGreaterThan(0.5);
      const card = (id: string) => ev(`(() => {
        const f = document.querySelector('[data-frame="${id}"] iframe'), doc = f.contentDocument, cta = doc?.querySelector("#cta");
        if (!cta) return null;
        const r = f.getBoundingClientRect(), s = r.width / f.clientWidth, c = cta.getBoundingClientRect();
        return {inner: [doc.defaultView.innerWidth, doc.defaultView.innerHeight], w: r.width, h: r.height, gap: r.bottom - (r.top + c.bottom * s), cssZoom: getComputedStyle(document.querySelector('.cv-canvas')).zoom};
      })()`);
      // The live preview lays out at 402×874 at every zoom and fills its scaled card, CTA at the bottom.
      await until(() => card("cart"));
      for (const [steps, z] of [["-", 0.5], ["", 1], ["+", 2]] as const) {
        await key("0", "Digit0");
        while (Math.abs(await scale() - z) > 0.001) await key(steps, steps === "-" ? "Minus" : "Equal");
        const c = await card("cart");
        expect(c.inner).toEqual([402, 874]);
        expect(c.cssZoom).toBe("1");
        expect(Math.abs(c.w - 402 * z)).toBeLessThan(1);
        expect(Math.abs(c.h - 874 * z)).toBeLessThan(1);
        expect(Math.abs(c.gap)).toBeLessThan(1.5);
      }
      // Touch: one input path per gesture, measured from a stable baseline.
      const pos = async () => (await camera()).split(" ").map(parseFloat) as [number, number];
      // Touch input is delivered with the next frame; wait for it before measuring.
      const touch = async (type: string, touchPoints: {x: number; y: number; id: number}[]) => {
        await cmd("Input.dispatchTouchEvent", {type, touchPoints});
        await ev("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
      };
      const {cx, cy, left, top} = await ev(`(() => { const r = document.querySelector('.cv-viewport').getBoundingClientRect(); return {cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), left: r.left, top: r.top}; })()`);
      const canvasPoint = async (x: number, y: number) => { const [px, py] = await pos(), z = await scale(); return [(x - left - px) / z, (y - top - py) / z]; };
      await key("0", "Digit0");
      await key("-", "Minus");
      const z0 = await scale(), anchor0 = await canvasPoint(cx, cy);
      await touch("touchStart", [{x: cx - 50, y: cy, id: 1}, {x: cx + 50, y: cy, id: 2}]);
      for (const d of [60, 70, 80, 90, 100]) await touch("touchMove", [{x: cx - d, y: cy, id: 1}, {x: cx + d, y: cy, id: 2}]);
      expect(Math.abs(await scale() - z0 * 2)).toBeLessThan(0.001); // a slow pinch scales by exactly the finger spread
      const anchor1 = await canvasPoint(cx, cy);
      expect(Math.abs(anchor1[0] - anchor0[0]) + Math.abs(anchor1[1] - anchor0[1])).toBeLessThan(0.5);
      // A Safari gesture event during a pointer pinch must not zoom a second time.
      const z1 = await scale();
      await ev(`document.querySelector('.cv-viewport').dispatchEvent(Object.assign(new Event("gesturechange", {cancelable: true}), {scale: 3, clientX: ${cx}, clientY: ${cy}}))`);
      expect(await scale()).toBe(z1);
      // Both fingers moving together pan without zooming.
      const [px0, py0] = await pos();
      await touch("touchMove", [{x: cx - 100 + 30, y: cy + 20, id: 1}, {x: cx + 100 + 30, y: cy + 20, id: 2}]);
      expect(await scale()).toBe(z1);
      let [px1, py1] = await pos();
      expect([Math.round(px1 - px0), Math.round(py1 - py0)]).toEqual([30, 20]);
      // Lifting one finger hands over to a one-finger pan without a jump.
      await touch("touchEnd", [{x: cx + 130, y: cy + 20, id: 2}]); // lifts only finger 2
      expect(await scale()).toBe(z1);
      expect(await pos()).toEqual([px1, py1]);
      await touch("touchMove", [{x: cx - 55, y: cy + 10, id: 1}]);
      const [px2, py2] = await pos();
      expect([Math.round(px2 - px1), Math.round(py2 - py1)]).toEqual([15, -10]);
      await touch("touchEnd", []);
      // A cancelled pinch leaves the camera alone and selects nothing.
      await touch("touchStart", [{x: cx - 40, y: cy, id: 3}, {x: cx + 40, y: cy, id: 4}]);
      await touch("touchCancel", []);
      expect(await scale()).toBe(z1);
      expect(await pos()).toEqual([px2, py2]);
      expect(await ev(`!!document.querySelector(".cv-pick, .frame.sel")`)).toBe(false);
      // A tap still picks the element under the finger.
      await key("!", "Digit1", true);
      const cta = await ev(`(() => { const f = document.querySelector('[data-frame="cart"] iframe'), r = f.getBoundingClientRect(), s = r.width / f.clientWidth, c = f.contentDocument.querySelector("#cta").getBoundingClientRect(); return {x: Math.round(r.left + (c.left + c.width / 2) * s), y: Math.round(r.top + (c.top + c.height / 2) * s)}; })()`);
      await touch("touchStart", [{...cta, id: 5}]);
      await touch("touchEnd", []);
      await until(() => ev(`document.querySelector('[data-frame="cart"] .cv-pick-tag')?.textContent.startsWith("button")`));
      // Preview hands touches to the page; Hand gives them back to the canvas.
      await key("p", "KeyP");
      await until(() => ev(`getComputedStyle(document.querySelector('#map iframe')).pointerEvents === "auto"`));
      const before = await camera();
      await touch("touchStart", [{...cta, id: 6}]);
      await touch("touchMove", [{x: cta.x + 30, y: cta.y - 40, id: 6}]);
      await touch("touchEnd", []);
      expect(await camera()).toBe(before);
      await ev(`document.querySelector('.cv-toolbar button[aria-label="Hand"]').click()`);
      await until(() => ev(`getComputedStyle(document.querySelector('#map iframe')).pointerEvents === "none"`));
      await touch("touchStart", [{...cta, id: 7}]);
      await touch("touchMove", [{x: cta.x + 30, y: cta.y - 40, id: 7}]);
      await touch("touchEnd", []);
      expect(await camera()).not.toBe(before);
      await key("d", "KeyD");
      // Every camera control fits on the toolbar without scrolling, clear of the browser chrome, down to the smallest canvas width.
      const click = (selector: string) => ev(`document.querySelector(${JSON.stringify(selector)}).click()`);
      for (const width of [768, 701]) {
        await cmd("Emulation.setDeviceMetricsOverride", {width, height: 700, deviceScaleFactor: 2, mobile: true});
        await until(() => ev(`innerWidth === ${width}`));
        expect(await ev(`(() => {
          const t = document.querySelector('.cv-toolbar'), r = t.getBoundingClientRect();
          const shown = [...t.querySelectorAll('button')].filter(b => b.offsetWidth).map(b => b.getAttribute('aria-label'));
          return {fits: t.scrollWidth <= t.clientWidth && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, shown};
        })()`)).toEqual({fits: true, shown: ["Select", "Hand", "Comment", "Phone: iPhone 18 · 402×874 (1)", "Tablet: Tablet · 768×1024 (2)", "Desktop: Desktop · 1440×900 (3)", "Undo layout", "Redo layout", "Remove selected frames", "Fit selected frame"]});
        // Fit needs a selected frame; a later frame is reached and fitted by name from the menu's More options.
        expect(await ev(`document.querySelector('.cv-toolbar [aria-label="Fit selected frame"]').disabled`)).toBe(true);
        await click('.cv-menu-btn');
        await until(() => ev(`!!document.querySelector('.cv-menu')`));
        expect(await ev(`[...document.querySelectorAll('.cv-menu [role=menuitem]')].map(b => b.textContent)`)).toEqual(["Add page", "More options"]);
        await click('.cv-menu [aria-controls="cv-more"]');
        await until(() => ev(`!!document.querySelector('.cv-more')`));
        expect(await ev(`(() => { const r = document.querySelector('.cv-more').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0; })()`)).toBe(true);
        expect(await ev(`[...document.querySelectorAll('.cv-more [data-goto]')].map(b => b.textContent)`)).toEqual(["Cart", "Payment", "Edit"]);
        await click('.cv-more [data-goto="edit"]');
        await until(() => onScreen("edit"));
        expect(await onScreen("cart")).toBe(false);
        expect(await ev(`!!document.querySelector('.cv-more')`)).toBe(false);
        await click('.cv-menu-btn');
        await click('.cv-menu [aria-controls="cv-more"]');
        await click('.cv-more .fit-all');
        await until(async () => (await onScreen("cart")) && (await onScreen("payment")) && (await onScreen("edit")));
        // Zoom has no buttons; it stays on the keyboard, wheel and pinch.
        const z = await scale();
        await key("=", "Equal");
        expect(await scale()).toBeGreaterThan(z);
        await key("Escape", "Escape");
      }
      // The saved pan and zoom come back on reload and on a tab switch.
      await touch("touchStart", [{x: cx - 30, y: cy - 200, id: 8}, {x: cx + 30, y: cy - 200, id: 9}]);
      await touch("touchMove", [{x: cx - 60, y: cy - 190, id: 8}, {x: cx + 60, y: cy - 190, id: 9}]);
      await touch("touchEnd", []);
      const saved = [await camera(), await scale()];
      await ev("window.beforeReload = true");
      await cmd("Page.reload");
      await until(() => ev(`!window.beforeReload && !!document.querySelector('#map .frame iframe')`));
      expect([await camera(), await scale()]).toEqual(saved);
      await ev(`[...document.querySelectorAll(".tabs .tab")].find(t => t.textContent === "Other").click()`);
      await until(() => ev(`location.hash === "#flow:other"`));
      await ev(`[...document.querySelectorAll(".tabs .tab")].find(t => t.textContent === "Sale").click()`);
      await until(() => ev(`location.hash === "#flow:sale" && !!document.querySelector('[data-frame="edit"]')`));
      expect([await camera(), await scale()]).toEqual(saved);
      // Camera moves never edit the flow.
      expect(readFileSync(join(root, "design/flows/sale.json"), "utf8")).toBe(saleFile);

      // Phones: no canvas and no top bars. A flow opens its first screen full-screen above a black bottom bar.
      await cmd("Emulation.setDeviceMetricsOverride", {width: 390, height: 844, deviceScaleFactor: 2, mobile: true});
      await until(() => ev(`location.hash === "#design/pages/Cart.html" && !!document.querySelector('#mdock')`));
      expect(await ev(`[".viewer-bar", "#bar", "#map"].map(s => getComputedStyle(document.querySelector(s)).display)`)).toEqual(["none", "none", "none"]);
      expect(await ev(`(() => { const d = document.querySelector('#mdock').getBoundingClientRect(), f = document.querySelector('#fr').getBoundingClientRect(), c = document.querySelector('#lside').getBoundingClientRect();
        return {bottom: Math.round(d.bottom) === innerHeight, above: f.bottom <= d.top + 1, wide: f.width >= 380, pill: c.top >= d.top && c.right <= innerWidth && c.left > 80, black: getComputedStyle(document.querySelector('#mdock')).backgroundColor}; })()`))
        .toEqual({bottom: true, above: true, wide: true, pill: true, black: "rgb(0, 0, 0)"});
      expect(await ev(`(() => {
        const mode = document.querySelector('#mdock-mode').getBoundingClientRect();
        const picker = document.querySelector('#mdock select').getBoundingClientRect();
        return mode.right <= picker.left && picker.right <= document.querySelector('#lside').getBoundingClientRect().left && picker.width >= 36;
      })()`)).toBe(true);
      await ev(`(() => { const s = document.querySelector('#mdock select'); s.value = 'empty'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await until(() => ev(`document.querySelector('#fr').contentWindow.location.hash === '#empty'`));
      // The menu is a bottom sheet listing the flow's screens; a screen opens full-screen and closes the sheet.
      await click("#mdock-menu");
      await until(() => ev(`document.querySelector('#project-tools').matches(':popover-open')`));
      expect(await ev(`(() => { const r = document.querySelector('#project-tools').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right), Math.round(r.bottom)]; })()`)).toEqual([0, 390, 844]);
      expect(await ev(`[...document.querySelectorAll('#project-tools .pt-screen')].map(b => [b.textContent, b.getAttribute('aria-current')])`))
        .toEqual([["1Cart", "page"], ["2Payment", null], ["3Edit", null]]);
      await ev(`[...document.querySelectorAll('#project-tools .pt-screen')][1].click()`);
      await until(() => ev(`location.hash === "#design/pages/Payment.html" && !document.querySelector('#project-tools').matches(':popover-open') && document.querySelector('#fr').contentDocument?.querySelector('h1')?.textContent === "Payment"`));
      expect(await ev("!!document.querySelector('#mdock select')")).toBe(false);
      // Another flow from the menu opens its first screen.
      await click("#mdock-menu");
      await ev(`[...document.querySelectorAll('#project-tools [role=menuitem]')].find(b => b.textContent.startsWith("Other")).click()`);
      await until(() => ev(`location.hash === "#design/pages/Cart.html"`));
      // One button switches Select and Play.
      const pressed = () => ev(`document.querySelector('#mdock-mode').getAttribute('aria-pressed')`);
      const startPlay = await pressed();
      await click("#mdock-mode");
      expect(await pressed()).toBe(startPlay === "true" ? "false" : "true");
      await click("#mdock-mode");
      expect(await pressed()).toBe(startPlay);
      // The chat pill opens a full-width sheet on focus; the close button beside the composer collapses it.
      await ev(`document.querySelector('#chat textarea').focus()`);
      await until(() => ev(`!document.querySelector('#lside').classList.contains('minimized')`));
      expect(await ev(`(() => { const r = document.querySelector('#lside').getBoundingClientRect(), x = document.querySelector('.cc-close').getBoundingClientRect(), t = document.querySelector('#chat textarea').getBoundingClientRect();
        return [Math.round(r.left), Math.round(r.right), Math.round(r.bottom), x.left >= t.right]; })()`)).toEqual([0, 390, 844, true]);
      await click(".cc-close");
      await until(() => ev(`document.querySelector('#lside').classList.contains('minimized') && !document.querySelector('.cc-close')`));
      return;
    }
    if (mapsOnly) {
      // Keep the pan and pinch origins clear of frames across headless Chrome defaults.
      await cmd("Emulation.setDeviceMetricsOverride", {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});
      put("design/pages/Unassigned.html", "<main><h1>Unassigned page</h1></main>");
      put("design/pages/AnotherFlow.html", "<main><h1>Another flow</h1></main>");
      put("design/components/ui/FilterDialog.tsx", "export function Preview(){return <dialog open>Filters</dialog>}");
      put("design/flows/home.json", JSON.stringify({
        title: "Home",
        frames: [
          {id: "home", title: "Home", page: "design/pages/Home.tsx", x: 0, y: 0, w: 402, h: 874},
          {id: "filters", page: "design/components/ui/FilterDialog.tsx", x: 600, y: 100, w: 402, h: 874},
        ],
      }));
      // An old step/link flow still opens, as frames of its pages.
      put("design/flows/other.json", JSON.stringify({
        title: "Other Flow",
        steps: [{id: "start", page: "design/pages/AnotherFlow.html"}, {id: "q", decision: "?"}],
        links: [{from: "start", to: "q"}],
      }));
      const flowFile = () => JSON.parse(readFileSync(join(root, "design/flows/home.json"), "utf8"));
      await navigate("/#flow:home", "#map .frame iframe");
      expect(await ev(`[...document.querySelectorAll(".tabs .tab")].map(t => t.textContent)`)).toEqual(["Home", "Other Flow"]);
      expect(await ev(`document.querySelector(".tab.on").textContent`)).toBe("Home");
      expect(await ev(`[...document.querySelectorAll("#map [data-screen]")].map(f => f.dataset.screen)`)).toEqual(["design/pages/Home.tsx", "design/components/ui/FilterDialog.tsx"]);
      expect(await ev(`[...document.querySelectorAll(".frame-name")].map(n => n.textContent)`)).toEqual(["Home", "FilterDialog"]);

      const key = (key: string, code: string, shiftKey = false) => ev(`window.dispatchEvent(new KeyboardEvent("keydown", ${JSON.stringify({key, code, shiftKey, cancelable: true})}))`);
      const camera = () => ev("document.querySelector('.cv-position').style.translate");
      const zoom = () => ev("document.querySelector('.cv-canvas').style.transform.match(/scale\\(([^)]+)\\)/)?.[1]");
      const before = await camera();
      expect(Number(await zoom())).toBeLessThan(1);
      await key("ArrowLeft", "ArrowLeft");
      expect(await camera()).not.toBe(before);
      await key("0", "Digit0");
      expect(await zoom()).toBe("1");
      const anchorError = await ev(`(() => {
        const viewport = document.querySelector('.cv-viewport');
        const canvas = document.querySelector('.cv-canvas');
        const {left, top} = viewport.getBoundingClientRect();
        const x = Math.round(left + 100), y = Math.round(top + 100);
        const scale = () => Number(canvas.style.transform.match(/scale\\(([^)]+)\\)/)[1]);
        const before = canvas.getBoundingClientRect(), z0 = scale();
        viewport.dispatchEvent(new WheelEvent('wheel', {clientX: x, clientY: y, deltaY: -60, ctrlKey: true, cancelable: true}));
        const after = canvas.getBoundingClientRect();
        return Math.abs((x - before.left) - (x - after.left) * z0 / scale());
      })()`);
      expect(anchorError).toBeLessThan(1);
      expect(Number(await zoom())).toBeGreaterThan(1);
      // A plain vertical two-finger scroll pans without zooming.
      const zoomBefore = await zoom(), yBefore = await camera();
      await ev(`document.querySelector('.cv-viewport').dispatchEvent(new WheelEvent('wheel', {deltaY: 80, cancelable: true}))`);
      expect(await zoom()).toBe(zoomBefore);
      expect(await camera()).not.toBe(yBefore);
      await key("h", "KeyH");
      await until(() => ev("!!document.querySelector('.cv-viewport.hand')"));
      await key("v", "KeyV");
      await until(() => ev("!document.querySelector('.cv-viewport.hand')"));
      await key("!", "Digit1", true);
      const fitZoom = Number(await zoom());
      const {x, y} = await ev(`(() => { const r = document.querySelector('.cv-viewport').getBoundingClientRect(); return {x: Math.round(r.left + 40), y: Math.round(r.top + 60)}; })()`);
      // Dragging the empty canvas pans it; a two-finger pinch zooms.
      expect(await ev(`document.elementFromPoint(${x}, ${y})?.matches('.cv-viewport')`)).toBe(true);
      const beforeDrag = await camera();
      await cmd("Input.dispatchMouseEvent", {type: "mouseMoved", x, y});
      await cmd("Input.dispatchMouseEvent", {type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1});
      await cmd("Input.dispatchMouseEvent", {type: "mouseMoved", x: x + 20, y: y + 10, buttons: 1});
      await cmd("Input.dispatchMouseEvent", {type: "mouseMoved", x: x + 45, y: y + 25, buttons: 1});
      await cmd("Input.dispatchMouseEvent", {type: "mouseReleased", x: x + 45, y: y + 25, button: "left", clickCount: 1});
      await until(async () => (await camera()) !== beforeDrag);
      await cmd("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{x, y, id: 1}, {x: x + 60, y, id: 2}]});
      await cmd("Input.dispatchTouchEvent", {type: "touchMove", touchPoints: [{x, y, id: 1}, {x: x + 100, y, id: 2}]});
      await cmd("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});
      expect(Number(await zoom())).toBeGreaterThan(fitZoom);
      const savedPosition = await camera(), savedZoom = await zoom();
      await ev("window.beforeCameraReload = true");
      await cmd("Page.reload");
      await until(() => ev(`!window.beforeCameraReload && location.hash === "#flow:home" && !!document.querySelector('#map .frame iframe')`));
      expect(await camera()).toBe(savedPosition);
      expect(await zoom()).toBe(savedZoom);
      await key("!", "Digit1", true);

      // Drag a frame by its label: the new position is saved to the flow file.
      const rect = (sel: string) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height}; })()`);
      const drag = async (from: {x: number; y: number}, dx: number, dy: number) => {
        await cmd("Input.dispatchMouseEvent", {type: "mouseMoved", ...from});
        await cmd("Input.dispatchMouseEvent", {type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1});
        for (let i = 1; i <= 5; i++) await cmd("Input.dispatchMouseEvent", {type: "mouseMoved", x: from.x + dx * i / 5, y: from.y + dy * i / 5, buttons: 1});
        await cmd("Input.dispatchMouseEvent", {type: "mouseReleased", x: from.x + dx, y: from.y + dy, button: "left", clickCount: 1});
      };
      const z = Number(await zoom());
      await drag(await rect('[data-frame="filters"] .frame-name'), 100, 50);
      await until(() => flowFile().frames[1].x !== 600);
      expect(Math.abs(flowFile().frames[1].x - (600 + 100 / z))).toBeLessThan(2);
      expect(Math.abs(flowFile().frames[1].y - (100 + 50 / z))).toBeLessThan(2);
      expect(await ev(`document.querySelector(".frame.sel")?.dataset.frame`)).toBe("filters");
      // Resize the selected frame from its corner handle (zoomed to it so the handle is on screen).
      await key("@", "Digit2", true);
      const z2 = Number(await zoom());
      await drag(await rect('[data-frame="filters"] .rz.se'), 40, -60);
      await until(() => flowFile().frames[1].w !== 402);
      expect(Math.abs(flowFile().frames[1].w - (402 + 40 / z2))).toBeLessThan(2);
      expect(Math.abs(flowFile().frames[1].h - (874 - 60 / z2))).toBeLessThan(2);
      expect(await ev(`document.querySelectorAll('.cv-sizes [aria-pressed=true]').length`)).toBe(0);
      // The size toggle resizes every frame of the tab.
      await ev(`document.querySelector('.cv-sizes [data-size="tablet"]').click()`);
      await until(() => flowFile().frames.every((f: any) => f.w === 768 && f.h === 1024));
      expect(await ev(`document.querySelector('.cv-sizes [aria-pressed=true]').dataset.size`)).toBe("tablet");
      expect(flowFile().frames[1].x).toBeGreaterThanOrEqual(768);
      // A layout save does not reload the previews.
      await ev(`document.querySelector('[data-frame="home"] iframe').contentWindow.__kept = 1`);
      await Bun.sleep(400);
      expect(await ev(`document.querySelector('[data-frame="home"] iframe').contentWindow.__kept`)).toBe(1);

      // Preview hands the pointer to the pages; Design takes it back.
      await key("p", "KeyP");
      await until(() => ev(`getComputedStyle(document.querySelector('#map iframe')).pointerEvents === "auto"`));
      expect(await ev(`document.querySelector('[data-frame="home"] iframe').contentDocument.documentElement.classList.contains("__cd-live")`)).toBe(true);
      await ev(`document.querySelector('.cv-modes button[aria-label="Design"]').click()`);
      await until(() => ev(`getComputedStyle(document.querySelector('#map iframe')).pointerEvents === "none"`));

      // Focus one frame so the element remains hit-testable at the canvas's scaled coordinates.
      await ev(`document.querySelector('[data-frame="home"] .frame-name').dispatchEvent(new PointerEvent("pointerdown", {bubbles: true, button: 0, pointerId: 1}))`);
      await ev(`document.querySelector('[data-frame="home"] .frame-name').dispatchEvent(new PointerEvent("pointerup", {bubbles: true, button: 0, pointerId: 1}))`);
      await until(() => ev(`document.querySelector(".frame.sel")?.dataset.frame === "home"`));
      await key("@", "Digit2", true);
      await until(() => ev(`!!document.querySelector('[data-frame="home"] iframe').contentDocument?.querySelector("button[data-cd-id]")`));
      // A page's unsaved-changes guard is muted in previews, so the viewer can swap frames without a leave prompt.
      expect(await ev(`(() => {
        const w = document.querySelector('[data-frame="home"] iframe').contentWindow;
        w.addEventListener("beforeunload", (e) => e.preventDefault());
        w.onbeforeunload = () => "unsaved";
        const e = new w.Event("beforeunload", {cancelable: true});
        w.dispatchEvent(e);
        return e.defaultPrevented || w.onbeforeunload !== null;
      })()`)).toBe(false);
      const buttonPoint = () => ev(`(() => {
        const f = document.querySelector('[data-frame="home"] iframe');
        const frame = f.getBoundingClientRect(), button = f.contentDocument.querySelector("button").getBoundingClientRect();
        return {x: frame.left + frame.width * (button.left + button.width / 2) / f.clientWidth,
          y: frame.top + frame.height * (button.top + button.height / 2) / f.clientHeight};
      })()`);
      let point = await buttonPoint();
      expect(await ev(`document.elementFromPoint(${point.x}, ${point.y})?.matches('[data-frame="home"] .frame-body')`)).toBe(true);
      const clickElement = async () => {
        await cmd("Input.dispatchMouseEvent", {type: "mouseMoved", ...point});
        await cmd("Input.dispatchMouseEvent", {type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1});
        await cmd("Input.dispatchMouseEvent", {type: "mouseReleased", ...point, button: "left", clickCount: 1});
      };
      await clickElement();
      const selection = await until(async () => (await (await fetch(base + "/__cd/page")).json() as any).selection);
      expect(selection.file).toBe("design/components/ui/Button.tsx");
      expect(selection.page).toBe("design/pages/Home.tsx");
      expect(await ev(`document.querySelector('[data-frame="home"] iframe').contentDocument.querySelector("button.__cd-sel")?.textContent`)).toBe("Count 0");
      expect(flowFile().frames[0].x).toBe(0); // a click is not a drag
      // Figma-style: the pick is outlined by the canvas, the frame itself is not selected, and a double-click does not open the page.
      expect(await ev(`document.querySelector('[data-frame="home"] .cv-pick-tag')?.textContent`)).toMatch(/^button · \d+ × \d+$/);
      expect(await ev(`document.querySelector(".frame.sel")`)).toBe(null);
      await cmd("Input.dispatchMouseEvent", {type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 2});
      await cmd("Input.dispatchMouseEvent", {type: "mouseReleased", ...point, button: "left", clickCount: 2});
      await Bun.sleep(200);
      expect(await ev("location.hash")).toBe("#flow:home");
      await key("Delete", "Delete"); // removes frames only, never the frame of a picked element
      await Bun.sleep(200);
      expect(flowFile().frames.length).toBe(2);
      // Hovering another element (the second button) outlines it.
      const title = await ev(`(() => {
        const f = document.querySelector('[data-frame="home"] iframe'), r = f.getBoundingClientRect();
        const el = f.contentDocument.querySelectorAll("button")[1];
        const b = el.getBoundingClientRect();
        return {x: r.left + r.width * (b.left + b.width / 2) / f.clientWidth, y: r.top + r.height * (b.top + b.height / 2) / f.clientHeight};
      })()`);
      await cmd("Input.dispatchMouseEvent", {type: "mouseMoved", ...title});
      await until(() => ev(`!!document.querySelector('[data-frame="home"] .cv-hover')`));

      // Ctrl-click picks the parent of the element under the pointer.
      const parentTag = await ev(`document.querySelector('[data-frame="home"] iframe').contentDocument.querySelector("button").parentElement.closest("[data-cd-id]").tagName.toLowerCase()`);
      expect(parentTag).not.toBe("button");
      await cmd("Input.dispatchMouseEvent", {type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1, modifiers: 2});
      await cmd("Input.dispatchMouseEvent", {type: "mouseReleased", ...point, button: "left", clickCount: 1, modifiers: 2});
      await until(() => ev(`document.querySelector('[data-frame="home"] .cv-pick-tag')?.textContent.startsWith(${JSON.stringify(parentTag + " ·")})`));

      await ev(`document.querySelector('.cv-toolbar button[aria-label="Comment"]').click()`);
      await clickElement();
      await until(() => ev(`!!document.querySelector(".board-comment textarea")`));
      const beforeWheel = await zoom();
      await cmd("Input.dispatchMouseEvent", {type: "mouseWheel", ...point, deltaY: -50, deltaX: 0, modifiers: 2});
      await until(async () => (await zoom()) !== beforeWheel);
      await ev(`document.querySelector(".board-comment textarea").value = "Review this flow element";
        document.querySelector(".board-comment").requestSubmit()`);
      const comment = await until(async () => (await (await fetch(base + "/__cd/comments")).json() as any[])[0]);
      expect(comment).toMatchObject({file: selection.file, cdId: selection.cdId, uses: selection.uses, status: "draft", text: "Review this flow element"});
      await until(() => ev(`!!document.querySelector('[data-frame="home"] iframe').contentDocument.querySelector(".__cd-pin")`));
      const beforeTouch = await camera();
      await cmd("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{...point, id: 1}]});
      await cmd("Input.dispatchTouchEvent", {type: "touchMove", touchPoints: [{x: point.x + 40, y: point.y + 35, id: 1}]});
      await cmd("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});
      await until(async () => (await camera()) !== beforeTouch);
      expect(await ev(`!!document.querySelector(".board-comment")`)).toBe(false);
      await ev(`document.querySelector('.cv-toolbar button[aria-label="Select"]').click()`);

      // Enter opens the picked element's page; Back returns to its tab. The label button opens it too.
      point = await buttonPoint(); // the touch pan above moved the camera
      await clickElement();
      await until(() => ev(`!!document.querySelector('[data-frame="home"] .cv-pick')`));
      await key("Enter", "Enter");
      await until(() => ev(`location.hash === "#design/pages/Home.tsx"`));
      await ev(`document.querySelector("#back").click()`);
      await until(() => ev(`location.hash === "#flow:home" && !document.querySelector("#map").hidden`));
      await ev(`document.querySelector('[data-frame="home"] .frame-acts button[title^="Open"]').click()`);
      await until(() => ev(`location.hash === "#design/pages/Home.tsx" && getComputedStyle(document.querySelector("main")).display !== "none" && document.querySelector("#map").hidden`));
      await ev(`document.querySelector("#back").click()`);
      await until(() => ev(`location.hash === "#flow:home" && !document.querySelector("#map").hidden`));

      // Add a page from the canvas menu, remove it with Delete, and switch tabs.
      await ev(`document.querySelector(".cv-menu-btn").click()`);
      await until(() => ev(`!!document.querySelector(".cv-menu")`));
      await ev(`[...document.querySelectorAll(".cv-menu [role=menuitem]")].find(b => b.textContent === "Add page").click()`);
      await until(() => ev(`!!document.querySelector(".cv-add input")`));
      await ev(`[...document.querySelectorAll(".cv-add .f")].find(b => b.title === "design/pages/Unassigned.html").click()`);
      await until(() => flowFile().frames.length === 3);
      expect(flowFile().frames[2]).toMatchObject({page: "design/pages/Unassigned.html", w: 768, h: 1024});
      await until(() => ev(`document.querySelector(".frame.sel")?.dataset.screen === "design/pages/Unassigned.html"`));
      await key("Delete", "Delete");
      await until(() => flowFile().frames.length === 2);
      await ev(`[...document.querySelectorAll(".tabs .tab")].find(t => t.textContent === "Other Flow").click()`);
      await until(() => ev(`location.hash === "#flow:other" && [...document.querySelectorAll("#map [data-screen]")].map(f => f.dataset.screen).join() === "design/pages/AnotherFlow.html"`));
      return;
    }
    await navigate("/p/design/pages/Home.tsx", "button");
    expect(await ev("getComputedStyle(document.querySelector('button')).padding")).toBe("16px");
    expect(await ev("document.querySelectorAll('button').length")).toBe(2);
    expect(await ev("document.querySelector('input')===null")).toBe(true);
    await ev("document.querySelector('button').click()");
    await until(() => ev("document.querySelector('button').textContent==='Count 1'"));
    expect(await ev("document.querySelectorAll('button')[1].textContent")).toBe("Count 0");
    const attrs = await ev("({file:document.querySelector('button').dataset.cdFile,id:document.querySelector('button').dataset.cdId,uses:JSON.parse(document.querySelector('button').dataset.cdUses)})");
    expect(attrs.file).toBe("design/components/ui/Button.tsx"); expect(attrs.uses[0]).toContain("design/pages/Home.tsx:");
    await ev(`fetch('/__cd/page',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({tabId:'browser',file:'design/pages/Home.tsx'})})`);
    await ev("window.postMessage({cd:'mode',mode:'select',tab:'browser'},'*')");
    await Bun.sleep(50); await ev("document.querySelector('button').click()");
    await until(async () => (await (await fetch(`${base}/__cd/page?tab=browser`)).json() as any).selection);
    const selection = (await (await fetch(`${base}/__cd/page?tab=browser`)).json() as any).selection;
    expect(selection.snippet).toContain("onClick"); expect(selection.file).toBe(attrs.file);
    expect(selection.size).toMatch(/^[\d.]+ x [\d.]+ px$/);
    // Select opens the inspector: rendered size plus a color picker (design tokens when present, else any color)
    const insp = await until(() => ev("document.querySelector('.__cd-insp')?.textContent"));
    expect(insp).toContain("Size"); expect(insp).toContain("Contrast");
    const options = await (await fetch(`${base}/__cd/style-options`)).json() as any;
    expect(await ev("document.querySelectorAll('.__cd-insp .grid button').length")).toBe(options.colors.length);
    // Button is shared but doesn't forward className, so edits go to the component file; they land in the source right away
    await until(() => ev("document.querySelector('.__cd-insp [data-s=instance]')?.disabled"));
    if (!options.colors.length) {
      await ev("const c=document.querySelector('.__cd-insp input[type=color]');c.value='#123456';c.dispatchEvent(new Event('input'));c.dispatchEvent(new Event('change'))");
      await until(() => readFileSync(join(root, attrs.file), "utf8").includes("text-[#123456]"));
      expect(await ev("getComputedStyle(document.querySelector('button')).color")).toBe("rgb(18, 52, 86)");
    }
    await ev("const w=document.querySelector('.__cd-insp .fw');w.value='700';w.dispatchEvent(new Event('change'))");
    await until(() => readFileSync(join(root, attrs.file), "utf8").includes("font-bold"));
    await until(() => ev("document.querySelector('.__cd-insp .status.ok')?.textContent.includes('saved to')"));
    // An external change blocks undo without consuming the step; the inspector names the file and offers retry or discard
    const edited = readFileSync(join(root, attrs.file), "utf8");
    writeFileSync(join(root, attrs.file), edited + "\n// external\n");
    await Bun.sleep(400);
    await until(() => ev("!!document.querySelector('.__cd-insp .undo')"));
    await until(() => ev("document.querySelector('.__cd-insp .undo').disabled===false"));
    await ev("document.querySelector('.__cd-insp .undo').click()");
    const blocked = await until(() => ev("document.querySelector('.__cd-insp .status.err')?.textContent"));
    expect(blocked).toContain(attrs.file); expect(blocked).toContain("changed since that edit");
    expect(await ev("!!document.querySelector('.__cd-insp .discard') && !document.querySelector('.__cd-insp .undo').disabled")).toBe(true);
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(edited + "\n// external\n");
    // A newer edit made elsewhere (B) makes the visible Discard stale: clicking it changes neither history nor disk
    const api = async (p: string, body: unknown) => await (await fetch(`${base}/__cd/${p}`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)})).json() as any;
    const b = await api("edit", {file: attrs.file, cdId: attrs.id, changes: [{prop: "font-size", value: "21px"}]});
    expect(b.ok).toBe(true);
    const afterB = readFileSync(join(root, attrs.file), "utf8");
    await Bun.sleep(400);
    await until(() => ev("!!document.querySelector('.__cd-insp .discard')"));
    await ev("document.querySelector('.__cd-insp .discard').click()");
    expect(await until(() => ev("document.querySelector('.__cd-insp .status.err')?.textContent.includes('Discard skipped') && document.querySelector('.__cd-insp .status').textContent"))).toContain("Nothing was changed");
    expect(await ev("document.querySelector('.__cd-insp .undo').disabled")).toBe(true);
    expect(await api("edit/undo/discard", {})).toMatchObject({ok: false, code: "stale", undo: b.undo, id: b.id});
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(afterB);
    expect((await api("edit/undo/discard", {id: b.id})).ok).toBe(true);
    writeFileSync(join(root, attrs.file), edited);
    await Bun.sleep(400);
    // Inspector buttons on a fresh step: failed write keeps it, retry undoes once, a double Discard drops one step
    const status = (kind: string, text: string) => until(() => ev(`document.querySelector('.__cd-insp .status.${kind}')?.textContent.includes(${JSON.stringify(text)})`));
    const press = (cls: string) => ev(`document.querySelector('.__cd-insp .${cls}').click()`);
    const weight = async (value: string, has: string) => {
      await until(() => ev("!!document.querySelector('.__cd-insp .fw')"));
      await ev(`(w => { w.value='${value}'; w.dispatchEvent(new Event('change')); })(document.querySelector('.__cd-insp .fw'))`);
      await until(() => readFileSync(join(root, attrs.file), "utf8").includes(has));
      await Bun.sleep(400); // the file watcher reloads the page and reopens the panel
      await status("ok", "saved to");
    };
    await weight("500", "font-medium");
    const medium = readFileSync(join(root, attrs.file), "utf8");
    if (process.getuid?.() !== 0) {
      chmodSync(join(root, attrs.file), 0o444);
      await press("undo");
      await status("err", "Undo failed");
      expect(readFileSync(join(root, attrs.file), "utf8")).toBe(medium);
      chmodSync(join(root, attrs.file), 0o644);
      await Bun.sleep(400);
    }
    await press("undo");
    await status("ok", "Undone");
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(edited);
    await Bun.sleep(400);
    // #45: grouped sections, source tags, Redo, preview/reset and coalesced numeric increments
    expect(await ev("[...document.querySelectorAll('.__cd-insp section[data-sec]')].map(s => s.dataset.sec)")).toEqual([
      "selection", "layout", "dimensions", "spacing", "typography", "appearance", "border", "effects",
    ]);
    expect(await ev("document.querySelectorAll('.__cd-insp .src-tag').length")).toBeGreaterThan(0);
    await until(() => ev("document.querySelector('.__cd-insp .redo')?.disabled === false"));
    await press("redo");
    await status("ok", "Redone");
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(medium);
    await Bun.sleep(400);
    await press("undo");
    await status("ok", "Undone");
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(edited);
    await Bun.sleep(400);
    // Preview + Reset restores pre-preview inline style without writing to disk
    await ev("const p=document.querySelector('.__cd-insp .pad');p.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',shiftKey:true,bubbles:true,cancelable:true}))");
    expect(await ev("getComputedStyle(document.querySelector('button')).paddingTop")).toBe("26px");
    await press("reset");
    expect(await ev("getComputedStyle(document.querySelector('button')).paddingTop")).toBe("16px");
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(edited);
    // Continuous increments coalesce into one history entry
    await ev("const r=document.querySelector('.__cd-insp .rad');r.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true}));r.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',shiftKey:true,bubbles:true,cancelable:true}))");
    await until(() => readFileSync(join(root, attrs.file), "utf8").includes("rounded-["));
    await Bun.sleep(400);
    await status("ok", "saved to");
    const withRad = readFileSync(join(root, attrs.file), "utf8");
    await press("undo");
    await status("ok", "Undone");
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(edited);
    await Bun.sleep(400);
    await until(() => ev("document.querySelector('.__cd-insp .redo')?.disabled === false"));
    await press("redo");
    await status("ok", "Redone");
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(withRad);
    await Bun.sleep(400);
    await press("undo");
    await status("ok", "Undone");
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(edited);
    await Bun.sleep(400);
    await weight("500", "font-medium");
    writeFileSync(join(root, attrs.file), medium + "\n// external\n");
    await Bun.sleep(400);
    await press("undo");
    await status("err", "Undo blocked");
    await ev("(d => { d.click(); d.click(); })(document.querySelector('.__cd-insp .discard'))");
    await status("ok", "Discarded the undo step");
    await Bun.sleep(200);
    expect(await ev("document.querySelector('.__cd-insp .status').textContent")).toContain("Discarded");
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(medium + "\n// external\n");
    writeFileSync(join(root, attrs.file), edited);
    await Bun.sleep(400);
    for (let i = 0; i < 2 && readFileSync(join(root, attrs.file), "utf8") !== button; i++) expect((await (await fetch(`${base}/__cd/edit/undo`, {method: "POST"})).json() as any).ok).toBe(true);
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(button);
    await ev("document.querySelector('.__cd-insp .x').click()");
    expect(await ev("document.querySelector('.__cd-insp')")).toBe(null);
    await ev("window.postMessage({cd:'mode',mode:'comment',tab:'browser'},'*')");
    await Bun.sleep(50); await ev("document.querySelector('button').click()");
    await ev("document.querySelector('.__cd-pop textarea').value='Make it clearer';document.querySelector('.__cd-pop .go').click()");
    const comments = await until(async () => {const c = await (await fetch(`${base}/__cd/comments`)).json() as any[]; return c.length ? c : null;});
    expect(comments[0].snippet).toContain("setN(n+1)"); expect(comments[0].uses[0]).toContain("Home.tsx");
    expect(readFileSync(join(root, attrs.file), "utf8")).toBe(button);
    const shot = await screenshot({url:base+"/p/design/pages/Home.tsx?raw=1",width:390,theme:"dark",format:"png",maxEdge:1568,maxHeight:1600,y:0});
    expect(shot.data.length).toBeGreaterThan(100);
    // The component itself opens its authored preview, with hooks and same-file instance locations.
    await navigate("/p/design/components/ui/Button.tsx", "button");
    expect(await ev("document.querySelectorAll('button').length")).toBe(2);
    await ev("document.querySelector('input').click();document.querySelector('button').click()");
    await until(() => ev("document.querySelector('button').textContent==='Count 1' && getComputedStyle(document.querySelector('section')).padding==='32px'"));
    const inline = await ev("({file:document.querySelector('button').dataset.cdFile,id:document.querySelector('button').dataset.cdId,uses:JSON.parse(document.querySelector('button').dataset.cdUses)})");
    expect(inline.file).toBe(attrs.file); expect(inline.id).toBe(attrs.id);
    expect(inline.uses[0]).toMatch(/^design\/components\/ui\/Button\.tsx:4:/);
    await ev(`fetch('/__cd/page',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({tabId:'inline',file:'design/components/ui/Button.tsx'})})`);
    await ev("window.postMessage({cd:'mode',mode:'select',tab:'inline'},'*')");
    await Bun.sleep(50); await ev("document.querySelector('button').click()");
    const inlineSelection = await until(async () => ((await (await fetch(`${base}/__cd/page?tab=inline`)).json()) as any).selection);
    expect(inlineSelection.snippet).toContain("setN(n+1)"); expect(inlineSelection.uses).toEqual(inline.uses);
    await ev("window.postMessage({cd:'mode',mode:'comment',tab:'inline'},'*')");
    await Bun.sleep(50); await ev("document.querySelector('button').click()");
    await ev("document.querySelector('.__cd-pop textarea').value='Inline preview feedback';document.querySelector('.__cd-pop .go').click()");
    const inlineComments = await until(async () => {const c = await (await fetch(`${base}/__cd/comments`)).json() as any[]; return c.find(c => c.text === 'Inline preview feedback');});
    expect(inlineComments.file).toBe(attrs.file); expect(inlineComments.uses).toEqual(inline.uses);
    const inlineShot = await screenshot({url:base+"/p/design/components/ui/Button.tsx?raw=1",width:390,theme:"dark",format:"png",maxEdge:1568,maxHeight:1600,y:0});
    expect(inlineShot.data.length).toBeGreaterThan(100);
    // One command, three screen sizes: mobile, tablet (portrait) and desktop side by side in a single image.
    const multi = await screenshot({url:base+"/p/design/pages/Home.tsx?raw=1",width:1280,format:"png",maxEdge:1568,maxHeight:1600,y:0,responsive:true});
    expect(multi.data.subarray(1,4).toString()).toBe("PNG");
    expect(multi.width).toBeGreaterThan(multi.height * 0.5); expect(multi.width).toBeLessThanOrEqual(1568);
    expect(multi.note).toContain("mobile 390px");
    expect(multi.data.length).toBeGreaterThan(inlineShot.data.length);
    // Page history belongs to the viewer, including its initial page and both split frames.
    await navigate("/#design/components/ui/Button.tsx", "#fr");
    const initial = await ev("location.hash.slice(1)");
    expect(initial).toBe("design/components/ui/Button.tsx");
    const homePage = "design/pages/Home.tsx";
    let viewerCheck = 0;
    const viewerState = async (file: string, split = false) => {
      const check = ++viewerCheck;
      const frames = split ? ["#fr", "#fr2"] : ["#fr"];
      try {
        await until(() => ev(`location.hash.slice(1)===${JSON.stringify(file)} &&
          document.querySelector('#files .sel')?.title===${JSON.stringify(file)} &&
          ${JSON.stringify(frames)}.every(id => {
            const doc = document.querySelector(id)?.contentDocument;
            return doc?.location.pathname==='/p/'+${JSON.stringify(file)} &&
              doc.readyState==='complete' && !!doc.querySelector('button');
          })`));
      } catch (error) {
        const state = await ev(`({
          hash: location.hash,
          selected: document.querySelector('#files .sel')?.title,
          frames: ${JSON.stringify(frames)}.map(id => {
            const doc = document.querySelector(id)?.contentDocument;
            return { id, url: doc?.URL, ready: doc?.readyState, button: !!doc?.querySelector('button'), error: doc?.querySelector('#__cd-error')?.textContent };
          })
        })`).catch(String);
        const history = await cmd("Page.getNavigationHistory").catch(String);
        throw new Error(`Viewer history check ${check} expected ${file}. ${JSON.stringify({ state, history })}`, { cause: error });
      }
      await until(async () => ((await (await fetch(`${base}/__cd/page`)).json()) as any).file === file);
    };
    const selectPage = (file: string) => ev(`document.querySelector('#files button[title="${file}"]').click()`);
    const browserHistory = async (offset: number) => {
      const h = await cmd("Page.getNavigationHistory");
      await cmd("Page.navigateToHistoryEntry", {entryId: h.entries[h.currentIndex + offset].id});
    };
    // A rendered button can appear before its frame finishes loading. Start each
    // history operation after the preceding preview navigation has completed.
    await viewerState(initial);
    await selectPage(homePage); await viewerState(homePage);
    await selectPage(initial); await viewerState(initial);
    await browserHistory(-1); await viewerState(homePage);
    await browserHistory(-1); await viewerState(initial);
    await browserHistory(1); await viewerState(homePage);
    await ev("document.querySelector('#fr').contentWindow.history.back()"); await viewerState(initial);
    await browserHistory(1); await viewerState(homePage);
    const historyLength = await ev("history.length");
    await ev("document.querySelector('#w button[data-w=split]').click()"); await viewerState(homePage, true);
    expect(await ev("history.length")).toBe(historyLength);
    await selectPage(initial); await viewerState(initial, true);
    await browserHistory(-1); await viewerState(homePage, true);
    await ev("document.querySelector('#fr2').contentWindow.history.back()"); await viewerState(initial, true);
    await browserHistory(1); await viewerState(homePage, true);
    await ev("document.querySelector('#w button[data-w=resp]').click()");
    await until(() => ev("document.querySelector('#fr2').contentWindow.location.href==='about:blank'"));
    expect(await ev("history.length")).toBe(historyLength);
    await browserHistory(-1); await viewerState(initial);
    await ev("document.querySelector('#full-page').click()");
    await until(() => ev(`location.pathname === '/p/'+${JSON.stringify(initial)} && !!document.querySelector('#__cd-return')`));
    expect(await ev(`(() => {
      const rect = document.querySelector('#__cd-return').getBoundingClientRect();
      return [rect.width, rect.height, rect.left, innerHeight - rect.bottom];
    })()`)).toEqual([24, 24, 8, 8]);
    expect(await ev("!!document.querySelector('#fr, script[src=\"/__cd/overlay.js\"]')")).toBe(false);
    await until(() => ev("performance.getEntriesByType('resource').some(r => new URL(r.name).pathname === '/__cd/preview-heartbeat')"));
    put("design/components/ui/Button.tsx", button.replace("Count ", "Full page "));
    await until(async () => {
      const html = await (await fetch(`${base}/p/${initial}`)).text();
      const bundle = html.match(/<script type="module" src="([^"]+)"/)?.[1];
      return bundle && (await (await fetch(base + bundle)).text()).includes("Full page ");
    });
    await Bun.sleep(250); // Allow the viewer's normal file-watcher reload to fire.
    expect(await ev("document.querySelector('button')?.textContent")).toBe("Count 0");
    await cmd("Page.reload");
    await until(() => ev("document.querySelector('button')?.textContent === 'Full page 0'"));
    put("design/components/ui/Button.tsx", button);
    await ev("document.querySelector('#__cd-return').click()");
    await viewerState(initial);
    // Viewer reloads an inline preview after a component edit, preserving the active entry.
    put("design/components/ui/Button.tsx", button.replace("Count ", "Updated "));
    await until(() => ev("document.querySelector('#fr').contentDocument?.querySelector('button')?.textContent==='Updated 0'"));
    put("design/components/ui/Button.tsx", button.replace('return <button', 'throw new Error("Deliberate runtime failure"); return <button'));
    await until(() => ev("document.querySelector('#fr').contentDocument?.querySelector('#__cd-error')?.textContent.includes('Deliberate runtime failure')"));
    put("design/components/ui/Button.tsx", button);
    await until(() => ev("document.querySelector('#fr').contentDocument?.querySelector('button')?.textContent==='Count 0'"));
    // Representative HTML → TSX → HTML fixtures: scalar/default props, named/default content, styles and state.
    const css = 'body{margin:0;font-family:Arial;background:white;color:black} [data-theme=dark] body{background:black;color:white} button{padding:12px}';
    put("design/_head.html", `<style>${css}</style>`);
    put("design/styles.css", css);
    put("design/components/ui/card.html", '<!-- Props: title. Slots: heading, default. --><article><h1>{{title|Hello}}</h1><slot name="heading"></slot><slot></slot></article>');
    const html = '<c-card><span slot="heading">Subtitle</span><button onclick="this.textContent=\'Clicked\'">Save</button></c-card>';
    put("design/pages/Original.html", html); put("design/pages/Roundtrip.html", html);
    put("design/components/ui/Card.tsx", 'import type {ReactNode} from "react"; interface CardProps {title?:string;heading:ReactNode;children:ReactNode} export default function Card({title="Hello",heading,children}:CardProps){return <article><h1>{title}</h1>{heading}{children}</article>}');
    put("design/pages/Converted.tsx", 'import Card from "../components/ui/Card";import {useState} from "react";export default function Page(){const [saved,setSaved]=useState(false);return <Card heading={<span>Subtitle</span>}><button onClick={()=>setSaved(true)}>{saved?"Clicked":"Save"}</button></Card>}');
    for (const width of [390,1280]) for (const theme of ["light","dark"]) {
      await cmd("Emulation.setDeviceMetricsOverride", {width,height:900,deviceScaleFactor:1,mobile:false});
      const captures: string[] = [];
      for (const [mode, page] of [["html","Original.html"],["react","Converted.tsx"],["html","Roundtrip.html"]]) {
        put("design/cdesign.json",JSON.stringify({version:1,mode,tailwind:false})); await Bun.sleep(100);
        await navigate(`/p/design/pages/${page}?raw=1`, "button");
        await ev(`document.documentElement.setAttribute('data-theme',${JSON.stringify(theme)})`);
        await ev("document.querySelector('button').click()"); await until(() => ev("document.querySelector('button').textContent==='Clicked'"));
        captures.push((await cmd("Page.captureScreenshot", {format:"png"})).data);
      }
      expect(captures[1]).toBe(captures[0]); expect(captures[2]).toBe(captures[0]);
    }
    await navigate("/#design/components/ui/Button.tsx", "#fr");
    expect(await ev("document.querySelector('.viewer-bar .update-app').hidden")).toBe(true);
    const runtimeSource = readFileSync(runtimeCli, "utf8");
    appendFileSync(runtimeCli, "\nconst = broken;\n");
    await cmd("Page.navigate", { url: `http://localhost:${port}/` });
    await until(() => ev("document.querySelector('#pick .update-app:not([hidden])')?.offsetWidth > 0"));
    await navigate("/#design/pages/Roundtrip.html", "#fr");
    const click = async (selector: string) => {
      const { x, y } = await ev(`(() => {
        const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`);
      await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    };
    await until(() => ev("document.querySelector('.viewer-bar .update-app:not([hidden])')?.offsetWidth > 0"));
    await click(".viewer-bar .update-app");
    await until(() => ev("document.querySelector('#update-dialog').open && !document.querySelector('.viewer-bar .update-app').disabled"));
    expect(await ev("document.querySelector('#update-message').textContent")).not.toBe("Updating cdesign…");
    await ev("document.querySelector('#update-dialog').close(); window.beforeUpdate = true;");
    await until(() => ev("!document.querySelector('#update-dialog').open && document.querySelector('.viewer-bar .update-app:not([hidden])')?.offsetWidth > 0"));
    writeFileSync(runtimeCli, runtimeSource + "\n// reload browser fixture\n");
    await click(".viewer-bar .update-app");
    await until(() => ev("window.beforeUpdate === undefined && location.hash === '#design/pages/Roundtrip.html' && !!document.querySelector('#fr')?.contentDocument?.querySelector('button')")).catch(async (error) => {
      const state = await ev("({ beforeUpdate: window.beforeUpdate, url: location.href, message: document.querySelector('#update-message')?.textContent, frame: document.querySelector('#fr')?.src })");
      const daemonState = readFileSync(join(home, "daemon.json"), "utf8");
      const status = await fetch(base + "/__cd/update").then((r) => r.text()).catch(String);
      throw new Error(JSON.stringify({ state, daemonState, status }), { cause: error });
    });
    expect(await ev("document.querySelector('.viewer-bar .update-app').hidden")).toBe(true);
  } finally {
    try {
      const { pid } = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
      if (pid !== daemon.pid) process.kill(pid);
    } catch { /* The daemon may have exited already. */ }
    socket?.close(); browser?.kill(); daemon.kill();
    await Promise.all([browser?.exited, daemon.exited]); rmSync(root,{recursive:true,force:true});
  }
}

test.skipIf(!chrome)("browser: canvas tabs, frame drag/resize/size, Design and Preview modes, element comments", () => runBrowserChecks(true), 60000);
test.skipIf(!chrome)("browser: touch canvas on tablets, full-screen pages and bottom bar on phones", () => runBrowserChecks(true, true), 60000);
test.skipIf(!chrome)("browser: React hooks, styling, original source comments, reloads, errors, screenshots and conversion parity", () => runBrowserChecks(), 60000);
