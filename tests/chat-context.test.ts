import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectId } from "../src/store";

const cli = join(import.meta.dir, "../src/cli.ts");
const fixture = join(import.meta.dir, "fixtures/fake-codex.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const PAGE = "design/pages/Page.tsx";
const CARD = "design/components/Card.tsx";
const SOURCE = "export default () => <main>\n<h1 className=\"t\">Hi</h1>\n<p>Body</p>\n</main>;";

/** Throwaway project (one page) + daemon on port 0 with a fake `codex` that logs what it receives. */
async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-ctx-"));
  const home = join(dir, "home"), root = join(dir, "project"), bin = join(dir, "bin"), log = join(dir, "codex.log");
  mkdirSync(home); mkdirSync(bin); mkdirSync(join(root, "design/pages"), { recursive: true });
  writeFileSync(join(root, PAGE), SOURCE);
  mkdirSync(join(root, "design/components"), { recursive: true });
  writeFileSync(join(root, CARD), "export default function Card() {\n  return <div className=\"card\">\n    <h2>Title</h2>\n  </div>;\n}\nexport function Preview() { return <Card /> }\n");
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${process.execPath} ${fixture} "$@"\n`);
  chmodSync(join(bin, "codex"), 0o755);
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300", FAKE_CODEX_LOG: log },
    stdout: "ignore", stderr: "pipe",
  });
  cleanups.push(async () => { daemon.kill(); await daemon.exited; rmSync(dir, { recursive: true, force: true }); });
  let port = 0;
  for (let i = 0; i < 200 && !port; i++) { try { port = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).port; } catch { await Bun.sleep(50); } }
  expect(port).toBeGreaterThan(0);
  const base = `http://127.0.0.1:${port}`, id = projectId(root);
  const url = (p: string) => `${base}/__cd/${p}${p.includes("?") ? "&" : "?"}project=${id}`;
  const post = (p: string, body: unknown) => fetch(url(p), { method: "POST", body: JSON.stringify(body) });
  const until = async <T,>(fn: () => Promise<T> | T, ms = 10000) => {
    const t = Date.now();
    while (Date.now() - t < ms) { const v = await fn(); if (v) return v as NonNullable<T>; await Bun.sleep(25); }
    throw new Error("timed out");
  };
  /** Pretend a viewer tab is on `file` with `cdId` selected, exactly like ui/index.tsx and overlay.js report it. */
  const tab = async (tabId: string, file: string | null, cdId?: string) => {
    await post("page", { tabId, file });
    if (cdId) await post("selection", { tabId, selection: { file, cdId, uses: [], selector: "h1.t", tag: "h1", text: "Hi" } });
  };
  const chips = async (tabId: string) => (await fetch(url(`chat/context?tab=${tabId}`))).json() as Promise<any>;
  const prompts = () => { try { return readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((m) => m.method === "turn/start").map((m) => m.params.input[0].text as string); } catch { return []; } };
  const idle = () => until(async () => !(await (await fetch(url("chat"))).json() as any).busy);
  const send = async (body: object) => { const r = await post("chat/send", { provider: "codex", ...body }); if (r.ok) await idle(); return r; };
  const snap = async () => (await fetch(url("chat"))).json() as Promise<any>;
  const page = async (file: string) => (await fetch(`${base}/p/${file}?project=${id}`)).text();
  return { root, page, url, post, tab, chips, prompts, send, snap, until };
}

test("chips follow each tab's page and selection; tabs and unknown tabs do not leak", async () => {
  const b = await boot();
  expect(await b.chips("nobody")).toEqual({ page: null, selection: null, selections: [] }); // nothing open is a valid state
  await b.tab("a", PAGE, "2:1");
  await b.tab("b", PAGE);
  expect(await b.chips("a")).toMatchObject({ page: { file: PAGE, state: "ok" }, selection: { file: PAGE, cdId: "2:1", tag: "h1", state: "ok" } });
  expect((await b.chips("b")).selection).toBeNull();
  expect((await b.chips("a")).selections).toMatchObject([{ kind: "element", file: PAGE, cdId: "2:1", state: "ok" }]); // a single pick is a one-item list too
  await b.tab("a", null); // navigating away clears that tab's selection too
  expect(await b.chips("a")).toEqual({ page: null, selection: null, selections: [] });
});

