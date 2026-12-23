import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectId } from "../src/store";
import type { ReviewSession } from "../src/review-contract";

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const cli = join(import.meta.dir, "../src/cli.ts");
const fixture = join(import.meta.dir, "fixtures/fake-codex.ts");
const claudeFixture = join(import.meta.dir, "fixtures/fake-claude.ts");

/** A flow review takes 28 captures and builds the page for each one, which is slow on a busy machine. */
async function until<T>(fn: () => T | Promise<T>, message: string, timeout = 90_000): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const result = await fn();
      if (result) return result as NonNullable<T>;
    } catch (error) {
      if (!/Inspected target navigated|Execution context was destroyed|Cannot find context/.test(String(error))) throw error;
    }
    await Bun.sleep(35);
  }
  throw new Error(message);
}

test.skipIf(!chrome)("Chromium review captures a mixed flow, focuses exact occurrences and applies accepted decisions safely", () => runChecks("review"), 240_000);
test.skipIf(!chrome)("Chromium turns notes into a review, compares and selects versions, and resolves only what was settled", () => runChecks("notes"), 120_000);
test.skipIf(!chrome)("Chromium generates, cancels, retries, compares and combines staged takes", () => runChecks("takes"), 120_000);
test.skipIf(!chrome)("Chromium previews every review suggestion automatically, compares it with the original and retries failures", () => runChecks("preview"), 300_000);

