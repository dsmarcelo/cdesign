import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createReviewVariants } from "../src/review-variants";
import { chromePath, launchBrowser, makeFixture, startDaemon, until } from "./viewer-harness";

const chrome = chromePath();

test.skipIf(!chrome)("browser: phones switch and manage a page's stack from the bottom bar", async () => {
  const f = makeFixture({});
  const put = (file: string, body: string) => { mkdirSync(dirname(join(f.root, file)), { recursive: true }); writeFileSync(join(f.root, file), body); };
  const page = (name: string) => `export default function Cart() { return <main><h1>${name}</h1></main>; }\n`;
  const flowFile = join(f.root, "design/flows/shop.json");
  put("design/pages/Cart.tsx", page("Original cart"));
  const source = { id: "cart", title: "Cart", page: "design/pages/Cart.tsx", x: 0, y: 0, w: 402, h: 874 };
  const variants = createReviewVariants(f.root, [source], [source], ["First", "Second"]).added.map((v) => v.page);
  const take = (n: number) => variants[n - 1];
  put(take(1), page("First take"));
  put(take(2), page("Second take"));
  put("design/flows/shop.json", JSON.stringify({
    title: "Shop",
    frames: [
      { ...source, originalPage: source.page,
        stack: [{ page: "design/pages/Cart.tsx", title: "Cart" }, { page: take(1), title: "First", rationale: "Shorter form." }, { page: take(2), title: "Second" }] },
      { id: "home", title: "Home", page: "design/pages/Home.tsx", x: 482, y: 0, w: 402, h: 874 },
    ],
  }));
  const daemon = await startDaemon(f);
  const b = await launchBrowser(chrome!, f.profile);
  const { ev } = b;
  const flow = () => JSON.parse(readFileSync(flowFile, "utf8")).frames as any[];
  const heading = (text: string) => until(() => ev(`document.querySelector('#fr').contentDocument?.querySelector('h1')?.textContent === ${JSON.stringify(text)}`), 15000, text);
  const isOpen = () => ev("!!document.querySelector('#stack-sheet')?.matches(':popover-open')");
  const open = async () => { await ev("document.querySelector('#mdock-stack').click()"); await until(isOpen, 5000, "sheet open"); };
  const button = (text: string) => `[...document.querySelectorAll('#stack-sheet .ss-b')].find((b) => b.textContent === ${JSON.stringify(text)})`;
  /** What a second tap on the bar would hit: only the sheet itself, never one of its controls. */
  const barIsEmpty = () => ev(`(() => { const d = document.querySelector('#mdock').getBoundingClientRect();
    for (let y = d.top + 1; y < d.bottom; y += 6) for (let x = 4; x < innerWidth; x += 12) if (document.elementFromPoint(x, y)?.id !== 'stack-sheet') return false;
    return true; })()`);
  const pick = (i: number) => ev(`document.querySelectorAll('#stack-sheet [role=radio]')[${i}].click()`);
  const undo = async () => { await until(() => ev("document.querySelector('#toast .toast-btn')?.textContent === 'Undo'"), 8000, "undo toast"); await ev("document.querySelector('#toast .toast-btn').click()"); };
  try {
    await b.viewport(390, 844, true);
    await b.open(`${daemon.base}/#design/pages/Home.tsx`, "!!document.querySelector('#mdock-menu') && !!document.querySelector('#fr').contentDocument?.querySelector('h1')");
    expect(await ev("!!document.querySelector('#mdock-stack')")).toBe(false);

    await ev("location.hash = '#design/pages/Cart.tsx'");
    await heading("Original cart");
    await until(() => ev("document.querySelector('#mdock-stack .md-count')?.textContent === '3'"), 5000, "stack button");
    expect(await ev("document.querySelector('#mdock-stack').getBoundingClientRect().right <= document.querySelector('#lside').getBoundingClientRect().left")).toBe(true);
    // Closed, the sheet loads no previews.
    expect(await ev("document.querySelectorAll('#stack-sheet iframe, .stack-original').length")).toBe(0);

    await open();
    expect(await ev("(() => { const r = document.querySelector('#stack-sheet').getBoundingClientRect(); return [r.left, r.right, Math.round(r.bottom), r.top > 200]; })()")).toEqual([0, 390, 844, true]);
    expect(await ev("[...document.querySelectorAll('#stack-sheet .ss-b')].every((b) => b.offsetHeight >= 44 && b.scrollWidth <= b.clientWidth)")).toBe(true);
    expect(await ev(`[${button("Hold for original")}.disabled, ${button("Replace original")}.disabled]`)).toEqual([true, true]);

    expect(await barIsEmpty()).toBe(true);

    // Switching keeps the sheet open, and the page behind is a real navigation.
    await pick(1);
    await heading("First take");
    expect(await isOpen()).toBe(true);
    expect(await ev("[location.hash, document.querySelector('.ss-head span').textContent, document.querySelector('.ss-why').textContent]")).toEqual([`#${take(1)}`, "2 of 3", "Shorter form."]);

    // Holding shows the original over the page, without the sheet.
    await until(() => ev("document.querySelector('.stack-original')?.contentDocument?.querySelector('h1')?.textContent === 'Original cart'"), 8000, "original preview");
    const at = await ev(`(() => { const r = ${button("Hold for original")}.getBoundingClientRect(); return { x: r.x + 20, y: r.y + 20 }; })()`);
    const shown = () => ev("[getComputedStyle(document.querySelector('.stack-original')).visibility, document.querySelector('#stack-sheet').classList.contains('peek')]");
    await b.cmd("Input.dispatchMouseEvent", { type: "mousePressed", ...at, button: "left", clickCount: 1 });
    await until(async () => String(await shown()) === "visible,true", 3000, "peek");
    await b.cmd("Input.dispatchMouseEvent", { type: "mouseReleased", ...at, button: "left", clickCount: 1 });
    await until(async () => String(await shown()) === "hidden,false", 3000, "peek end");

    // Add to board keeps browsing this stack, although the page now has a frame of its own.
    await ev(`${button("Add to board")}.click()`);
    await until(() => flow().length === 3, 5000, "added frame");
    expect(flow()[2]).toMatchObject({ page: take(1), title: "First" });
    expect(await isOpen()).toBe(true);
    expect(await ev("document.querySelector('.ss-head span').textContent")).toBe("2 of 3");

    // Iterate sends the shown design and the one to combine with; a failure stays in the sheet.
    await ev(`window.__fetch = window.fetch; window.fetch = (u, o) => String(u).endsWith('/shop/action')
      ? (window.__sent = JSON.parse(o.body), Promise.resolve(new Response(JSON.stringify({ error: 'Agent is busy' }), { status: 409 }))) : window.__fetch(u, o)`);
    await ev(`${button("Iterate")}.click()`);
    await until(() => ev("!!document.querySelector('.ss-iterate')"), 3000, "iterate form");
    await ev(`(() => { const s = document.querySelector('.ss-iterate select'); s.value = ${JSON.stringify(take(2))}; s.dispatchEvent(new Event('change', { bubbles: true }));
      const t = document.querySelector('#ss-intent'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'Bigger total'); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await ev(`${button("Create copy")}.click()`);
    await until(() => ev("document.querySelector('.ss-error')?.textContent === 'Agent is busy'"), 5000, "iterate error");
    expect(await ev("window.__sent")).toMatchObject({ actionId: "duplicate", targetId: "cart", intent: "Bigger total", iterate: { page: take(1), reference: take(2) } });
    await ev("window.fetch = window.__fetch");
    await ev(`${button("Cancel")}.click()`);

    // Unstack closes the sheet and drops the button; Undo brings the stack back.
    await until(() => ev(`!!${button("Unstack")}`), 3000, "actions");
    await ev(`${button("Unstack")}.click()`);
    await until(() => ev("!document.querySelector('#mdock-stack')"), 5000, "no stack");
    await until(() => flow().every((x) => !x.stack), 5000, "unstacked file");
    expect(await ev("!!document.querySelector('.stack-original')")).toBe(false);
    await undo();
    await until(() => ev("!!document.querySelector('#mdock-stack')"), 8000, "stack restored");

    // Discard returns to the original and deletes the variants it alone used; Undo restores them.
    await ev("location.hash = '#design/pages/Cart.tsx'");
    await heading("Original cart");
    await open();
    await pick(2);
    await heading("Second take");
    await ev(`${button("Discard stack")}.click()`);
    await heading("Original cart");
    await until(() => ev("!document.querySelector('#mdock-stack')"), 5000, "stack gone");
    expect(existsSync(join(f.root, take(2)))).toBe(false);
    await undo();
    await until(() => ev("!!document.querySelector('#mdock-stack')"), 8000, "discard undone");
    expect(existsSync(join(f.root, take(2)))).toBe(true);

    // Replace copies the shown design onto the original, which becomes the open page.
    await open();
    await pick(2);
    await heading("Second take");
    await ev(`${button("Replace original")}.click()`);
    await until(() => ev("location.hash === '#design/pages/Cart.tsx' && !document.querySelector('#mdock-stack')"), 8000, "replaced");
    await heading("Second take");
    expect(readFileSync(join(f.root, "design/pages/Cart.tsx"), "utf8")).toContain("Second take");
    await undo();
    await until(() => ev("!!document.querySelector('#mdock-stack')"), 8000, "replace undone");

    // The button itself: a swipe switches designs on release, a hold shows the original, and neither opens the sheet.
    await ev("location.hash = '#design/pages/Cart.tsx'");
    await heading("Original cart");
    const c = await ev("(() => { const r = document.querySelector('#mdock-stack').getBoundingClientRect(); return { x: r.x + 18, y: r.y + 18 }; })()");
    const touch = (type: string, dx = 0) => b.cmd("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: c.x + dx, y: c.y }] });
    const hint = () => ev("document.querySelector('.md-hint.on')?.textContent ?? ''");
    await touch("touchStart");
    await touch("touchMove", -15);
    await touch("touchMove", -70);
    await until(async () => (await hint()) === "Second3 of 3", 3000, "swipe hint");
    expect(await ev("location.hash")).toBe("#design/pages/Cart.tsx");
    await touch("touchMove", -30);
    await until(async () => (await hint()) === "First2 of 3", 3000, "swipe back");
    await touch("touchEnd");
    await heading("First take");
    expect(await isOpen()).toBe(false);
    await until(async () => (await hint()) === "", 4000, "hint gone");
    await until(() => ev("document.querySelector('.stack-original')?.contentDocument?.querySelector('h1')?.textContent === 'Original cart'"), 8000, "original preloaded");
    await touch("touchStart");
    await until(async () => (await hint()) === "Original", 3000, "hold");
    await until(() => ev("getComputedStyle(document.querySelector('.stack-original')).visibility === 'visible'"), 3000, "original shown");
    expect(await ev("[!!document.querySelector('#mdock-stack circle'), !!document.querySelector('.md-count')]")).toEqual([true, false]);
    if (process.env.SHOT_DIR) { await Bun.sleep(300); writeFileSync(join(process.env.SHOT_DIR, "hold.png"), await b.screenshot()); }
    await touch("touchEnd");
    await until(async () => (await hint()) === "" && await ev("getComputedStyle(document.querySelector('.stack-original')).visibility === 'hidden'"), 3000, "hold end");
    expect(await isOpen()).toBe(false);
    await touch("touchStart");
    await touch("touchMove", 40);
    // Rest before lifting: Chrome treats an instant swipe as a fling and swallows the next tap while it lasts.
    await Bun.sleep(300);
    await touch("touchMove", 40.5);
    if (process.env.SHOT_DIR) { await Bun.sleep(300); writeFileSync(join(process.env.SHOT_DIR, "swipe.png"), await b.screenshot()); }
    await touch("touchEnd");
    await heading("Original cart");
    // A tap still opens the sheet right after a gesture.
    await touch("touchStart");
    await touch("touchEnd");
    await until(isOpen, 3000, "tap opens");
    await ev("document.querySelector('.ss-close').click()");
    await until(async () => !(await isOpen()), 3000, "sheet closed");

    // The sheet also fits the smallest phones.
    await b.viewport(320, 568, true);
    await open();
    expect(await ev("(() => { const s = document.querySelector('#stack-sheet'); return s.getBoundingClientRect().top >= 0 && s.scrollWidth <= s.clientWidth && document.documentElement.scrollWidth <= innerWidth; })()")).toBe(true);
    await pick(1);
    await heading("First take");
    expect(await barIsEmpty()).toBe(true);
    await ev("document.querySelector('#stack-sheet').scrollTo(0, 9999)");
    expect(await barIsEmpty()).toBe(true);
    if (process.env.SHOT_DIR) { await b.viewport(402, 874, true); await Bun.sleep(600); writeFileSync(join(process.env.SHOT_DIR, "real.png"), await b.screenshot()); }
    await ev("document.querySelector('.ss-close').click()");
    await until(async () => !(await isOpen()), 3000, "closed");
    // The fixture pages render unkeyed lists.
    expect(b.consoleErrors.filter((e) => !e.includes('unique "key" prop'))).toEqual([]);
  } finally {
    b.close();
    await daemon.stop();
    f.cleanup();
  }
}, 90000);