test("chips report a deleted file and a stale element as recoverable states", async () => {
  const b = await boot();
  await b.tab("a", PAGE, "2:1");
  writeFileSync(join(b.root, PAGE), "export default () => <main>\n</main>;"); // the element is gone
  expect((await b.chips("a")).selection.state).toBe("stale");
  rmSync(join(b.root, PAGE));
  const c = await b.chips("a");
  expect(c.page.state).toBe("missing");
  expect(c.selection.state).toBe("missing");
});

test("send snapshots the page and element for the agent and the saved message; removed chips send nothing", async () => {
  const b = await boot();
  const r = await b.send({ text: "make it blue", context: { page: { file: PAGE }, selection: { file: PAGE, cdId: "2:1" } } });
  expect(r.status).toBe(202);
  const [prompt] = b.prompts();
  expect(prompt.startsWith("make it blue")).toBe(true);
  expect(prompt).toContain(`Open page: ${PAGE}`);
  expect(prompt).toContain(`Selected element: ${PAGE} at 2:1\n`);
  expect(prompt).toContain('<h1 className="t">Hi</h1>');
  expect(prompt).not.toContain("<p>Body</p>"); // only the element, not the whole file
  const s = await b.snap();
  const user = s.conversation.items.find((i: any) => i.kind === "user");
  expect(user.text).toBe("make it blue");
  expect(user.context.map((c: any) => c.kind)).toEqual(["page", "element"]);

  // chips removed: the page chip is gone, so only the selection travels; nothing at all sends the bare text
  await b.send({ text: "just text", conversationId: s.conversation.id });
  expect(b.prompts()[1]).toStartWith("just text\n\n");
  expect(b.prompts()[1]).toContain("Group related pages by feature or screen type under design/pages/");
  // later navigation never touches the message already sent
  await b.tab("a", null);
  expect((await b.snap()).conversation.items.find((i: any) => i.kind === "user").context).toHaveLength(2);
});

test("context is validated against this project: foreign, missing and stale references are refused and start nothing", async () => {
  const b = await boot();
  for (const context of [
    { page: { file: "../../etc/passwd" } },
    { page: { file: "design/pages/Gone.tsx" } },
    { selection: { file: "../x.tsx", cdId: "1:1" } },
    { selection: { file: PAGE, cdId: "99:9" } },
    { selection: { file: PAGE, cdId: "nope" } },
    { comments: ["zzzzzz"] },
  ]) {
    const r = await b.post("chat/send", { provider: "codex", text: "hi", context });
    expect([400, 409]).toContain(r.status);
    expect((await r.json() as any).error).toBeTruthy();
  }
  expect(b.prompts()).toEqual([]);
  expect((await b.snap()).conversations).toEqual([]);
});