async function runChecks(scenario: "review" | "takes" | "preview" | "notes") {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-guided-review-"));
  const root = join(dir, "project"), home = join(dir, "state"), bin = join(dir, "bin"), log = join(dir, "agent.log");
  const put = (file: string, value: string | Buffer) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), value);
  };
  let foreignReads = 0;
  const foreign = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() { foreignReads++; return new Response("foreign"); } });
  const labelFile = "design/action-label.txt", imageFile = "design/action-state.bmp", styleFile = "design/build/action-style.css";
  const bitmap = (width: number) => {
    const bytes = Buffer.alloc(54 + 4 * width);
    bytes.write("BM");
    bytes.writeUInt32LE(bytes.length, 2);
    bytes.writeUInt32LE(54, 10);
    bytes.writeUInt32LE(40, 14);
    bytes.writeInt32LE(width, 18);
    bytes.writeInt32LE(1, 22);
    bytes.writeUInt16LE(1, 26);
    bytes.writeUInt16LE(24, 28);
    return bytes;
  };
  const style = (color: string) => `main button:first-of-type { border: 1px solid ${color}; }`;
  put(labelFile, "First");
  put(imageFile, bitmap(1));
  put(styleFile, style("red"));
  put("design/fixture.json", JSON.stringify({ label: "Fixture ready" }));
  const initialPage = `import { useEffect } from "react";
import Button from "../components/Button";
const status = (path: string, options?: RequestInit) => fetch(path, options).then((r) => r.ok ? "allowed" : "failed").catch(() => "blocked");
export default function First() {
  useEffect(() => {
    const button = document.querySelector("button")!, output = (id: string) => document.getElementById(id)!;
    const image = new Image();
    image.onload = () => { button.style.backgroundColor = image.naturalWidth === 1 ? "pink" : "lime"; };
    image.src = "/${imageFile}";
    fetch("/design/action-label.txt").then((r) => r.text()).then((label) => { if (label) button.textContent = label; else button.remove(); });
    const paint = () => { output("state-probe").textContent = location.hash === "#open" ? "Open" : "Saved"; };
    addEventListener("hashchange", paint); paint();
    const captured = new URLSearchParams(location.search).has("cd-capture");
    Promise.all([
      fetch("/design/fixture.json").then((r) => r.json()).then((x) => x.label),
      status("/design/fixture.json", { method: "HEAD" }),
      captured ? status("/design/fixture.json", { method: "POST", body: "attempt" }) : "",
      captured ? status("http://127.0.0.1:${foreign.port}/fixture") : "",
      captured ? status("/__cd/files") : "",
    ]).then((result) => { output("fixture-probe").textContent = result.join("|"); }, () => { output("fixture-probe").textContent = "Fixture failed"; });
  }, []);
  return <><link rel="stylesheet" href="/p/${styleFile}" /><main><Button label="First" /><Button label="Second" />
    <output id="state-probe" /><output id="fixture-probe" /></main></>;
}
`;
  const buttonSource = (before = "") => `import type { CSSProperties } from "react";
export default function Button({ label, style }: { label: string; style?: CSSProperties }) {
  return <>${before}<button style={{ color: "#777", ...style }}>{label}</button></>;
}
`;
  const initialComponent = buttonSource();
  const first = "design/pages/First.tsx", component = "design/components/Button.tsx", second = "design/pages/Second.tsx";
  put("design/cdesign.json", JSON.stringify({ version: 1, mode: "react", tailwind: false }));
  put(first, initialPage);
  put(component, initialComponent);
  put("design/pages/Compatible.tsx", 'import Button from "../components/Button";\nexport default () => <main><Button label="Same pattern" /><button>Same pattern</button></main>;');
  put("design/pages/LocalButton.tsx", 'export default function LocalButton({label}:{label:string}) {return <button>{label}</button>}');
  const bundledImage = readFileSync(join(import.meta.dir, "../ui/icon-192.png"));
  put("design/pages/action-preview.png", bundledImage);
  put(second, 'import LocalButton from "./LocalButton";\nimport image from "./action-preview.png";\nexport default function Page(){return <main style={{paddingTop:1600}}><LocalButton label={"Action at " + location.hash}/><img src={image} alt="Bundled fixture" width={16}/></main>}');
  const frames = [
    { id: "first", page: first, x: 0, y: 0, w: 430, h: 700 },
    { id: "compatible", page: "design/pages/Compatible.tsx", x: 530, y: 0, w: 430, h: 700 },
    ...Array.from({ length: 3 }, (_, i) => ({ id: "context-" + i, page: first, x: 1200 + i * 600, y: 0, w: 430, h: 700 })),
    { id: "tsx", page: second + "#actions-menu-open", x: 12_000, y: 600, w: 430, h: 620 },
    { id: "closed", page: second, x: 12_800, y: 600, w: 430, h: 620 },
  ];
  const flowFile = "design/flows/main.json";
  put(flowFile, JSON.stringify({ title: "Checkout", frames: scenario === "review" ? frames : frames.slice(0, 2) }));
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`, { mode: 0o755 });
  // Not ready for the viewer, which would otherwise start new chats and reviews with it instead of the fake Codex; asking for it by id still works.
  writeFileSync(join(bin, "claude"), `#!/bin/sh\n[ "$1" = --version ] && exit 1\nexec ${process.execPath} ${claudeFixture} "$@"\n`, { mode: 0o755 });
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300", CDESIGN_CHAT_STOP_GRACE_MS: "200", FAKE_CODEX_LOG: log, FAKE_CLAUDE_LOG: join(dir, "claude.log"),
  }, stdout: "ignore", stderr: "pipe" });
  let browser: ReturnType<typeof Bun.spawn> | undefined, socket: WebSocket | undefined;
  try {
    const { port } = await until(() => existsSync(join(home, "daemon.json")) && JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")), "Daemon did not start");
    const base = `http://${projectId(root)}.localhost:${port}`;
    const api = async (path: string, body?: unknown, status = 200) => {
      const r = await fetch(base + "/__cd/design-review" + path, body === undefined ? undefined : {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const value = await r.json();
      expect(r.status, JSON.stringify(value)).toBe(status);
      return value;
    };
    browser = Bun.spawn([chrome!, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--window-size=1440,950",
      "--remote-debugging-port=0", "--user-data-dir=" + join(dir, "chrome"), "about:blank"], { stdout: "ignore", stderr: "pipe" });
    const ws = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Chrome did not start")), 15_000);
      void (async () => {
        let output = "";
        for await (const chunk of browser!.stderr as ReadableStream<Uint8Array>) {
          output += new TextDecoder().decode(chunk);
          const match = output.match(/DevTools listening on (ws:\/\/\S+)/);
          if (match) { clearTimeout(timer); ok(match[1]); }
          output = output.slice(-2000);
        }
      })().catch(fail);
    });
    socket = new WebSocket(ws);
    await new Promise<void>((ok, fail) => { socket!.onopen = () => ok(); socket!.onerror = () => fail(new Error("CDP connection failed")); });
    let serial = 0;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    const loadWaiters: (() => void)[] = [];
    socket.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.method === "Page.loadEventFired") { while (loadWaiters.length) loadWaiters.shift()!(); return; }
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
    };
    const reload = async () => {
      const loaded = new Promise<void>((ok) => {
        const t = setTimeout(ok, 5000);
        loadWaiters.push(() => { clearTimeout(t); ok(); });
      });
      await cmd("Page.reload");
      await loaded;
    };
    const send = (method: string, params: object = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`CDP ${method} timed out`));
      }, 20_000);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      socket!.send(JSON.stringify({ id, method, params, sessionId }));
    });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cmd = (method: string, params = {}) => send(method, params, sessionId);
    const ev = async (expression: string) => {
      const r = await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "Browser error");
      return r.result.value;
    };
    const button = (label: string) => `[...document.querySelectorAll("button")].find(x=>x.textContent.trim()===${JSON.stringify(label)} && x.getClientRects().length)`;
    const click = (label: string) => ev(`${button(label)}.click()`);
    const ready = (label: string) => until(() => ev(`!!(${button(label)})`), `Missing button: ${label}`);
    const reviewId = () => ev(`localStorage.getItem("cd-review:flow:main")`) as Promise<string>;
    const pageColor = () => ev(`(() => { const f=document.querySelector('[data-frame="first"] iframe'); return [...f.contentDocument.querySelectorAll('button')].map(x=>f.contentWindow.getComputedStyle(x).color); })()`);
    await cmd("Page.enable");
    await cmd("Page.navigate", { url: base + "/" });
    await until(() => ev(`document.querySelector("#map")?.hidden===false && !!document.querySelector('[data-frame="first"]')`), "Canvas was not the default");
    expect(await ev(`document.querySelector('.review-launch').getAttribute('aria-expanded')`)).toBe("false");
    expect(await ev(`document.querySelector('.cv-viewport').clientWidth > innerWidth - 24`)).toBe(true);
    const selection = [{ frameId: "first", label: "First" }];
    const readFrames = () => JSON.parse(readFileSync(join(root, flowFile), "utf8")).frames;
    const snapshot = async (cid: string) => (await fetch(base + "/__cd/chat?c=" + cid)).json();
    const stagedFolders = (run: { takes: { deck: { stack: { page: string }[] } } }) => run.takes.deck.stack.map((s: { page: string }) => s.page.split("/").slice(0, 4).join("/")) as string[];

    if (scenario === "notes") {
      const note = async (frameId: string, text: string, label: string, extra: object = {}) => {
        const iframe = frameId ? `document.querySelector('[data-frame="${frameId}"] iframe')` : `document.querySelector("#fr")`;
        const target = await until(() => ev(`(() => {
          const el = [...(${iframe}?.contentDocument?.querySelectorAll("button") ?? [])].find(x => x.textContent === ${JSON.stringify(label)});
          if (!el?.dataset.cdId) return null;
          const uses = JSON.parse(el.dataset.cdUses ?? "[]");
          for (let p = el; p && !uses.length; p = p.parentElement) if (p.dataset.cdUse) uses.push(p.dataset.cdUse);
          return { file: el.dataset.cdFile, cdId: el.dataset.cdId, uses };
        })()`), "Note target did not load: " + label);
        const r = await fetch(base + "/__cd/comments", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ file: target.file, cdId: target.cdId, uses: target.uses, selector: "button", text, ...extra }) });
        return (await r.json()).id as string;
      };
      const comments = async () => await (await fetch(base + "/__cd/comments")).json() as { id: string; status: string; resolution?: string; claim?: string }[];
      const stored = async (id: string) => (await comments()).find((c) => c.id === id)!;
      const card = `document.querySelector(".review-notes")`;
      const h2 = () => ev(`document.querySelector(".review-card h2")?.textContent`) as Promise<string>;
      const key = async (code: string, keyName: string, extra: object = {}) => {
        await cmd("Input.dispatchKeyEvent", { type: "keyDown", code, key: keyName, ...extra });
        await cmd("Input.dispatchKeyEvent", { type: "keyUp", code, key: keyName });
      };
      const shoot = async (name: string) => {
        if (!process.env.CDESIGN_REVIEW_PROOF) return;
        const shot = await cmd("Page.captureScreenshot", { format: "png" });
        writeFileSync(`${process.env.CDESIGN_REVIEW_PROOF}-${name}.png`, Buffer.from(shot.data, "base64"));
      };
      await ev(`sessionStorage.setItem("cd-flow-chat", "1")`);
      await reload();
      const first_ = await note("first", "Make First stronger", "First", { page: first });
      const same = await note("compatible", "Tone down Same pattern", "Same pattern");
      await until(() => ev(`${card}?.querySelector("strong")?.textContent === "Turn your 2 notes into a review?"`), "Notes card missing");
      expect(await ev(`${card}.querySelector("small").textContent`)).toBe("On 2 frames");
      await shoot("card");
      await click("Not now");
      await until(() => ev(`!${card}`), "Not now did not hide the card");
      const third = await note("first", "Second needs work", "Second");
      await until(() => ev(`${card}?.querySelector("strong")?.textContent === "Turn your 3 notes into a review?"`), "A new note did not offer the review again");
      await click("Start a review");
      await ready("Start review");
      expect((await comments()).map((c) => c.claim)).toEqual(["main", "main", "main"]);
      const chatSend = await fetch(base + "/__cd/chat/send", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Apply", provider: "codex", context: { comments: [first_] } }) });
      expect(chatSend.status).toBe(409);
      expect((await chatSend.json()).error).toContain("open review");
      expect(await ev(`document.querySelector("#chat").textContent.includes("3 comments")`)).toBe(false);
      expect((await (await fetch(base + "/__cd/send", { method: "POST" })).json()).count ?? 0).toBe(0);
      await click("Start review");
      await until(() => ev(`!!document.querySelector(".review-note-quote")`), "The note was not quoted");
      const id = await reviewId();
      expect((await api("/" + id)).findings).toHaveLength(3);
      expect(await h2()).toBe("Address: Make First stronger");
      await until(async () => (await pageColor())[0] === "rgb(185, 28, 28)", "Proposal was not previewed");

      // Versions: the count stays inside 1..10 and nothing changes until one is chosen.
      const count = `document.querySelector(".review-count-control output").textContent`;
      const less = `document.querySelector('button[aria-label="Fewer versions"]')`, more = `document.querySelector('button[aria-label="More versions"]')`;
      expect(await ev(count)).toBe("3");
      await ev(`for (let i = 0; i < 12; i++) ${more}.click()`);
      for (let i = 0; i < 12; i++) await ev(`${more}.click()`);
      await until(() => ev(`${count} === "10" && ${more}.disabled`), "Count passed ten");
      for (let i = 0; i < 12; i++) await ev(`${less}.click()`);
      await until(() => ev(`${count} === "1" && ${less}.disabled`), "Count passed one");
      for (let i = 0; i < 2; i++) await ev(`${more}.click()`);
      await until(() => ev(`${count} === "3"`), "Count did not return to three");
      await ev(`{const t=document.querySelector(".review-ask textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(t,"warmer, one bad"); t.dispatchEvent(new Event("input",{bubbles:true}));}`);
      await click("Versions");
      const radios = () => ev(`[...document.querySelectorAll('.review-versions [role=radio]')].map(x => x.dataset.status)`) as Promise<string[]>;
      await until(async () => (await radios()).join() === "ready,ready,ready,failed", "Versions did not arrive");
      expect(await h2()).toBe("Address: Make First stronger");
      await ev(`document.querySelector('.review-versions [aria-checked=true]').focus()`);
      await key("ArrowRight", "ArrowRight", { windowsVirtualKeyCode: 39 });
      await until(async () => (await h2()) === "Alternative 1 of 3", "Arrow keys did not preview a version");
      expect(await ev(`document.querySelector(".review-count").textContent`)).toBe("1 of 3");
      await until(async () => (await pageColor())[0] === "rgb(22, 101, 52)", "The version was not previewed on the board");
      await ev(`document.activeElement.blur()`);
      await cmd("Input.dispatchKeyEvent", { type: "keyDown", code: "KeyO", key: "o" });
      await until(async () => (await pageColor())[0] === "rgb(119, 119, 119)", "Hold O did not show the original");
      await cmd("Input.dispatchKeyEvent", { type: "keyUp", code: "KeyO", key: "o" });
      await shoot("versions");
      await click("Retry");
      await until(async () => (await radios()).every((s) => s === "ready"), "Retry did not fill the failed version");
      expect((await api("/" + id)).findings[0]).toMatchObject({ correction: "Address: Make First stronger", revision: 1, activeVersion: "original" });
      expect(readFileSync(join(root, first), "utf8")).toBe(initialPage);
      await click("Use this version");
      await until(async () => (await api("/" + id)).findings[0].correction === "Alternative 1 of 3", "Selection was not saved");

      // Accept the chosen version, reject the second, skip the third.
      await until(() => ev(`!(${button("Use this version")}) && !document.querySelector(".review-decisions .review-primary").disabled`), "Selection did not reach the viewer");
      await ev(`document.querySelector(".review-decisions .review-primary").click()`);
      await until(async () => (await h2()) !== "Alternative 1 of 3", "Accept did not advance");
      const rejected = (await h2()).includes("Same pattern") ? same : third;
      await key("KeyR", "r");
      await until(async () => (await api("/" + id)).findings.some((f: any) => f.decision === "dismissed"), "R did not reject");
      await key("KeyS", "s");
      expect((await stored(first_)).status).toBe("draft");
      await until(() => ev(`!!(${button("Apply to prototype")}) && !(${button("Apply to prototype")}).disabled`), "Apply stayed disabled");
      await click("Apply to prototype");
      await until(async () => (await ev(`!!(${button("Confirm shared edits")})`)) || (await stored(first_)).status === "done", "Apply did not run");
      if ((await stored(first_)).status !== "done") await click("Confirm shared edits");
      await until(async () => (await stored(first_)).status === "done", "The applied note stayed open");
      expect((await stored(first_)).resolution).toBe("implemented");
      expect(readFileSync(join(root, first), "utf8")).toContain("#166534");
      expect((await stored(rejected)).status).toBe("draft");
      await click("End review");
      await until(async () => (await stored(rejected)).status === "done", "End review did not resolve the rejected note");
      expect((await stored(rejected)).resolution).toBe("rejected");
      const skipped = [same, third].find((x) => x !== rejected)!;
      expect((await stored(skipped)).status).toBe("draft");
      await until(async () => !(await stored(skipped)).claim, "The skipped note stayed claimed");

      // A standalone page offers the notes saved on it.
      await ev(`location.hash = ${JSON.stringify(first)}`);
      try {
        await until(() => ev(`document.querySelector("#map")?.hidden === true && decodeURIComponent(document.getElementById("fr")?.contentWindow?.location.pathname ?? "") === "/p/" + ${JSON.stringify(first)}`), "");
      } catch {
        throw new Error("Page view did not open on the page: " + JSON.stringify(await ev(`({hash: location.hash, map: document.querySelector("#map")?.hidden, fr: document.getElementById("fr")?.contentWindow?.location.href, src: document.getElementById("fr")?.getAttribute("src")})`)));
      }
      const onPage = await note("", "Page note", "Second", { page: first });
      await until(() => ev(`${card}?.querySelector("strong")?.textContent === "Turn your 2 notes into a review?"`), "Notes card missing on the page view");
      await shoot("page");
      await click("Start a review");
      await ready("Start review");
      expect((await stored(onPage)).claim).toBe(first);
      return;
    }

    if (scenario === "preview") {
      const before = readFileSync(join(root, first), "utf8");
      const key = async (code: string, keyName: string, extra: object = {}) => {
        await cmd("Input.dispatchKeyEvent", { type: "keyDown", code, key: keyName, ...extra });
        await cmd("Input.dispatchKeyEvent", { type: "keyUp", code, key: keyName });
      };
      const settled = (f: any) => f?.generated && ["ready", "failed"].includes(f.generated.status);
      /** Open the stepper on a review the API started, as the viewer restores one after a reload. */
      const openStepper = async (scope: string, id: string, index: number) => {
        await ev(`sessionStorage.setItem("cd-flow-chat", "1"); localStorage.setItem(${JSON.stringify("cd-review:" + scope)}, ${JSON.stringify(id)});
          localStorage.setItem(${JSON.stringify("cd-review:" + scope + ":started")}, "1");
          localStorage.setItem(${JSON.stringify("cd-review:" + scope + ":index")}, ${JSON.stringify(String(index))})`);
        await reload();
        try { await until(() => ev(`!!document.querySelector('.review-card')`), "Review stepper did not reopen"); }
        catch { throw new Error("Review stepper did not reopen for " + scope + ": " + JSON.stringify(await ev(`({ss:{...sessionStorage}, hash:location.hash, map:document.querySelector("#map")?.hidden, lside:document.querySelector("#lside")?.className, tab:document.querySelector("#lside")?.dataset.tab, shell:document.querySelector(".review-shell")?.outerHTML.slice(0,600), chat:document.querySelector("#chat")?.innerText.slice(0,400)})`))); }
      };
      const compare = (label: string) => `[...document.querySelectorAll(".review-compare button")].find(b=>b.textContent.trim().startsWith(${JSON.stringify(label)}))`;
      const pressed = (label: string) => ev(`${compare(label)}?.getAttribute("aria-pressed")`);

      // A structural suggestion is previewed automatically, with no click, on the read-only review channel.
      const chats = (await snapshot("")).conversations.length;
      const flowsBefore = readdirSync(join(root, "design/flows")).sort();
      const framesBefore = readFrames();
      const variantsDir = join(root, "design/prototype/variants");
      const variantFolders = () => existsSync(variantsDir) ? readdirSync(variantsDir) : [];
      const status = async (path: string) => (await fetch(base + path)).status;
      /** No regular viewer, preview, raw or asset route serves a review preview copy. */
      const unreachable = async (file: string) => {
        for (const path of ["/p/" + file, "/p/" + file + "?raw", "/p/" + file + "?full", "/" + file]) expect(await status(path), path).toBe(404);
      };
      put("takes-test-mode", "repair");
      put("takes-test-hold", "");
      const structural = await api("", { flowId: "main", picks: selection, brief: "Test structural preview" }, 202);
      // While the copy exists (it holds the agent's first answer), it is on no board or stack and no route serves it.
      await until(() => existsSync(join(root, "takes-test-held")), "The preview repair turn did not start", 60_000);
      const [live] = variantFolders();
      const meta = JSON.parse(readFileSync(join(variantsDir, live, "_variant.json"), "utf8"));
      expect(meta.owner).toStartWith("review-preview:");
      expect(readFileSync(join(root, meta.entry), "utf8")).toContain("fixture invisible edit");
      await unreachable(meta.entry);
      // Other spellings of the same copy: a case variant of its folder and a link to it from a regular folder.
      const liveFolder = "design/prototype/variants/" + live + "/";
      await unreachable(meta.entry.replace(live, live.toUpperCase()));
      symlinkSync(join(root, liveFolder), join(root, "design/pages/linked-copy"));
      await unreachable("design/pages/linked-copy/" + meta.entry.slice(liveFolder.length));
      rmSync(join(root, "design/pages/linked-copy"));
      // The viewer's flow save refuses the live copy as a frame or a stack item, in any spelling.
      for (const ref of [meta.entry, meta.entry.replace(live, live.toUpperCase()), `design/prototype/variants/${live}/../${live}/${meta.entry.slice(liveFolder.length)}`]) {
        for (const frames of [[...framesBefore, { id: "copy", page: ref, x: 40_000, y: 0, w: 430, h: 700 }],
          framesBefore.map((f: { id: string; page: string }) => f.id === "first" ? { ...f, originalPage: f.page, stack: [{ page: f.page }, { page: ref }] } : f)]) {
          const r = await fetch(base + "/__cd/flows/main", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ frames }) });
          expect(r.status).toBe(400);
          expect((await r.json()).error).toContain("private review preview copy");
        }
      }
      expect(readFrames()).toEqual(framesBefore);
      expect(await ev(`[...document.querySelectorAll("iframe")].filter((f) => (f.getAttribute("src") ?? "").includes("prototype/variants/")).length`)).toBe(0);
      // A variant folder whose metadata is not written yet is refused too (fail closed).
      const pending = "design/prototype/variants/00000000-0000-4000-8000-000000000000/Pending.tsx";
      put(pending, "export default () => <main>pending</main>;");
      await unreachable(pending);
      rmSync(join(root, "design/prototype/variants/00000000-0000-4000-8000-000000000000"), { recursive: true });
      rmSync(join(root, "takes-test-hold"));
      const report = await until(async () => {
        const result = await api("/" + structural.id);
        return result.status === "complete" && settled(result.findings[0]) && result;
      }, "Structural preview was not generated automatically", 60_000);
      const finding = report.findings[0];
      expect(finding.kind).toBe("structural");
      expect(finding.elementId).toBeUndefined();
      expect(finding.generated).toEqual({ status: "ready", revision: 1, attempts: 1, image: finding.generated.image, live: finding.generated.live });
      expect(finding.generated.image).toMatch(/^[\w-]+\.webp$/);
      // Every preview turn ran read-only without network, and its invisible first edit got one repair turn.
      const previewTurns = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
        .filter((m) => m.method === "turn/start" && m.params.input[0].text.startsWith("Edit review preview copies"));
      expect(previewTurns.map((m) => m.params.input[0].text.includes("\nRepair:"))).toEqual([false, true]);
      for (const m of previewTurns) expect(m.params.sandboxPolicy).toMatchObject({ type: "readOnly", networkAccess: false });
      expect(existsSync(join(root, "review-should-never-write.txt"))).toBe(false);
      expect((await snapshot("")).conversations).toHaveLength(chats); // no editing chat, so no chat retry route
      // Only the screenshot and the replayable live copy remain: no board, stack or flow entry, and the copy folder is gone.
      expect(readFrames()).toEqual(framesBefore);
      expect(readdirSync(join(root, "design/flows")).sort()).toEqual(flowsBefore);
      expect(variantFolders()).toEqual([]);
      await unreachable(meta.entry);
      expect(readFileSync(join(root, first), "utf8")).toBe(before);

      // The stepper shows the copy over the frame; Preview/Original is a persistent choice by click, keyboard and touch.
      await openStepper("flow:main", report.id, 0);
      // A poll that fails without an answer (a reload aborts it) must not forget the review the next page restores.
      await ev(`window.__cdFetch = window.fetch; window.__cdPollFailures = 0;
        window.fetch = (input, init) => String(input).includes(${JSON.stringify("/__cd/design-review/" + report.id)}) && !init?.method
          ? (window.__cdPollFailures++, Promise.reject(new TypeError("Failed to fetch"))) : window.__cdFetch(input, init)`);
      await until(() => ev(`window.__cdPollFailures >= 1`), "The review was not polled");
      await Bun.sleep(1_600);
      expect(await ev(`localStorage.getItem("cd-review:flow:main")`)).toBe(report.id);
      expect(await ev(`!!document.querySelector('.review-card')`)).toBe(true);
      expect(await ev(`window.__cdPollFailures`)).toBeGreaterThanOrEqual(2);
      await ev(`window.fetch = window.__cdFetch`);
      const variant = `document.querySelector('[data-frame="first"] .cv-review-variant')`;
      /** The live copy is shown from its own sandboxed origin, never from a viewer or project route. */
      const shows = (overlay: string, live: string) => `(() => { const o = ${overlay}, frame = o?.querySelector("iframe[data-review-live]");
        return !!frame && !o.hidden && frame.src.startsWith("http://rp-" + ${JSON.stringify(live)} + ".") && frame.getAttribute("sandbox") === "allow-scripts allow-same-origin"; })()`;
      const generatedFrames = `[...document.querySelectorAll("iframe")].filter((f) => (f.getAttribute("src") ?? "").includes("prototype/variants/")).length`;
      await until(() => ev(shows(variant, finding.generated.live)), "Generated preview did not cover the frame");
      // The live copy's origin serves only the verified render, sandboxed and without network; O pressed inside it reaches the viewer.
      const viewer = new URL(await ev(`location.href`));
      const siteHost = `rp-${finding.generated.live}.${viewer.hostname}:${viewer.port}`;
      const site = (path: string, method = "GET") => fetch(`http://127.0.0.1:${viewer.port}${path}`, { method, headers: { host: siteHost } });
      const wrapper = await site("/");
      expect(wrapper.headers.get("content-security-policy")).toContain("frame-src 'self'");
      const entry = await site(/src="([^"]+)"/.exec(await wrapper.text())![1].replace(/#.*/, ""));
      expect(entry.status).toBe(200);
      expect(entry.headers.get("content-security-policy")).toContain("connect-src 'self'");
      expect(await entry.text()).toContain('cd:"preview-key"');
      expect((await site("/__cd/design-review/" + report.id)).status).toBe(404);
      expect((await site("/__cd/design-review", "POST")).status).toBe(403);
      await ev(`dispatchEvent(new MessageEvent("message", { origin: "http://${siteHost}", data: { cd: "preview-key", type: "keydown" } }))`);
      await until(() => ev(`${variant}.hidden`), "O relayed from the live preview did not show the original");
      await ev(`dispatchEvent(new MessageEvent("message", { origin: "http://${siteHost}", data: { cd: "preview-key", type: "keyup" } }))`);
      await until(() => ev(`!${variant}.hidden`), "Releasing the relayed O did not restore the preview");
      expect(await ev(generatedFrames)).toBe(0);
      expect(await pressed("Preview")).toBe("true");
      await ev(`${compare("Original")}.click()`);
      await until(async () => await ev(`${variant}.hidden`) && await pressed("Original") === "true", "Original click did not show the original");
      await Bun.sleep(300);
      expect(await ev(`${variant}.hidden`)).toBe(true);
      await ev(`${compare("Preview")}.focus()`);
      await key("Enter", "Enter", { windowsVirtualKeyCode: 13, text: "\r" });
      await until(async () => !(await ev(`${variant}.hidden`)) && await pressed("Preview") === "true", "Keyboard did not switch to the preview");
      expect((await api("/" + report.id)).findings[0].decision).toBeUndefined(); // Enter on the switch is not Accept
      await cmd("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      const tap = await ev(`(() => { const r = ${compare("Original")}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await cmd("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [tap] });
      await cmd("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await until(async () => await ev(`${variant}.hidden`) && await pressed("Original") === "true", "Tap did not show the original");
      await cmd("Emulation.setTouchEmulationEnabled", { enabled: false });
      await ev(`${compare("Preview")}.click()`);
      await until(() => ev(`!${variant}.hidden`), "Preview click did not restore the copy");
      await cmd("Input.dispatchKeyEvent", { type: "keyDown", code: "KeyO", key: "o" });
      await until(() => ev(`${variant}.hidden`), "Hold O did not show the original");
      await cmd("Input.dispatchKeyEvent", { type: "keyUp", code: "KeyO", key: "o" });
      await until(async () => !(await ev(`${variant}.hidden`)) && await pressed("Preview") === "true", "Releasing O did not return to the preview");
      await key("Escape", "Escape");
      await until(() => ev(`!document.querySelector('.review-card') && !document.querySelector('.cv-review-variant')`), "Escape did not close the stepper");

      expect(await ev(`!!document.querySelector('[data-frame="first"] [title="Open stack viewer"]')`)).toBe(false);
      expect(await ev(generatedFrames)).toBe(0);

      // Two suggestions share one turn. The copy without edits fails on its own and is retried from the stepper.
      put("takes-test-mode", "first");
      const pair = await api("", { flowId: "main", picks: selection, brief: "Test two previews" }, 202);
      const both = await until(async () => {
        const result = await api("/" + pair.id);
        return result.status === "complete" && result.findings.length === 2 && result.findings.every(settled) && result;
      }, "Two previews did not settle", 60_000);
      const [one, two] = both.findings;
      expect(one.generated).toMatchObject({ status: "ready", attempts: 1 });
      expect(two.generated).toMatchObject({ status: "failed", attempts: 1, error: "The agent made no edits for this suggestion." });
      expect(readFrames()).toEqual(framesBefore);
      expect(variantFolders()).toEqual([]);
      expect(readFileSync(join(root, first), "utf8")).toBe(before);
      await openStepper("flow:main", pair.id, 1);
      await until(() => ev(`document.querySelector('.review-gen-error')?.textContent.includes("no edits")`), "Failed preview was not reported in the stepper");
      expect(await ev(`!!document.querySelector('.cv-review-variant')`)).toBe(false);
      put("takes-test-mode", "all");
      await click("Retry preview");
      const retried = await until(async () => {
        const f = (await api("/" + pair.id)).findings[1];
        return f.generated.status === "ready" && f;
      }, "Retry did not produce a preview", 60_000);
      expect(retried.generated.attempts).toBe(2);
      await until(async () => !(await ev(`!!document.querySelector('.review-gen-error')`)) && await ev(shows(variant, retried.generated.live)), "Retried preview was not shown");
      expect(await ev(generatedFrames)).toBe(0);

      // Alternatives of a structural suggestion get their own generated copies, shown live when looked at.
      await click("Versions");
      const versions = await until(async () => {
        const list = (await api("/" + pair.id)).findings[1].versions;
        return list?.length === 4 && list.slice(1).every((v: any) => ["ready", "failed"].includes(v.generated?.status)) && list;
      }, "Version previews did not settle", 60_000);
      expect(versions.slice(1).map((v: any) => v.generated.status)).toEqual(["ready", "ready", "ready"]);
      await until(() => ev(`document.querySelector('.review-versions [role=radio]:nth-child(2)')?.dataset.status === "ready"`), "Versions did not reach the viewer");
      await ev(`document.querySelector('.review-versions [role=radio]:nth-child(2)').click()`);
      await until(() => ev(shows(variant, versions[1].generated.live)), "The version's own live copy was not shown");
      expect((await api("/" + pair.id)).findings[1].activeVersion).toBe("original");
      await ev(`document.querySelector('.review-versions [role=radio]:nth-child(1)').click()`);
      await until(() => ev(shows(variant, retried.generated.live)), "The original proposal's copy did not come back");
      expect(variantFolders()).toEqual([]);
      await key("Escape", "Escape");
      expect(readFrames()).toEqual(framesBefore);
      expect(readFileSync(join(root, first), "utf8")).toBe(before);

      // A standalone page: a copy without edits fails with an actionable message, then is retried. No board is created.
      rmSync(join(root, "takes-test-mode"));
      const standalone = await api("", { page: first, w: 430, h: 700, brief: "Test structural preview" }, 202);
      const single = await until(async () => {
        const result = await api("/" + standalone.id);
        return result.status === "complete" && settled(result.findings[0]) && result.findings[0];
      }, "Standalone preview did not settle", 60_000);
      expect(single.generated).toMatchObject({ status: "failed", error: "The agent made no edits for this suggestion." });
      expect((await snapshot("")).conversations).toHaveLength(chats);
      expect(readdirSync(join(root, "design/flows")).sort()).toEqual(flowsBefore);

      await cmd("Page.navigate", { url: base + "/#" + first });
      await until(() => ev(`document.querySelector("#map").hidden && !!document.querySelector("#fr")?.contentDocument?.querySelector("main")`), "Page view did not load");
      await openStepper("page:" + first + "#", standalone.id, 0);
      await until(() => ev(`document.querySelector('.review-gen-error')?.textContent.includes("no edits")`), "Standalone failure was not reported");
      put("takes-test-mode", "all");
      await click("Retry preview");
      const fixed = await until(async () => {
        const f = (await api("/" + standalone.id)).findings[0];
        return f.generated.status === "ready" && f;
      }, "Standalone retry did not produce a preview", 60_000);
      expect(fixed.generated).toEqual({ status: "ready", revision: 1, attempts: 2, image: fixed.generated.image, live: fixed.generated.live });
      const overlay = `document.querySelector('#d1 .review-variant')`;
      await until(() => ev(shows(overlay, fixed.generated.live)), "Standalone preview did not cover the page");
      expect(await ev(generatedFrames)).toBe(0);
      await ev(`${compare("Original")}.click()`);
      await until(() => ev(`${overlay}.hidden`), "Original did not uncover the page");
      expect(await ev(`!!document.querySelector("#fr").contentDocument.querySelector("main")`)).toBe(true);
      expect(readdirSync(join(root, "design/flows")).sort()).toEqual(flowsBefore);
      expect(readFrames()).toEqual(framesBefore);
      expect(variantFolders()).toEqual([]);
      expect(await ev(generatedFrames)).toBe(0);
      expect(readFileSync(join(root, first), "utf8")).toBe(before);

      // A React component with a named Preview export renders through a generated wrapper. The wrapper stays
      // read-only; the agent gets the cloned component as the editable file, and the screenshot is generated.
      const badge = "design/components/Badge.tsx";
      put(badge, 'export function Badge() { return <span style={{ padding: 8 }}>Badge</span>; }\nexport function Preview() { return <main><Badge /></main>; }\n');
      const badgeBefore = readFileSync(join(root, badge), "utf8");
      const turnsBefore = readFileSync(log, "utf8").trim().split("\n").length;
      const badgeReview = await api("", { page: badge, w: 430, h: 400, brief: "Test structural preview" }, 202);
      const badgeFinding = await until(async () => {
        const result = await api("/" + badgeReview.id);
        return result.status === "complete" && settled(result.findings[0]) && result.findings[0];
      }, "Component preview did not settle", 60_000);
      expect(badgeFinding.generated).toEqual({ status: "ready", revision: 1, attempts: 1, image: badgeFinding.generated.image, live: badgeFinding.generated.live });
      expect(badgeFinding.generated.image).toMatch(/^[\w-]+\.webp$/);
      const badgeTurns = readFileSync(log, "utf8").trim().split("\n").slice(turnsBefore).map((line) => JSON.parse(line))
        .filter((m) => m.method === "turn/start" && m.params.input[0].text.startsWith("Edit review preview copies"));
      expect(badgeTurns).toHaveLength(1);
      const [badgeCopy] = JSON.parse(badgeTurns[0].params.input[0].text.split("Copies JSON:\n")[1]);
      expect(badgeCopy.files[0].path).toEndWith("/" + badge);
      expect(badgeCopy.files.some((f: { path: string }) => f.path.endsWith("/Preview.tsx"))).toBe(false);
      expect(readFileSync(join(root, badge), "utf8")).toBe(badgeBefore);
      expect(variantFolders()).toEqual([]);
      expect(readdirSync(join(root, "design/flows")).sort()).toEqual(flowsBefore);
      return;
    }

    if (scenario === "takes") {
      const chatClick = (label: string) => ev(`[...document.querySelectorAll("#chat button")].find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
      put("takes-test-mode", "fail");
      const takes = await api("/main/action", { actionId: "takes", targetId: "first", picks: selection, intent: "Use the original content" });
      expect(takes.conversationId).toBeTruthy();
      const cid = takes.conversationId;
      const failed = await until(async () => {
        const { conversation } = await snapshot(cid);
        return conversation.last === "failed" && conversation;
      }, "Fixture provider failure was not recorded");
      for (const folder of stagedFolders(failed)) expect(existsSync(join(root, folder))).toBe(true);
      expect(readFrames().some((f: { id: string }) => f.id === failed.takes.deck.id)).toBe(false);

      // Open an older chat first, then fail just the chooser request for the staged generation.
      const older = await fetch(base + "/__cd/chat/send", { method: "POST", body: JSON.stringify({ text: "Existing board chat", scope: "flow:other" }) }).then(r => r.json());
      await until(async () => (await snapshot(older.conversationId)).conversation.last === "completed", "Older chat did not finish");
      await ev(`dispatchEvent(new CustomEvent("cd-open-chat", {detail:${JSON.stringify(older.conversationId)}}))`);
      const chatTitle = () => ev("document.querySelector('.cc-title-text')?.textContent");
      await until(async () => (await chatTitle()) === "Existing board chat", "Older chat was not selected");
      await ev(`{
        const original = window.fetch;
        window.fetch = (url, ...args) => url === ${JSON.stringify("/__cd/chat?c=" + cid)}
          ? Promise.reject(new TypeError("fixture connection loss")) : original(url, ...args);
        window.restoreFixtureFetch = () => { window.fetch = original; };
        document.querySelector(".cc-title").click();
        document.querySelector(${JSON.stringify(`[data-id="${cid}"] .cc-open`)}).click();
      }`);
      await until(() => ev("document.querySelector('#chat')?.textContent.includes('Could not open that chat')"), "Chooser failure was not visible");
      expect(await chatTitle()).toBe("Existing board chat");
      await ev("window.restoreFixtureFetch()");
      await chatClick("Retry opening");
      await until(() => ev("document.querySelector('#chat')?.textContent.includes('The run failed.')"), "Run failure was not visible after reopening");
      expect((await snapshot(cid)).conversation.items.filter((item: { kind: string }) => item.kind === "user")).toHaveLength(1);

      put("takes-test-mode", "stop");
      await chatClick("Retry run");
      const running = await until(async () => {
        const { conversation } = await snapshot(cid);
        return conversation.status === "running" && conversation.turnId && conversation;
      }, "Retry did not start");
      await until(() => existsSync(join(root, "takes-child-ready")), "The fixture tool process did not start");
      for (const entry of running.takes.deck.stack) {
        expect(readFileSync(join(root, entry.page), "utf8")).toContain("fixture staged work");
      }
      const pids: { provider: number; child: number } = JSON.parse(readFileSync(join(root, "takes-processes.json"), "utf8"));
      const canRun = (pid: number) => {
        try {
          process.kill(pid, 0);
          return process.platform !== "linux" || !readFileSync("/proc/" + pid + "/stat", "utf8").split(") ").at(-1)?.startsWith("Z");
        } catch { return false; }
      };
      expect(canRun(pids.provider)).toBe(true);
      expect(canRun(pids.child)).toBe(true);
      const changed = readFrames().map((f: { id: string; title?: string }) => f.id === "first" ? { ...f, title: "Concurrent board edit" } : f);
      put(flowFile, JSON.stringify({ title: "Checkout", frames: changed }));
      await until(() => ev("!!document.querySelector('#chat .cc-form .stop')?.offsetParent"), "Stop was not available");
      await ev("document.querySelector('#chat .cc-form .stop').click()");
      const interrupted = await until(async () => {
        const { conversation } = await snapshot(cid);
        return conversation.last === "interrupted" && conversation;
      }, "Stop was not recorded");
      expect(canRun(pids.provider)).toBe(false);
      await until(() => !canRun(pids.child), "The fixture tool process survived cancellation");
      await Bun.sleep(3100);
      expect(existsSync(join(root, "takes-child-late"))).toBe(false);
      expect(existsSync(join(root, "takes-provider-late"))).toBe(false);
      expect(JSON.stringify((await snapshot(cid)).conversation.items)).not.toContain("Late output");
      expect(readFrames()).toEqual(changed);
      for (const folder of stagedFolders(interrupted)) expect(existsSync(join(root, folder))).toBe(true);
      // Ordinary staged takes stay reachable for agent screenshots (?raw), unlike review preview copies.
      for (const entry of interrupted.takes.deck.stack) expect((await fetch(base + "/p/" + entry.page.split("#")[0] + "?raw")).status).toBe(200);

      // Reload the board, retry explicitly, and reject another request for the same old attempt.
      await cmd("Page.navigate", { url: base + "/?fixtureReload=takes#flow:main" });
      const savedChoice = JSON.stringify(`[data-id="${cid}"] .cc-open`);
      await until(() => ev(`location.search === "?fixtureReload=takes" && !!document.querySelector('[data-frame="first"]') && !!document.querySelector(${savedChoice})`), "The board and chat history did not load after reload");
      await until(() => ev(`(() => {
        const choice = document.querySelector(${savedChoice});
        if (choice?.getClientRects().length) { choice.click(); return true; }
        const trigger = document.querySelector("#chat .cc-title");
        if (trigger?.getAttribute("aria-expanded") === "false") trigger.click();
        return false;
      })()`), "The saved chat was not selectable");
      await until(() => ev("[...document.querySelectorAll('#chat button')].some(b => b.textContent === 'Retry run')"), "Interrupted run was not restored");
      put("takes-test-mode", "complete");
      await ev(`{
        const original = window.fetch;
        window.retryClicks = 0;
        window.fetch = async (url, ...args) => {
          if (url !== "/__cd/chat/retry") return original(url, ...args);
          window.retryClicks++;
          const replies = await Promise.all([original(url, ...args), original(url, ...args)]);
          window.retryStatuses = replies.map(r => r.status).sort();
          return replies.find(r => r.ok) ?? replies[0];
        };
        const retry = [...document.querySelectorAll("#chat button")].find(b => b.textContent === "Retry run");
        retry.click();
        retry.click();
      }`);
      const completed = await until(async () => {
        const { conversation } = await snapshot(cid);
        return conversation.last === "completed" && conversation;
      }, "Generation retry did not finish");
      expect(await ev("window.retryClicks")).toBe(1);
      expect(await ev("window.retryStatuses")).toEqual([202, 409]);
      expect(completed.items.filter((item: { kind: string }) => item.kind === "user")).toHaveLength(3);
      const staleRetry = await fetch(base + "/__cd/chat/retry", { method: "POST", body: JSON.stringify({
        conversationId: cid, itemId: interrupted.items.filter((item: { kind: string }) => item.kind === "user").at(-1).id,
      }) });
      expect(staleRetry.status).toBe(409);
      expect(readFrames()).toHaveLength(changed.length);
      for (const run of [failed, interrupted]) {
        expect(JSON.stringify(completed.items)).toContain(run.takes.deck.page);
        expect(readFileSync(join(root, run.takes.deck.page), "utf8")).toContain("fixture staged work");
      }
      expect(readFrames().find((f: { id: string }) => f.id === "first").title).toBe("Concurrent board edit");
      const deck: { id: string; page: string; title?: string; originalPage?: string; stack?: { page: string; title?: string }[] } =
        readFrames().find((f: { id: string }) => f.id === "first");
      expect(deck.originalPage).toBe(first);
      expect(deck.stack).toHaveLength(6);
      expect(deck.stack![0].page).toBe(first);
      for (const [i, entry] of deck.stack!.slice(1).entries())
        expect(readFileSync(join(root, entry.page), "utf8")).toContain(`fixture staged work ${i + 1}`);
      const folders = deck.stack!.slice(1).map((s) => s.page.split("/").slice(0, 4).join("/"));
      expect(new Set(folders).size).toBe(5);
      expect(new Set(deck.stack!.slice(1).map((s) => s.title)).size).toBe(5);
      // Published ordinary takes are still served live to the board and stack viewer.
      for (const entry of deck.stack!.slice(1)) expect((await fetch(base + "/p/" + entry.page.split("#")[0])).status).toBe(200);
      await until(async () => !(await (await fetch(base + "/__cd/chat")).json()).busy, "Takes turn did not finish");
      const takesPrompt = readFileSync(log, "utf8");
      for (const folder of folders) expect(takesPrompt).toContain(folder);
      expect(deck.stack![1].title).toContain("Concept 1");
      const prompts = takesPrompt.trim().split("\n").map(line => JSON.parse(line)).filter(m => m.method === "turn/start").map(m => m.params.input);
      const designTurn = prompts.find(input => input[0].text.startsWith("Design 5 distinct takes on"));
      expect(designTurn).toHaveLength(2);
      expect(designTurn[0].text).not.toContain("Always make changes in the shared component itself");
      expect(prompts.find(input => input[0].text.startsWith("Compare rendered designs"))).toHaveLength(8);
      const inspect = await api("/inspect", { pages: [first, deck.stack![1].page], w: 430, h: 700, nodes: true });
      expect(inspect.frames[0].nodes.some((n: any) => n.tag === "button")).toBe(true);
      expect(inspect.width).toBeGreaterThan(430);
      await api("/inspect", { pages: ["../private.tsx"], w: 430, h: 700 }, 400);

      await until(() => ev(`!!document.querySelector('[data-frame="${deck.id}"] [title="Open stack viewer"]')`), "Deck missing from canvas");
      await ev(`document.querySelector('[data-frame="${deck.id}"] [title="Open stack viewer"]').click()`);
      await ready("Iterate");
      expect(await ev("document.querySelector('.sv-rationale').textContent")).toContain("Simplify ordering");
      // Screen size presets resize the stack preview without mutating the board frame.
      expect(await ev(`[...document.querySelectorAll('.sv-sizes button')].map(b => b.dataset.size)`)).toEqual(["phone", "tablet", "desktop"]);
      await ev(`document.querySelector('.sv-sizes [data-size="tablet"]').click()`);
      expect(await ev(`document.querySelector('.sv-sizes [aria-pressed=true]')?.dataset.size`)).toBe("tablet");
      expect(await ev(`document.querySelector('.sv-iframe').style.width`)).toBe("768px");
      await ev(`document.querySelector('.sv-sizes [data-size="desktop"]').click()`);
      expect(await ev(`document.querySelector('.sv-iframe').style.width`)).toBe("1440px");
      await ev(`document.querySelector('.sv-sizes [data-size="phone"]').click()`);
      expect(await ev(`document.querySelector('.sv-iframe').style.width`)).toBe("402px");
      expect(await ev(`document.querySelector('.sv-iframe').style.height`)).toBe("874px");
      // Bottom bar toggle hides the dock to give the stage more vertical space.
      const stageBefore = await ev(`document.querySelector('.sv-stage').clientHeight`);
      expect(await ev(`document.querySelector('.sv-mode button').getAttribute('aria-pressed')`)).toBe("true");
      await ev(`document.querySelector('.sv-mode button').click()`);
      expect(await ev(`!document.querySelector('.sv-dock')`)).toBe(true);
      expect(await ev(`document.querySelector('.sv-mode button').getAttribute('aria-pressed')`)).toBe("false");
      expect(await ev(`document.querySelector('.sv-stage').clientHeight`)).toBeGreaterThan(stageBefore);
      await ev(`document.querySelector('.sv-mode button').click()`);
      await ready("Iterate");
      put("takes-test-mode", "critique-fail");
      await click("Iterate");
      await ev(`{const s=document.querySelector('.sv-iterate select');s.selectedIndex=1;s.dispatchEvent(new Event('change',{bubbles:true}))}`);
      await click("Create copy");
      await until(() => ev("!document.querySelector('.sv-overlay')"), "Stack did not start iteration");
      const combined = await until(() => readFrames().find((f: any) => f.id === deck.id && f.stack?.length === 7), "Combined design was not published");
      expect(combined.stack.slice(0, 6)).toEqual(deck.stack);
      expect(combined.stack[6].rationale).toContain("Warning: Comparison did not finish");
      expect(readFileSync(join(root, combined.stack[6].page), "utf8")).toContain("fixture staged work");
      expect(readFileSync(log, "utf8")).toContain("Combine the strengths");
      await api("/main/discard", { frameId: deck.id });
      for (const folder of folders) expect(existsSync(join(root, folder))).toBe(false);
      expect(readFrames()).toEqual(changed);
      await api("/main/discard", { frameId: deck.id }, 400);
      expect(readFileSync(join(root, component), "utf8")).toBe(initialComponent);
      return;
    }

    const pos = (id: string) => ev(`(() => { const r=document.querySelector('[data-frame="${id}"] .frame-name').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
    const mouse = (type: string, point: { x: number; y: number }, shift = false) => cmd("Input.dispatchMouseEvent", {
      type, ...point, button: type === "mouseMoved" ? "none" : "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, modifiers: shift ? 8 : 0,
    });
    for (const [frame, shift] of [["first", false], ["compatible", true]] as const) {
      const point = await pos(frame);
      await mouse("mousePressed", point, shift);
      await mouse("mouseReleased", point, shift);
    }
    await until(() => ev(`document.querySelectorAll(".frame.sel").length === 2`), "Shift did not select multiple frames");
    const anchor = await pos("first");
    const zoom = await ev(`new DOMMatrix(getComputedStyle(document.querySelector(".cv-canvas")).transform).a`);
    await mouse("mousePressed", anchor);
    await mouse("mouseMoved", { x: anchor.x + 100 * zoom, y: anchor.y });
    await until(() => ev(`parseInt(document.querySelector('[data-frame="first"]').style.left)===100`), "Group did not move at the current zoom");
    await mouse("mouseMoved", { x: anchor.x + 300 * zoom, y: anchor.y });
    await until(() => ev(`!!document.querySelector(".cv-blocked")`), "Moving the group into a neighbor did not block");
    expect(await ev(`[...document.querySelectorAll(".frame")].slice(0,3).map(f=>parseInt(f.style.left))`)).toEqual([100, 630, 1200]);
    await mouse("mouseReleased", { x: anchor.x + 300 * zoom, y: anchor.y });
    await until(() => JSON.parse(readFileSync(join(root, flowFile), "utf8")).frames[0].x === 100, "Last legal geometry was not saved");
    await until(() => ev("!document.querySelector('.flow-save')"), "Flow save indicator did not clear");
    await ev("window.__beforeReviewReload = true");
    await reload();
    await until(() => ev(`!window.__beforeReviewReload && document.querySelectorAll(".frame.sel").length === 2 && parseInt(document.querySelector('[data-frame="first"]').style.left)===100`), "Geometry or multi-selection was not restored");
    await ev(`document.querySelector(".review-launch").click()`);
    await ready("Review selection");
    await ev("document.querySelector('.review-settings summary').click()");
    expect(await ev("document.querySelector('.review-settings select').value")).toBe("improve");
    await ev("document.querySelector('.review-settings summary').click()");
    await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", cancelable: true }))`); // Escape clears the frame selection
    await ready("Review this flow");
    expect(await ev(`!document.querySelector('#ltabs') && !!document.querySelector('#chat .cc-suggest .review-actions')`)).toBe(true); // suggestions sit inside the chat
    const liveFrame = `document.querySelector('[data-frame="first"] iframe')`;
    await until(() => ev(`${liveFrame}?.contentDocument?.getElementById("fixture-probe")?.textContent.startsWith("Fixture ready|allowed")`), "Live fixture did not load");
    await ev(`${liveFrame}.contentWindow.location.hash = "open"`);
    await until(() => ev(`${liveFrame}.contentDocument.getElementById("state-probe")?.textContent === "Open"`), "Live hash did not reach Open");
    await api("", { flowId: "main", liveStates: [{ frameId: "first", configuredPage: second, hash: "#open" }] }, 409);
    await api("", { flowId: "main", liveStates: [{ frameId: "missing", configuredPage: first, hash: "#open" }] }, 409);
    const unloaded = `document.querySelector('[data-frame="tsx"] iframe')`;
    await ev(`${unloaded}.removeAttribute("src")`);
    await until(() => ev(`${unloaded}.contentWindow.location.href === "about:blank"`), "The saved-state frame did not unload");
    await ev(`{const t=document.querySelector('#chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,"Focus on the ordering task"); t.dispatchEvent(new Event('input', { bubbles: true }));}`);
    await click("Review this flow");
    await ready("Start review");
    await click("Start review");
    await until(() => ev(`!!document.querySelector('.review-shell .review-card')`), "Review stepper did not open");
    const id = await reviewId();
    const s: ReviewSession = await api("/" + id);
    expect(s.status).toBe("complete");
    expect(s.frames.filter((f) => f.image).map((f) => f.id)).toEqual(frames.map((f) => f.id));
    expect(s.findings.map((f) => f.frameId)).toEqual(["first", "tsx"]);
    expect(s.warnings.join(" ")).toContain("invalid or ambiguous");
    expect(s.findings[0].elementId).not.toBe(s.findings[1].elementId);
    const turns = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.method === "turn/start");
    expect(turns.map((t) => t.params.input.length - 1)).toEqual([20, 8]); // each frame at its own size, mobile, tablet and desktop
    expect(turns[0].params.input[0].text).toContain("Focus on the ordering task");
    const evidence = (turn: any) => JSON.parse(turn.params.input[0].text.split("Captured evidence JSON:\n")[1]).manifest;
    const probe = (frame: any, id: string) => frame.nodes.find((n: any) => n.tag === "output" && JSON.parse(n.id)[4][0] === id).text;
    const capturedHtml = evidence(turns[0]).find((f: any) => f.id === "first");
    expect(capturedHtml.page).toBe(first + "#open");
    expect(probe(capturedHtml, "state-probe")).toBe("Open");
    expect(probe(capturedHtml, "fixture-probe")).toBe("Fixture ready|allowed|blocked|blocked|blocked");
    expect(evidence(turns[1]).find((f: any) => f.id === "tsx").page).toBe(second + "#actions-menu-open");
    expect(foreignReads).toBe(0);
    const dedicatedThreads = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((x) => x.method === "thread/start");
    expect(dedicatedThreads.every((t) => t.params.ephemeral && t.params.config["mcp_servers.fixture.enabled"] === false)).toBe(true);
    expect(turns.every((t) => t.params.approvalPolicy === "never" && t.params.sandboxPolicy.type === "readOnly" && !t.params.sandboxPolicy.networkAccess)).toBe(true);
    expect(existsSync(join(root, "review-should-never-write.txt"))).toBe(false);
    expect(readFileSync(join(root, first), "utf8")).toBe(initialPage);
    expect(readFileSync(join(root, component), "utf8")).toBe(initialComponent);
    await until(async () => (await pageColor())[0] === "rgb(185, 28, 28)", "Proposed color was not rendered");
    await cmd("Input.dispatchKeyEvent", { type: "keyDown", code: "KeyO", key: "o" });
    await until(async () => (await pageColor())[0] === "rgb(119, 119, 119)", "Hold O did not show original");
    await cmd("Input.dispatchKeyEvent", { type: "keyUp", code: "KeyO", key: "o" });
    await until(async () => (await pageColor())[0] === "rgb(185, 28, 28)", "Releasing O did not restore proposal");
    await ev(`(() => { const ta = document.querySelector(".review-ask textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "Use a richer red"); ta.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await until(() => ev(`!document.querySelector(".review-ask-send").disabled`), "Feedback send stayed disabled");
    await ev(`document.querySelector(".review-ask-send").click()`);
    await ev(`document.querySelector('button[aria-label="Next"]').click()`);
    await until(() => ev(`(() => {
      const f=document.querySelector('[data-frame="tsx"] iframe'), box=document.querySelector('[data-frame="tsx"] .cv-review-target');
      if (!box || !f.contentDocument?.querySelector('button') || f.contentWindow.scrollY < 900) return false;
      const a=box.getBoundingClientRect(), v=document.querySelector('.cv-viewport').getBoundingClientRect(), p=document.querySelector('.review-corner').getBoundingClientRect();
      return a.width > 0 && Math.abs(a.left+a.width/2-(v.left+v.right)/2) < 40
        && a.bottom < p.top + 12 && f.contentWindow.location.hash==="#actions-menu-open";
    })()`), "Next did not center the scrolled TSX target");
    await cmd("Input.dispatchKeyEvent", { type: "keyDown", code: "KeyD", key: "d" });
    await cmd("Input.dispatchKeyEvent", { type: "keyUp", code: "KeyD", key: "d" });
    await until(async () => (await api("/" + id)).findings[1].decision === "dismissed", "Key D did not dismiss finding");
    await ev(`document.querySelector('[data-frame="tsx"] .frame-acts button').click()`);
    await until(() => ev(`document.querySelector("#map").hidden && document.querySelector("#fr").contentWindow.location.hash === "#actions-menu-open"`), "Opening the page lost its frame state");
    await ev("setTimeout(() => history.back(), 50)");
    await until(() => ev(`!document.querySelector("#map").hidden && !!document.querySelector(".review-card")`), "Returning from page did not restore the review stepper");
    expect(await reviewId()).toBe(id);
    if (process.env.CDESIGN_REVIEW_PROOF) {
      const shot = await cmd("Page.captureScreenshot", { format: "png" });
      writeFileSync(process.env.CDESIGN_REVIEW_PROOF, Buffer.from(shot.data, "base64"));
    }
    await ev(`const prev = document.querySelector('button[aria-label="Previous"]'); if (prev && !prev.disabled) prev.click();`);
    await until(() => ev(`document.querySelector(".review-card h2")?.textContent==="Use a stronger First action color"`), "Revision did not preserve the finding and return it for decision");
    expect((await api("/" + id)).findings[0].id).toBe(s.findings[0].id);
    await ev(`document.querySelector(".review-decisions .review-primary").click()`);
    await until(() => ev(`!!document.querySelector(".review-complete")`), "Review complete card did not appear");
    await click("Details");
    await ready("Apply to prototype");
    await api("/" + id + "/apply", {}, 409); // same entry's other viewports require confirmation
    const handoff = (await api("/" + id + "/handoff")).text;
    expect(handoff).toContain("Use a stronger First action color");
    expect(handoff).not.toContain("Emphasize the open menu action");
    const acceptedFinding = (await api("/" + id)).findings[0];
    const applyRequest = { findings: [[acceptedFinding.id, acceptedFinding.revision]], confirmShared: true };
    const liveStyles = `(() => {
      const f = ${liveFrame}, target = f.contentDocument?.querySelector("button");
      if (!target) return null;
      const s = f.contentWindow.getComputedStyle(target);
      return [target.getAttribute("data-cd-id"), target.textContent, s.backgroundColor, s.borderTopColor];
    })()`;
    const beforeImageChange = await until(async () => {
      const styles = await ev(liveStyles);
      return styles?.[2] === "rgb(255, 192, 203)" && styles?.[3] === "rgb(255, 0, 0)" && styles;
    }, "The image and stylesheet did not affect the original occurrence");
    put(imageFile, bitmap(2));
    await ev(`${liveFrame}.contentWindow.location.reload()`);
    await until(async () => (await ev(liveStyles))?.[2] === "rgb(0, 255, 0)", "The replacement image did not affect rendering");
    expect((await ev(liveStyles)).slice(0, 2)).toEqual(beforeImageChange.slice(0, 2));
    expect((await api("/" + id + "/apply", applyRequest, 409)).error).toContain("Rendered evidence changed");
    expect(readFileSync(join(root, first), "utf8")).toBe(initialPage);
    expect((await api("/" + id)).findings[0].decision).toBe("accepted");
    put(imageFile, bitmap(1));
    put(styleFile, style("blue"));
    await ev(`${liveFrame}.contentWindow.location.reload()`);
    await until(async () => (await ev(liveStyles))?.[3] === "rgb(0, 0, 255)", "The replacement stylesheet did not affect rendering");
    expect((await ev(liveStyles)).slice(0, 2)).toEqual(beforeImageChange.slice(0, 2));
    expect((await api("/" + id + "/apply", applyRequest, 409)).error).toContain("Rendered evidence changed");
    expect(readFileSync(join(root, first), "utf8")).toBe(initialPage);
    put(styleFile, style("red"));
    put(labelFile, "UNRELATED");
    await ev(`${liveFrame}.contentWindow.location.reload()`);
    await until(() => ev(`${liveFrame}.contentDocument?.querySelector("button")?.textContent === "UNRELATED"`), "The reviewed occurrence did not change");
    const changedTarget = await api("/" + id + "/apply", applyRequest, 409);
    expect(changedTarget.error).toContain("reviewed rendered occurrence changed");
    put(labelFile, "");
    const removedTarget = await api("/" + id + "/apply", applyRequest, 409);
    expect(removedTarget.error).toContain("reviewed rendered occurrence changed");
    put(labelFile, "First ");
    const changedInputs = await api("/" + id + "/apply", applyRequest, 409);
    expect(changedInputs.error).toContain("Rendered evidence changed");
    expect(readFileSync(join(root, first), "utf8")).toBe(initialPage);
    expect((await api("/" + id)).findings[0].decision).toBe("accepted");
    expect((await api("/" + id + "/handoff")).text).toBe(handoff);
    put(labelFile, "First");
    await click("Apply to prototype");
    await click("Confirm shared edits");
    await until(async () => (await api("/" + id)).findings[0].decision === "applied", "Accepted change was not applied");
    expect(readFileSync(join(root, first), "utf8")).toContain('<Button label="First" style={{ color: "#991b1b" }}');
    expect(readFileSync(join(root, first), "utf8")).toContain('<Button label="Second" />');
    expect(readFileSync(join(root, component), "utf8")).toBe(initialComponent);
    expect((await api("/" + id + "/handoff")).text).toContain("already applied");
    await click("Dismiss");
    const options = await api("/main/options", { picks: selection });
    expect(options.actions.map((o: any) => o.actionId)).toContain("cross-frame");
    const crossRequest = { ...options.actions.find((o: any) => o.actionId === "cross-frame"), picks: selection };
    const cross = await api("/main/action", crossRequest);
    expect(cross.matches.map((m: any) => m.frameId)).toEqual(["compatible"]);
    await api("/" + cross.matchId + "/cross-apply", { targets: [{ ...cross.matches[0], elementId: "unknown" }] }, 400);
    await api("/" + cross.matchId + "/cross-apply", {
      targets: cross.matches, liveStates: [{ frameId: "compatible", configuredPage: "design/pages/Compatible.tsx", hash: "#changed" }],
    }, 409);
    await api("/" + cross.matchId + "/cross-apply", { targets: cross.matches });
    const compatible = readFileSync(join(root, "design/pages/Compatible.tsx"), "utf8");
    expect(compatible).toContain('<Button label="Same pattern" style={{ color: "#991b1b" }}');
    expect(compatible).toContain("<button>Same pattern</button>");
    const staleCross = await api("/main/action", crossRequest);
    const replacement = buttonSource('<button style={{ color: "#777" }}>UNRELATED</button>');
    put(component, replacement);
    await api("/main/action", crossRequest, 409);
    await api("/" + staleCross.matchId + "/cross-apply", { targets: staleCross.matches }, 409);
    expect(readFileSync(join(root, "design/pages/Compatible.tsx"), "utf8")).toBe(compatible);
    expect(readFileSync(join(root, component), "utf8")).toBe(replacement);
    put(component, initialComponent);

    const selectedTsx = [{ frameId: "tsx", label: "Second" }];
    const statePicks = [{ frameId: "closed" }];
    const states = await api("/main/options", { picks: statePicks });
    expect(states.actions).toContainEqual({ actionId: "state", targetId: "tsx", label: "Show actions menu open" });
    const openState = states.actions.find((o: any) => o.actionId === "state");
    const alternate = [
      { frameId: "closed", configuredPage: second, hash: "#actions-menu-open" },
      { frameId: "tsx", configuredPage: second + "#actions-menu-open", hash: "#details" },
    ];
    const alternateOptions = await api("/main/options", { picks: statePicks, liveStates: alternate });
    const alternateRanked = await api("/main/rank", { picks: statePicks, liveStates: alternate, intent: "show state" });
    const details = { actionId: "state", targetId: "tsx", label: "Show details" };
    expect(alternateOptions.actions).toContainEqual(details);
    expect(alternateRanked.actions).toContainEqual(details);
    expect(await api("/main/action", { ...details, picks: statePicks, liveStates: alternate }))
      .toEqual({ focus: "tsx", focusPage: second + "#details" });

    const selectedFrame = `document.querySelector('[data-frame="closed"] iframe')`;
    await ev(`${selectedFrame}.src = "/p/" + ${JSON.stringify(second)}`);
    await until(() => ev(`${selectedFrame}.contentDocument?.querySelector("button")?.textContent === "Action at "`), "Selected frame did not load in its saved state");
    await ev(`(() => {
      const fetch = window.fetch;
      window.stateRequests = [];
      window.fetch = (url, init) => {
        const route = typeof url === "string" && url.startsWith("/__cd/design-review/main/") && url.split("/").at(-1);
        if (["options", "rank", "action"].includes(route)) window.stateRequests.push({ route, body: JSON.parse(init.body) });
        return fetch(url, init);
      };
      document.querySelector('[data-frame="closed"] .frame-name').dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}));
    })()`);
    await ready("More…");
    await click("More…");
    await ready("Show actions menu open");
    await until(() => ev(`window.stateRequests.some(({route, body}) => route === "rank" && body.liveStates?.some(f => f.frameId === "closed" && f.hash === ""))`),
      "Ranking did not receive the live frame snapshot");
    await click("Show actions menu open");
    await until(() => ev(`!!document.querySelector('[data-frame="tsx"] .cv-review-target') &&
      document.querySelector('[data-frame="tsx"] iframe').contentWindow.location.hash === "#actions-menu-open"`), "The eligible state action did not focus the known state");
    const sent = await ev("window.stateRequests");
    const executed = sent.findIndex((r: any) => r.route === "action");
    expect(sent[executed].body.liveStates)
      .toEqual(sent.slice(0, executed).filter((r: any) => r.route === "options").at(-1).body.liveStates);
    await ev(`${selectedFrame}.contentWindow.history.replaceState(null, "", "#actions-menu-open")`);
    await until(() => ev(`window.stateRequests.some(({route, body}) => route === "options" && body.liveStates?.some(f => f.frameId === "closed" && f.hash === "#actions-menu-open")) &&
      ![...document.querySelectorAll(".review-actions button, .review-more button")].some(b => b.textContent === "Show actions menu open") &&
      [...document.querySelectorAll(".review-actions button")].some(b => b.textContent.startsWith("Duplicate and improve"))`), "Panel did not refresh after the iframe reached the same live state");
    const alreadyOpen = [{ frameId: "closed", configuredPage: second, hash: "#actions-menu-open" }];
    expect((await api("/main/options", { picks: statePicks, liveStates: alreadyOpen })).actions).not.toContainEqual(openState);
    expect((await api("/main/rank", { picks: statePicks, liveStates: alreadyOpen })).actions).not.toContainEqual(openState);
    await api("/main/action", { ...openState, picks: statePicks, liveStates: alreadyOpen }, 400);
    const duplicate = await api("/main/action", { actionId: "duplicate", targetId: "tsx", picks: selectedTsx });
    const takeId = duplicate.added[0].frameId;
    const take: ReviewSession = await until(async () => { const r = await api("/" + duplicate.review.id); return r.status === "complete" && r; }, "Variant review did not complete");
    const variant = take.findings.find((f) => f.frameId === takeId)!;
    expect(variant.operation).toBeDefined();
    await api("/" + take.id + "/decide", { findingId: variant.id, decision: "accepted" });
    const clonedButton = JSON.parse(variant.elementId!)[0] as string;
    const clonedImage = dirname(clonedButton) + "/action-preview.png";
    const beforeBundledApply = readFileSync(join(root, clonedButton), "utf8");
    expect(readFileSync(join(root, clonedImage))).toEqual(bundledImage);
    put(clonedImage, readFileSync(join(import.meta.dir, "../ui/icon-512.png")));
    expect((await api("/" + take.id + "/apply", {}, 409)).error).toContain("Rendered evidence changed");
    expect(readFileSync(join(root, clonedButton), "utf8")).toBe(beforeBundledApply);
    put(clonedImage, bundledImage);
    await api("/" + take.id + "/apply", {});
    expect(readFileSync(join(root, second), "utf8")).not.toContain("24px");
    expect(readFileSync(join(root, "design/pages/LocalButton.tsx"), "utf8")).not.toContain("24px");
    const updated: typeof frames = JSON.parse(readFileSync(join(root, flowFile), "utf8")).frames;
    expect(updated.at(-1)!.x).toBeGreaterThan(updated[updated.length - 2].x + updated[updated.length - 2].w);
    expect(readFileSync(join(root, clonedButton), "utf8")).toContain("24px");
    expect(existsSync(join(root, "review-should-never-write.txt"))).toBe(false);

    put("design/flows/empty.json", JSON.stringify({ title: "Empty", frames: [] }));
    await api("", { flowId: "empty" }, 400);
    const staleRun = await api("", { flowId: "main", picks: selectedTsx }, 202);
    const staleSession: ReviewSession = await until(async () => {
      const current = await api("/" + staleRun.id);
      if (current.status === "failed") throw new Error(current.error);
      return current.status === "complete" && current;
    }, "Fresh TSX review did not complete");
    await api("/" + staleRun.id + "/decide", { findingId: staleSession.findings[0].id, decision: "accepted" });
    const modified = "// source shifted after capture\n" + readFileSync(join(root, second), "utf8");
    put(second, modified);
    await api("/" + staleRun.id + "/apply", {}, 409);
    expect(readFileSync(join(root, second), "utf8")).toBe(modified);

    put("design/flows/broken.json", JSON.stringify({ title: "Broken", frames: [{ ...frames[0], page: "design/pages/missing.tsx" }] }));
    const beforeBroken = readFileSync(log, "utf8").match(/"method":"turn\/start"/g)?.length;
    const broken = await api("", { flowId: "broken" }, 202);
    const failure = await until(async () => {
      const current = await api("/" + broken.id);
      return current.status === "failed" && current;
    }, "Unavailable frame was not reported");
    expect(failure.frames[0].error).toBeTruthy();
    expect(readFileSync(log, "utf8").match(/"method":"turn\/start"/g)?.length).toBe(beforeBroken);

    const linked = "design/pages/WithLink.tsx", linkedFlow = "design/flows/links.json";
    put(linked, 'export default () => <main><a href="./First.tsx">See fixture</a><button>Pick</button></main>;');
    put(linkedFlow, JSON.stringify({ title: "Links", frames: [{ ...frames[0], id: "linked", page: linked }] }));
    await ev(`location.hash = "flow:links"`);
    const element = await until(() => ev(`(() => {
      const button = document.querySelector('[data-frame="linked"] iframe')?.contentDocument?.querySelector("button");
      return button?.textContent === "Pick" && [button.dataset.cdFile, button.dataset.cdId, [], 1, [null, null, null, button.textContent]];
    })()`), "Link fixture did not load");
    const duplicatePick = (id: unknown) => ({ actionId: "duplicate", targetId: "linked", picks: [{ frameId: "linked", elementId: JSON.stringify(id), label: "Pick" }] });
    const shifted = await api("/links/action", duplicatePick(element));
    const linkedReview = await until(async () => {
      const current = await api("/" + shifted.review.id);
      if (current.status === "failed") throw new Error(current.error);
      return current.status === "complete" && current;
    }, "Variant review did not finish");
    expect(JSON.parse(linkedReview.findings[0].elementId).slice(0, 2)).toEqual([expect.stringMatching(/^design\/prototype\/variants\/.+\/WithLink\.tsx$/), element[1]]); // the copy, at the same position
    const manifest = evidence(readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.method === "turn/start").at(-1));
    expect(manifest[0].nodes.find((n: any) => n.id === linkedReview.findings[0].elementId).text).toBe("Pick");
    const variantDir = join(root, "design/prototype/variants");
    const existing = readdirSync(variantDir).sort();
    const beforeFailure = readFileSync(join(root, linkedFlow), "utf8");
    element[4][3] = "Missing occurrence";
    const invalid = await api("/links/action", duplicatePick(element), 409);
    expect(invalid.error).toContain("selected occurrence");
    expect(readdirSync(variantDir).sort()).toEqual(existing);
    expect(readFileSync(join(root, linkedFlow), "utf8")).toBe(beforeFailure);

    const originalLink = await api("", { flowId: "links", picks: [{ frameId: "linked" }] }, 202);
    const originalLinkReview = await until(async () => {
      const current = await api("/" + originalLink.id);
      return current.status === "complete" && current;
    }, "The original link review did not finish");
    await api("/" + originalLink.id + "/decide", { findingId: originalLinkReview.findings[0].id, decision: "accepted" });
    await api("/" + originalLink.id + "/apply", {});
    const copied = await api("/links/action", { actionId: "cross-frame", targetId: "linked", picks: [{ frameId: "linked" }] });
    expect(copied.matches.map((m: any) => m.frameId)).toEqual([shifted.added[0].frameId]);
    await api("/" + copied.matchId + "/cross-apply", { targets: copied.matches });
    const linkedVariantFile = JSON.parse(linkedReview.findings[0].elementId)[0];
    expect(readFileSync(join(root, linkedVariantFile), "utf8")).toContain('<button style={{ color: "#991b1b" }}>Pick</button>');

    const chatPost = (path: string, data: unknown) => fetch(base + "/__cd/chat/" + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    });
    expect((await chatPost("send", { text: "slow normal chat", provider: "codex" })).status).toBe(202);
    await until(async () => {
      const snapshot = await (await fetch(base + "/__cd/chat")).json();
      return snapshot.conversation?.turnId;
    }, "The normal chat did not start");
    const queued = await api("", { page: first, agent: { id: "claude" }, w: 402, h: 700 }, 202);
    expect(queued.status).toBe("capturing");
    expect(existsSync(join(dir, "claude.log"))).toBe(false);
    expect((await chatPost("stop", {})).status).toBe(202);
    const claudeReview = await until(async () => {
      const current = await api("/" + queued.id);
      if (current.status === "failed") throw new Error(current.error);
      return current.status === "complete" && current;
    }, "The queued Claude review did not run after chat stopped");
    expect(claudeReview.frames[0]).toMatchObject({ page: first, w: 402, h: 700 });
    expect(claudeReview.findings).toEqual([]);
    expect(existsSync(join(root, "review-should-never-write.txt"))).toBe(false);
    const claudeMessages = readFileSync(join(dir, "claude.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(claudeMessages[0].argv).toContain("--strict-mcp-config");
    expect(claudeMessages.find((message) => message.type === "control_response")?.response?.response?.behavior).toBe("deny");

    put("design/cdesign.json", JSON.stringify({ version: 1, mode: "react", tailwind: true }));
    put("design/tailwind.css", '@import "tailwindcss" source(none); @plugin "audit-plugin";');
    put("node_modules/audit-plugin/package.json", JSON.stringify({ name: "audit-plugin", type: "module", exports: "./index.mjs" }));
    put("node_modules/audit-plugin/index.mjs", `
      import { readFileSync } from "node:fs";
      export default ({ addBase }) => addBase({
        button: { "background-color": readFileSync(new URL("../../shade.txt", import.meta.url), "utf8") }
      });
    `);
    const tailwindCases = [
      { id: "tsx", file: "design/pages/Tailwind.tsx", hash: "#actions-menu-open", label: "Action at #actions-menu-open", edit: "font-bold", generated: "/__cd/react/",
        source: 'export default function Page(){return <button>{"Action at " + location.hash}</button>}' },
    ];
    for (const fixture of tailwindCases) {
      const flow = "tailwind-" + fixture.id;
      put(fixture.file, fixture.source);
      put("design/flows/" + flow + ".json", JSON.stringify({ title: flow, frames: [{ ...frames[0], id: fixture.id, page: fixture.file + fixture.hash }] }));
      put("shade.txt", "pink"); // The compiler dependency callback does not see runtime reads inside the plugin.
      const started = await api("", { flowId: flow }, 202);
      const review: ReviewSession = await until(async () => {
        const current = await api("/" + started.id);
        if (current.status === "failed") throw new Error(JSON.stringify(current));
        return current.status === "complete" && current;
      }, "Tailwind review did not complete");
      const finding = review.findings[0];
      expect(finding.operation).toBeDefined();
      const captured = evidence(readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((line) => line.method === "turn/start").at(-1));
      expect(captured[0].nodes.find((node: any) => node.id === finding.elementId).styles["background-color"]).toBe("rgb(255, 192, 203)");
      await api("/" + review.id + "/decide", { findingId: finding.id, decision: "accepted" });

      put("shade.txt", "lime");
      await cmd("Page.navigate", { url: base + "/p/" + fixture.file + "?raw" + fixture.hash });
      await until(() => ev(`(() => {
        const button = document.querySelector("button");
        return button?.dataset.cdFile && button.textContent === ${JSON.stringify(fixture.label)} &&
          getComputedStyle(button).backgroundColor === "rgb(0, 255, 0)" &&
          [...document.querySelectorAll('link[rel="stylesheet"]')].some(link =>
            new URL(link.href).pathname.startsWith(${JSON.stringify(fixture.generated)}));
      })()`), "Tailwind output did not change in the live preview");
      const runtimeId = await ev('document.querySelector("button").dataset.cdId');
      expect(runtimeId).toBe(JSON.parse(finding.elementId!)[1]);
      expect((await api("/" + review.id + "/apply", {}, 409)).error).toContain("Rendered evidence changed");
      expect(readFileSync(join(root, fixture.file), "utf8")).toBe(fixture.source);
      expect((await api("/" + review.id)).findings[0].decision).toBe("accepted");

      put("shade.txt", "pink");
      expect((await api("/" + review.id + "/apply", {})).findings[0].decision).toBe("applied");
      expect(readFileSync(join(root, fixture.file), "utf8")).toContain(fixture.edit);
    }
  } finally {
    foreign.stop(true);
    socket?.close();
    browser?.kill();
    daemon.kill();
    await Promise.all([browser?.exited, daemon.exited]);
    rmSync(dir, { recursive: true, force: true });
  }
}
