import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectId } from "../src/store";
import type { ReviewSession } from "../src/review-contract";

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const cli = join(import.meta.dir, "../src/cli.ts");
const fixture = join(import.meta.dir, "fixtures/fake-codex.ts");
const claudeFixture = join(import.meta.dir, "fixtures/fake-claude.ts");

async function until<T>(fn: () => T | Promise<T>, message: string, timeout = 30_000): Promise<NonNullable<T>> {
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

test.skipIf(!chrome)("Chromium review captures a mixed flow, focuses exact occurrences and applies accepted decisions safely", () => runChecks("review"), 120_000);
test.skipIf(!chrome)("Chromium generates, cancels, retries, compares and combines staged takes", () => runChecks("takes"), 120_000);
test.skipIf(!chrome)("Chromium repairs structural previews and rejects persistently unchanged results", () => runChecks("preview"), 120_000);

async function runChecks(scenario: "review" | "takes" | "preview") {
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
  const initialHtml = `<link rel="stylesheet" href="/p/${styleFile}"><main><c-button label="First" /><c-button label="Second" />
<output id="state-probe"></output><output id="fixture-probe">Loading</output></main>
<script>
  const image = new Image();
  image.onload = () => document.querySelector("button").style.backgroundColor = image.naturalWidth === 1 ? "pink" : "lime";
  image.src = "/${imageFile}";
  fetch("/design/action-label.txt").then(r=>r.text()).then(label=>{
    const button = document.querySelector("button");
    if (label) button.textContent = label;
    else button.remove();
  });
  const paint = () => document.getElementById("state-probe").textContent = location.hash === "#open" ? "Open" : "Saved";
  addEventListener("hashchange", paint); paint();
  const captured = new URLSearchParams(location.search).has("cd-capture");
  const status = (path, options) => fetch(path,options).then(r=>r.ok?"allowed":"failed").catch(()=>"blocked");
  Promise.all([
    fetch("/design/fixture.json").then(r=>r.json()).then(x=>x.label),
    status("/design/fixture.json",{method:"HEAD"}),
    captured ? status("/design/fixture.json",{method:"POST",body:"attempt"}) : "",
    captured ? status("http://127.0.0.1:${foreign.port}/fixture") : "",
    captured ? status("/__cd/files") : ""
  ]).then(result => document.getElementById("fixture-probe").textContent = result.join("|"))
    .catch(() => document.getElementById("fixture-probe").textContent = "Fixture failed");
</script>`;
  const initialComponent = '<button style="color:#777">{{label}}</button>';
  const first = "design/pages/First.html", component = "design/components/button.html", second = "design/pages/Second.tsx";
  put("design/cdesign.json", JSON.stringify({ version: 1, mode: "html", tailwind: false }));
  put(first, initialHtml);
  put(component, initialComponent);
  put("design/pages/Compatible.html", '<main><c-button label="Same pattern" /><button>Same pattern</button></main>');
  put("design/pages/LocalButton.tsx", 'export default function LocalButton({label}:{label:string}) {return <button>{label}</button>}');
  const bundledImage = readFileSync(join(import.meta.dir, "../ui/icon-192.png"));
  put("design/pages/action-preview.png", bundledImage);
  put(second, 'import LocalButton from "./LocalButton";\nimport image from "./action-preview.png";\nexport default function Page(){return <main style={{paddingTop:1600}}><LocalButton label={"Action at " + location.hash}/><img src={image} alt="Bundled fixture" width={16}/></main>}');
  const frames = [
    { id: "html", page: first, x: 0, y: 0, w: 430, h: 700 },
    { id: "compatible", page: "design/pages/Compatible.html", x: 530, y: 0, w: 430, h: 700 },
    ...Array.from({ length: 3 }, (_, i) => ({ id: "context-" + i, page: first, x: 1200 + i * 600, y: 0, w: 430, h: 700 })),
    { id: "tsx", page: second + "#actions-menu-open", x: 12_000, y: 600, w: 430, h: 620 },
    { id: "closed", page: second, x: 12_800, y: 600, w: 430, h: 620 },
  ];
  const flowFile = "design/flows/main.json";
  put(flowFile, JSON.stringify({ title: "Checkout", frames: scenario === "review" ? frames : frames.slice(0, 2) }));
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec ${process.execPath} ${claudeFixture} "$@"\n`, { mode: 0o755 });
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
    socket.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
    };
    const send = (method: string, params: object = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
      const id = ++serial;
      pending.set(id, { resolve, reject });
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
    const reviewId = () => ev(`sessionStorage.getItem("cd-review:flow:main")`) as Promise<string>;
    const pageColor = () => ev(`(() => { const f=document.querySelector('[data-frame="html"] iframe'); return [...f.contentDocument.querySelectorAll('button')].map(x=>f.contentWindow.getComputedStyle(x).color); })()`);
    await cmd("Page.enable");
    await cmd("Page.navigate", { url: base + "/" });
    await until(() => ev(`document.querySelector("#map")?.hidden===false && !!document.querySelector('[data-frame="html"]')`), "Canvas was not the default");
    expect(await ev(`document.querySelector('.review-launch').getAttribute('aria-expanded')`)).toBe("false");
    expect(await ev(`document.querySelector('.cv-viewport').clientWidth > innerWidth - 24`)).toBe(true);
    const selection = [{ frameId: "html", label: "First" }];
    const readFrames = () => JSON.parse(readFileSync(join(root, flowFile), "utf8")).frames;
    const snapshot = async (cid: string) => (await fetch(base + "/__cd/chat?c=" + cid)).json();
    const stagedFolders = (run: { takes: { deck: { stack: { page: string }[] } } }) => run.takes.deck.stack.map((s: { page: string }) => s.page.split("/").slice(0, 4).join("/")) as string[];

    if (scenario === "preview") {
      const structural = await api("", { flowId: "main", picks: selection, brief: "Test structural preview" }, 202);
      const report = await until(async () => {
        const result = await api("/" + structural.id);
        return result.status === "complete" && result;
      }, "Structural review did not finish");
      const finding = report.findings[0];
      expect(finding.kind).toBe("structural");
      expect(finding.elementId).toBeUndefined();
      const before = readFileSync(join(root, first), "utf8");
      put("takes-test-mode", "repair");
      const generated = await api("/" + report.id + "/preview", { findingId: finding.id, revision: finding.revision });
      const improved = await until(async () => {
        const { conversation } = await snapshot(generated.conversationId);
        return conversation.last && conversation;
      }, "Generated preview did not finish");
      expect(improved.error).toBeNull();
      expect(improved.last).toBe("completed");
      expect(improved.items.some((item: any) => item.text?.includes("Refining the affected designs"))).toBe(true);
      const copy = readFrames().find((f: any) => f.id === "html");
      expect(copy.originalPage).toBe(first);
      expect(copy.stack.map((item: any) => item.page)).toEqual([first, improved.takes.deck.page]);
      expect(readFileSync(join(root, copy.stack[1].page), "utf8")).toContain("fixture staged work");
      expect(readFileSync(join(root, first), "utf8")).toBe(before);
      await until(() => ev(`!!document.querySelector('[data-frame="${copy.id}"] [title="Open stack viewer"]')`), "Copy missing from canvas");
      await ev(`document.querySelector('[data-frame="${copy.id}"] [title="Open stack viewer"]').click()`);
      await ready("Replace original");
      await ready("Discard stack");
      expect(await ev("document.querySelector('.sv-rationale').textContent")).toContain("increase label contrast");
      await ev("document.querySelectorAll('.sv-thumb')[0].click()");
      await until(() => ev(`!(${button("Replace original")})`), "Original cannot replace itself");
      await ev("document.querySelectorAll('.sv-thumb')[1].click()");
      await ready("Replace original");
      const variantFolder = copy.stack[1].page.match(/^design\/prototype\/variants\/[a-f0-9-]{36}\//)![0];
      await click("Discard stack");
      await until(() => ev("!document.querySelector('.sv-overlay')"), "Discard stack did not close the stack viewer");
      await until(() => !existsSync(join(root, variantFolder)), "Discard stack did not delete the variant folder");
      expect(readFrames().find((f: any) => f.id === "html")?.stack).toBeUndefined();
      expect(readFileSync(join(root, first), "utf8")).toBe(before);
      // A standalone preview creates a comparison board. Two no-op edits must leave only the original.
      rmSync(join(root, "takes-test-mode"));
      const standalone = await api("", { page: first, w: 430, h: 700, brief: "Test structural preview" }, 202);
      const single = await until(async () => {
        const result = await api("/" + standalone.id);
        return result.status === "complete" && result.findings[0];
      }, "Standalone review did not produce a finding");
      const attempt = await api("/" + standalone.id + "/preview", { findingId: single.id, revision: single.revision });
      const rejected = await until(async () => {
        const { conversation } = await snapshot(attempt.conversationId);
        return conversation.last && conversation;
      }, "Unchanged copy did not finish verification");
      expect(rejected.last).toBe("failed");
      expect(rejected.error).toContain("No edits");
      expect(JSON.stringify(rejected.items)).toContain("visually identical");
      expect(rejected.items.filter((item: any) => item.text?.includes("Refining the affected designs"))).toHaveLength(1);
      for (const folder of stagedFolders(rejected)) expect(existsSync(join(root, folder))).toBe(true);
      const followUp = await fetch(base + "/__cd/chat/send", { method: "POST", body: JSON.stringify({
        conversationId: attempt.conversationId, text: "Where is the copy?",
      }) });
      expect(followUp.ok).toBe(true);
      const resumed = await until(async () => {
        const { conversation } = await snapshot(attempt.conversationId);
        return conversation.last === "completed" && conversation;
      }, "Follow-up did not complete");
      const recovery = resumed.items.find((item: any) => item.kind === "notice" && item.status === "failed");
      expect(recovery.text).toContain(rejected.error);
      expect(recovery.text).toContain(rejected.takes.deck.page);
      expect(readFileSync(log, "utf8")).toContain("Previous generation outcome");
      const comparison = JSON.parse(readFileSync(join(root, "design/flows/" + attempt.flowId + ".json"), "utf8"));
      expect(comparison.frames.map((f: { page: string }) => f.page)).toEqual([first]);
      return;
    }

    if (scenario === "takes") {
      const chatClick = (label: string) => ev(`[...document.querySelectorAll("#chat button")].find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
      put("takes-test-mode", "fail");
      const takes = await api("/main/action", { actionId: "takes", targetId: "html", picks: selection, intent: "Use the original content" });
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
      const changed = readFrames().map((f: { id: string; title?: string }) => f.id === "html" ? { ...f, title: "Concurrent board edit" } : f);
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

      // Reload the board, retry explicitly, and reject another request for the same old attempt.
      await cmd("Page.navigate", { url: base + "/?fixtureReload=takes#flow:main" });
      const savedChoice = JSON.stringify(`[data-id="${cid}"] .cc-open`);
      await until(() => ev(`location.search === "?fixtureReload=takes" && !!document.querySelector('[data-frame="html"]') && !!document.querySelector(${savedChoice})`), "The board and chat history did not load after reload");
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
      expect(readFrames().find((f: { id: string }) => f.id === "html").title).toBe("Concurrent board edit");
      const deck: { id: string; page: string; title?: string; originalPage?: string; stack?: { page: string; title?: string }[] } =
        readFrames().find((f: { id: string }) => f.id === "html");
      expect(deck.originalPage).toBe(first);
      expect(deck.stack).toHaveLength(6);
      expect(deck.stack![0].page).toBe(first);
      for (const [i, entry] of deck.stack!.slice(1).entries())
        expect(readFileSync(join(root, entry.page), "utf8")).toContain(`fixture staged work ${i + 1}`);
      const folders = deck.stack!.slice(1).map((s) => s.page.split("/").slice(0, 4).join("/"));
      expect(new Set(folders).size).toBe(5);
      expect(new Set(deck.stack!.slice(1).map((s) => s.title)).size).toBe(5);
      await until(async () => !(await (await fetch(base + "/__cd/chat")).json()).busy, "Takes turn did not finish");
      const takesPrompt = readFileSync(log, "utf8");
      for (const folder of folders) expect(takesPrompt).toContain(folder);
      expect(deck.stack![1].title).toContain("Concept 1");
      const prompts = takesPrompt.trim().split("\n").map(line => JSON.parse(line)).filter(m => m.method === "turn/start").map(m => m.params.input);
      const designTurn = prompts.find(input => input[0].text.startsWith("Design 5 distinct takes on"));
      expect(designTurn).toHaveLength(2);
      expect(designTurn[0].text).not.toContain("Always make changes in the shared component itself");
      expect(prompts.find(input => input[0].text.startsWith("Compare rendered designs"))).toHaveLength(8);
      const inspect = await api("/inspect", { pages: [first, deck.stack![1].page], w: 430, h: 700 });
      expect(inspect.frames[0].nodes.some((n: any) => n.tag === "button")).toBe(true);
      expect(inspect.width).toBeGreaterThan(430);
      await api("/inspect", { pages: ["../private.html"], w: 430, h: 700 }, 400);

      await until(() => ev(`!!document.querySelector('[data-frame="${deck.id}"] [title="Open stack viewer"]')`), "Deck missing from canvas");
      await ev(`document.querySelector('[data-frame="${deck.id}"] [title="Open stack viewer"]').click()`);
      await ready("Iterate");
      expect(await ev("document.querySelector('.sv-rationale').textContent")).toContain("Simplify ordering");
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
    for (const [frame, shift] of [["html", false], ["compatible", true]] as const) {
      const point = await pos(frame);
      await mouse("mousePressed", point, shift);
      await mouse("mouseReleased", point, shift);
    }
    await until(() => ev(`document.querySelectorAll(".frame.sel").length === 2`), "Shift did not select multiple frames");
    const anchor = await pos("html");
    const zoom = await ev(`new DOMMatrix(getComputedStyle(document.querySelector(".cv-canvas")).transform).a`);
    await mouse("mousePressed", anchor);
    await mouse("mouseMoved", { x: anchor.x + 100 * zoom, y: anchor.y });
    await until(() => ev(`parseInt(document.querySelector('[data-frame="html"]').style.left)===100`), "Group did not move at the current zoom");
    await mouse("mouseMoved", { x: anchor.x + 300 * zoom, y: anchor.y });
    await until(() => ev(`!!document.querySelector(".cv-blocked")`), "Moving the group into a neighbor did not block");
    expect(await ev(`[...document.querySelectorAll(".frame")].slice(0,3).map(f=>parseInt(f.style.left))`)).toEqual([100, 630, 1200]);
    await mouse("mouseReleased", { x: anchor.x + 300 * zoom, y: anchor.y });
    await until(() => JSON.parse(readFileSync(join(root, flowFile), "utf8")).frames[0].x === 100, "Last legal geometry was not saved");
    await ev("window.__beforeReviewReload = true");
    await cmd("Page.reload");
    await until(() => ev(`!window.__beforeReviewReload && document.querySelectorAll(".frame.sel").length === 2 && parseInt(document.querySelector('[data-frame="html"]').style.left)===100`), "Geometry or multi-selection was not restored");
    await ev(`document.querySelector(".review-launch").click()`);
    await ready("Review selection");
    await ev("document.querySelector('.review-settings summary').click()");
    expect(await ev("document.querySelector('.review-settings select').value")).toBe("improve");
    await ev("document.querySelector('.review-settings summary').click()");
    await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", cancelable: true }))`); // Escape clears the frame selection
    await ready("Review this flow");
    expect(await ev(`!document.querySelector('#ltabs') && !!document.querySelector('#chat .cc-suggest .review-actions')`)).toBe(true); // suggestions sit inside the chat
    const liveFrame = `document.querySelector('[data-frame="html"] iframe')`;
    await until(() => ev(`${liveFrame}?.contentDocument?.getElementById("fixture-probe")?.textContent.startsWith("Fixture ready|allowed")`), "Live fixture did not load");
    await ev(`${liveFrame}.contentWindow.location.hash = "open"`);
    await until(() => ev(`${liveFrame}.contentDocument.getElementById("state-probe")?.textContent === "Open"`), "Live hash did not reach Open");
    await api("", { flowId: "main", liveStates: [{ frameId: "html", configuredPage: second, hash: "#open" }] }, 409);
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
    expect(s.findings.map((f) => f.frameId)).toEqual(["html", "tsx"]);
    expect(s.warnings.join(" ")).toContain("invalid or ambiguous");
    expect(s.findings[0].elementId).not.toBe(s.findings[1].elementId);
    const turns = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.method === "turn/start");
    expect(turns.map((t) => t.params.input.length - 1)).toEqual([5, 2]);
    expect(turns[0].params.input[0].text).toContain("Focus on the ordering task");
    const evidence = (turn: any) => JSON.parse(turn.params.input[0].text.split("Captured evidence JSON:\n")[1]).manifest;
    const probe = (frame: any, id: string) => frame.nodes.find((n: any) => n.tag === "output" && JSON.parse(n.id)[4][0] === id).text;
    const capturedHtml = evidence(turns[0]).find((f: any) => f.id === "html");
    expect(capturedHtml.page).toBe(first + "#open");
    expect(probe(capturedHtml, "state-probe")).toBe("Open");
    expect(probe(capturedHtml, "fixture-probe")).toBe("Fixture ready|allowed|blocked|blocked|blocked");
    expect(evidence(turns[1]).find((f: any) => f.id === "tsx").page).toBe(second + "#actions-menu-open");
    expect(foreignReads).toBe(0);
    const dedicatedThreads = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((x) => x.method === "thread/start");
    expect(dedicatedThreads.every((t) => t.params.ephemeral && t.params.config["mcp_servers.fixture.enabled"] === false)).toBe(true);
    expect(turns.every((t) => t.params.approvalPolicy === "never" && t.params.sandboxPolicy.type === "readOnly" && !t.params.sandboxPolicy.networkAccess)).toBe(true);
    expect(existsSync(join(root, "review-should-never-write.txt"))).toBe(false);
    expect(readFileSync(join(root, first), "utf8")).toBe(initialHtml);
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
    expect(readFileSync(join(root, first), "utf8")).toBe(initialHtml);
    expect((await api("/" + id)).findings[0].decision).toBe("accepted");
    put(imageFile, bitmap(1));
    put(styleFile, style("blue"));
    await ev(`${liveFrame}.contentWindow.location.reload()`);
    await until(async () => (await ev(liveStyles))?.[3] === "rgb(0, 0, 255)", "The replacement stylesheet did not affect rendering");
    expect((await ev(liveStyles)).slice(0, 2)).toEqual(beforeImageChange.slice(0, 2));
    expect((await api("/" + id + "/apply", applyRequest, 409)).error).toContain("Rendered evidence changed");
    expect(readFileSync(join(root, first), "utf8")).toBe(initialHtml);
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
    expect(readFileSync(join(root, first), "utf8")).toBe(initialHtml);
    expect((await api("/" + id)).findings[0].decision).toBe("accepted");
    expect((await api("/" + id + "/handoff")).text).toBe(handoff);
    put(labelFile, "First");
    await click("Apply to prototype");
    await click("Confirm shared edits");
    await until(async () => (await api("/" + id)).findings[0].decision === "applied", "Accepted change was not applied");
    expect(readFileSync(join(root, first), "utf8")).toContain('<c-button label="First" style="color: #991b1b;"');
    expect(readFileSync(join(root, first), "utf8")).toContain('<c-button label="Second" />');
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
      targets: cross.matches, liveStates: [{ frameId: "compatible", configuredPage: "design/pages/Compatible.html", hash: "#changed" }],
    }, 409);
    await api("/" + cross.matchId + "/cross-apply", { targets: cross.matches });
    const compatible = readFileSync(join(root, "design/pages/Compatible.html"), "utf8");
    expect(compatible).toContain('<c-button label="Same pattern" style="color: #991b1b;"');
    expect(compatible).toContain("<button>Same pattern</button>");
    const staleCross = await api("/main/action", crossRequest);
    const replacement = '<button style="color:#777">UNRELATED</button>\n' + initialComponent;
    put(component, replacement);
    await api("/main/action", crossRequest, 409);
    await api("/" + staleCross.matchId + "/cross-apply", { targets: staleCross.matches }, 409);
    expect(readFileSync(join(root, "design/pages/Compatible.html"), "utf8")).toBe(compatible);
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

    put("design/flows/broken.json", JSON.stringify({ title: "Broken", frames: [{ ...frames[0], page: "design/missing.html" }] }));
    const beforeBroken = readFileSync(log, "utf8").match(/"method":"turn\/start"/g)?.length;
    const broken = await api("", { flowId: "broken" }, 202);
    const failure = await until(async () => {
      const current = await api("/" + broken.id);
      return current.status === "failed" && current;
    }, "Unavailable frame was not reported");
    expect(failure.frames[0].error).toBeTruthy();
    expect(readFileSync(log, "utf8").match(/"method":"turn\/start"/g)?.length).toBe(beforeBroken);

    const linked = "design/pages/WithLink.html", linkedFlow = "design/flows/links.json";
    put(linked, '<main><a href="./First.html">See fixture</a><button>Pick</button></main>');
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
    }, "Variant with shifted source positions did not finish");
    expect(JSON.parse(linkedReview.findings[0].elementId)[1]).not.toBe(element[1]);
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
    expect(readFileSync(join(root, linkedVariantFile), "utf8")).toContain('<button style="color: #991b1b;">Pick</button>');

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

    put("design/cdesign.json", JSON.stringify({ version: 1, mode: "html", tailwind: true }));
    put("design/tailwind.css", '@import "tailwindcss" source(none); @plugin "audit-plugin";');
    put("node_modules/audit-plugin/package.json", JSON.stringify({ name: "audit-plugin", type: "module", exports: "./index.mjs" }));
    put("node_modules/audit-plugin/index.mjs", `
      import { readFileSync } from "node:fs";
      export default ({ addBase }) => addBase({
        button: { "background-color": readFileSync(new URL("../../shade.txt", import.meta.url), "utf8") }
      });
    `);
    const tailwindCases = [
      { id: "html", file: "design/pages/Tailwind.html", hash: "", label: "First", edit: "#b91c1c", generated: "/__cd/tailwind.css",
        source: '<main><c-button label="First" /></main>' },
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