test("the Components space keeps up to 20 mixed component and element picks per tab, validated and backward-compatible", async () => {
  const b = await boot();
  const picks = [{ kind: "component", file: CARD }, { kind: "element", file: CARD, cdId: "3:5", selector: "h2", tag: "h2", text: "Title" }, { kind: "element", file: PAGE, cdId: "2:1", tag: "h1" }];
  const r = await b.post("selection", { tabId: "s", selections: [...picks, picks[0]] }); // a duplicate is kept once
  expect(r.status).toBe(200);
  const chips = await b.chips("s");
  expect(chips.selections).toMatchObject([
    { kind: "component", file: CARD, name: "Card", state: "ok" },
    { kind: "element", file: CARD, cdId: "3:5", tag: "h2", state: "ok" },
    { kind: "element", file: PAGE, cdId: "2:1", state: "ok" },
  ]);
  expect(chips.selection).toMatchObject({ file: PAGE, cdId: "2:1" }); // older readers see the last element
  expect((await (await fetch(b.url("page?tab=s"))).json() as any).selections).toHaveLength(3); // `cdesign page` and the overlay read it here

  // over the cap, malformed, foreign, missing and stale picks are refused and the stored picks stay as they were
  const many = Array.from({ length: 21 }, (_, i) => ({ kind: "element", file: PAGE, cdId: `${i + 1}:1` }));
  for (const [selections, status] of [
    [many, 400], ["nope", 400], [[{ kind: "frame", file: CARD }], 400], [[{ kind: "element", file: CARD, cdId: "x" }], 400],
    [[{ kind: "component", file: "../../etc/passwd" }], 409], [[{ kind: "component", file: "design/components/Gone.tsx" }], 409],
    [[{ kind: "component", file: PAGE }], 409], [[{ kind: "element", file: CARD, cdId: "40:1" }], 409],
  ] as const) {
    const bad = await b.post("selection", { tabId: "s", selections });
    expect(bad.status).toBe(status);
    expect((await bad.json() as any).error).toBeTruthy();
  }
  expect((await b.chips("s")).selections).toHaveLength(3);
  // a file change makes a pick stale (shown, not sent); the single-selection payload still replaces everything
  writeFileSync(join(b.root, CARD), "export default function Card() { return null }\nexport function Preview() { return <Card /> }\n");
  expect((await b.chips("s")).selections.map((x: any) => x.state)).toEqual(["ok", "stale", "ok"]);
  // a kept pick that went stale does not block changing the rest; a new stale pick is still refused
  expect((await b.post("selection", { tabId: "s", selections: [...picks.slice(0, 2), { kind: "element", file: CARD, cdId: "1:42" }] })).status).toBe(409);
  expect((await b.post("selection", { tabId: "s", selections: picks.slice(1) })).status).toBe(200);
  expect((await b.chips("s")).selections.map((x: any) => x.state)).toEqual(["stale", "ok"]);
  await b.post("selection", { tabId: "s", selection: { file: PAGE, cdId: "2:1", uses: [], selector: "h1.t", tag: "h1", text: "Hi" } });
  expect((await b.chips("s")).selections).toMatchObject([{ kind: "element", file: PAGE, cdId: "2:1" }]);
  expect((await b.post("selection", { tabId: "s", selections: [] })).status).toBe(200);
  expect(await b.chips("s")).toMatchObject({ selection: null, selections: [] });
});

test("selection writes carry a sequence: a late older write never replaces a newer pick or resurrects a cleared one", async () => {
  const b = await boot();
  await b.tab("q", PAGE);
  const pick = (cdId: string, tag: string, seq: number) => b.post("selection", { tabId: "q", seq, selection: { file: PAGE, cdId, uses: [], selector: tag, tag, text: "" } });
  await pick("3:1", "p", 20); // B landed first
  expect(await (await pick("2:1", "h1", 10)).json()).toMatchObject({ ok: true, stale: true }); // A answered late
  expect((await b.chips("q")).selection).toMatchObject({ cdId: "3:1", tag: "p" });
  await b.post("selection", { tabId: "q", seq: 30, selection: null }); // cleared
  await pick("3:1", "p", 25);
  expect((await b.chips("q")).selection).toBeNull();
  // the Components list follows the same order; mixed picks keep theirs
  const mixed = [{ kind: "component", file: CARD }, { kind: "element", file: PAGE, cdId: "2:1", tag: "h1" }, { kind: "element", file: CARD, cdId: "3:5", tag: "h2" }];
  await b.post("selection", { tabId: "q", seq: 40, selections: mixed });
  await b.post("selection", { tabId: "q", seq: 35, selections: [] });
  expect((await b.chips("q")).selections.map((x: any) => x.cdId ?? x.file)).toEqual([CARD, "2:1", "3:5"]);
  // writes without a sequence (older clients, the CLI) still apply; another tab is unaffected
  await b.post("selection", { tabId: "q", selection: null });
  expect((await b.chips("q")).selections).toEqual([]);
  expect((await b.chips("other")).selection).toBeNull();
});

test("send attaches mixed picks: components by file, elements with their snippet; refuses more than 20 or stale ones", async () => {
  const b = await boot();
  const r = await b.send({ text: "tighten these", context: { selections: [{ kind: "component", file: CARD }, { kind: "element", file: PAGE, cdId: "2:1", tag: "h1" }] } });
  expect(r.status).toBe(202);
  const [prompt] = b.prompts();
  expect(prompt).toContain(`Selected component: Card (${CARD})`);
  expect(prompt).toContain(`Selected element: ${PAGE} at 2:1 <h1>`);
  expect(prompt).toContain('<h1 className="t">Hi</h1>');
  expect((await b.snap()).conversation.items.find((i: any) => i.kind === "user").context.map((c: any) => c.kind)).toEqual(["component", "element"]);
  const many = Array.from({ length: 21 }, () => ({ kind: "component", file: CARD }));
  for (const context of [
    { selections: Array.from({ length: 21 }, (_, i) => ({ kind: "element", file: PAGE, cdId: `${i + 1}:1` })) },
    { selections: "x" },
    { selections: [{ kind: "element", file: CARD, cdId: "40:1" }] },
    { selections: [{ kind: "component", file: "design/components/Gone.tsx" }] },
  ]) {
    const bad = await b.post("chat/send", { provider: "codex", text: "hi", context });
    expect([400, 409]).toContain(bad.status);
  }
  expect((await b.post("chat/send", { provider: "codex", text: "hi", context: { selections: many } })).status).toBe(400); // the cap counts before duplicates are dropped
  expect(b.prompts()).toHaveLength(1);
});

test("comments reach the agent only when attached, once, and leave the undelivered pool", async () => {
  const b = await boot();
  const made = await (await b.post("comments", { file: PAGE, cdId: "2:1", selector: "h1.t", text: "Make the heading bigger" })).json() as any;
  await b.send({ text: "plain message" });
  expect(b.prompts()[0]).not.toContain(made.id); // an unresolved comment is not included by itself

  const r = await b.send({ text: "apply this", conversationId: (await b.snap()).conversation.id, context: { comments: [made.id, made.id] } });
  expect(r.status).toBe(202);
  const prompt = b.prompts()[1];
  expect(prompt).toContain(`Comment ${made.id} on ${PAGE} at 2:1: "Make the heading bigger"`);
  expect(prompt.split("Make the heading bigger").length).toBe(2); // not duplicated
  expect(prompt).toContain(`cdesign resolve ${made.id}`); // the guide: apply, then mark done
  const user = (await b.snap()).conversation.items.filter((i: any) => i.kind === "user")[1];
  expect(user.context).toHaveLength(1);

  const after = (await (await fetch(b.url("comments"))).json() as any[]).find((c) => c.id === made.id);
  expect(after.status).toBe("sent"); // delivered by chat: not re-attached, still resolvable
  expect((await (await b.post("send", {})).json() as any).queued).toBe(0);
});

test("an agent's design edit reloads the preview, and the edit is reversible", async () => {
  const b = await boot();
  const events = await fetch(b.url("events"));
  const reader = events.body!.getReader();
  let seen = "";
  const pump = (async () => { const dec = new TextDecoder(); for (;;) { const { value, done } = await reader.read(); if (done) return; seen += dec.decode(value); } })();
  // the heading is in the page's compiled bundle
  const html = async () => (await fetch(b.url((await b.page(PAGE)).match(/\/__cd\/(react\/[a-f0-9]+\/page\.js)/)![1]))).text();
  expect(await html()).toContain('"Hi"');
  await b.send({ text: "design-edit", context: { page: { file: PAGE }, selection: { file: PAGE, cdId: "2:1" } } });
  await b.until(() => seen.includes("data: reload"));
  expect(await html()).toContain('"Edited"');
  seen = "";
  await b.send({ text: "design-revert", conversationId: (await b.snap()).conversation.id });
  await b.until(() => seen.includes("data: reload"));
  expect(await html()).toContain('"Hi"');
  await reader.cancel(); await pump.catch(() => {});
});
