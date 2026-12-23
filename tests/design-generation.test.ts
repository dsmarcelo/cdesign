import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { placementVersion } from "../src/board-layout";
import { addFrame, createFlow, deleteFlow, readFlow, removeFrame, stackFrame, updateFlow } from "../src/flows";
import { createReviewVariants, hasStagedEdits, promoteVariant, publishTakes, stagedFingerprint, stagedVariantEntry, takesPublished, takesStillStaged, variantDir, visibleVariantEntry } from "../src/review-variants";
import { DesignReview } from "../src/design-review";
import { ProjectChat } from "../src/chat";
import { saveConversation } from "../src/chat-store";
import { PROVIDERS } from "../src/chat-registry";
import type { Provider, ProviderSession } from "../src/chat-providers";
import { directions } from "../src/design-generation";
import { buildReact } from "../src/react";
import { beginReviewCapture, inputVersion } from "../src/review-capture";

test("direction plans enforce count, distinct names and a complete brief", () => {
  const plan = { name: "Quick order", hypothesis: "Reduce taps", layout: "Action first", preserve: "Catalog", avoid: "Nested menus" };
  expect(directions(JSON.stringify([plan]), 1, true)).toEqual([plan]);
  expect(() => directions(JSON.stringify([plan]), 5, true)).toThrow("1 of 5");
  expect(() => directions(JSON.stringify([plan, { ...plan, name: " QUICK ORDER " }]), 2, true)).toThrow("duplicate");
  expect(() => directions('[{"name":"Empty"}]', 1, true)).toThrow("missing hypothesis, layout, preserve, avoid");
});

test("direction plans normalize verbose fields, string lists, prose wrappers and single objects", () => {
  const longLayout = "Split the page into a sticky cart summary and a filterable product grid. ".repeat(12).trim();
  const longName = "Streamlined product picker with instant quantity controls and live cart summary";
  const verbose = {
    name: longName,
    hypothesis: "Faster product selection",
    layout: longLayout,
    preserve: ["Product pricing", "Stock badges"],
    avoid: ["Nested modals", "Tiny tap targets"],
  };
  const [parsed] = directions(`Here is the plan:\n\`\`\`json\n${JSON.stringify([verbose])}\n\`\`\``, 1, false);
  expect(parsed.name.length).toBeLessThanOrEqual(60);
  expect(parsed.name.endsWith("…")).toBe(true);
  expect(parsed.layout).toBe(longLayout);
  expect(parsed.preserve).toBe("Product pricing; Stock badges");
  expect(parsed.avoid).toBe("Nested modals; Tiny tap targets");

  expect(directions(JSON.stringify(verbose), 1, false)).toEqual([parsed]);
  expect(directions(JSON.stringify({ designs: [verbose] }), 1, false)).toEqual([parsed]);
});

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
test.skipIf(!chrome)("MCP inspects a rendered state, checks layout, compares pages and finds component usages", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-inspect-"));
  const home = join(root, ".state");
  const cli = join(import.meta.dir, "../src/cli.ts");
  const page = "design/pages/order.tsx";
  const env = { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" };
  mkdirSync(join(root, "design/pages"), { recursive: true });
  mkdirSync(join(root, "design/components"), { recursive: true });
  writeFileSync(join(root, "design/design-system.md"), "# Market\nFast orders.");
  writeFileSync(join(root, "design/components/Buy.tsx"), "export default () => <button>Order now</button>;");
  writeFileSync(join(root, page), 'import Buy from "../components/Buy"; export default () => <main style={{ width: 650 }}><Buy /><h1>{location.hash}</h1></main>;');
  const variant = "design/prototype/variants/11111111-1111-4111-8111-111111111111";
  const entry = variant + "/sample.tsx";
  mkdirSync(join(root, variant), { recursive: true });
  writeFileSync(join(root, variant, "_variant.json"), JSON.stringify({ entry, files: {} }));
  writeFileSync(join(root, entry), 'export default () => <main>Alternate layout<button>Checkout</button></main>;');
  writeFileSync(join(root, "design/pages/issues.tsx"), 'export default () => <main>Broken<img src="/design/missing.png" /></main>;');
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env, stdout: "ignore", stderr: "pipe" });
  const client = new Client({ name: "design-test", version: "1" });
  try {
    for (let n = 0; n < 150 && !existsSync(join(home, "daemon.json")); n++) await Bun.sleep(50);
    expect(existsSync(join(home, "daemon.json"))).toBe(true);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], cwd: root, env: { CDESIGN_HOME: home }, stderr: "pipe" }));
    const inspect = async (name: string, args: object) => {
      const result = await client.callTool({ name, arguments: { width: 390, height: 700, ...args } });
      const blocks = result.content as { type: string; text?: string }[];
      expect(result.isError, blocks[0].text).not.toBe(true);
      expect(blocks[0].type).toBe("image");
      return blocks[1].text!;
    };
    const state = await inspect("inspect_frame", { page: page + "#checkout" });
    expect(state).toContain("Horizontal overflow");
    expect(state).toContain('"issue":"Horizontal overflow","file":"design/pages/order.tsx"');
    expect(state).not.toContain('"nodes"');
    expect(await inspect("inspect_frame", { page: page + "#checkout", nodes: true })).toContain('"text":"#checkout"');
    expect(await inspect("compare_frames", { pages: [page, page + "#paid"] })).toContain("#paid");
    expect(await inspect("inspect_component", { query: "Buy" })).toContain('"usedIn":["design/pages/order.tsx"]');
    expect(await inspect("preview_variant", { page: entry, nodes: true })).toContain("Alternate layout");
    // Staged variants (even outside an active generation) remain renderable via preview_variant.
    const stagedFolder = "design/prototype/variants/22222222-2222-4222-8222-222222222222";
    const stagedEntry = stagedFolder + "/staged.tsx";
    mkdirSync(join(root, stagedFolder), { recursive: true });
    writeFileSync(join(root, stagedFolder, "_variant.json"), JSON.stringify({ staged: true, owner: "paused", entry: stagedEntry, files: {} }));
    writeFileSync(join(root, stagedEntry), "export default () => <main>Staged recovery view<button>Continue</button></main>;");
    expect(await inspect("preview_variant", { page: stagedEntry, nodes: true })).toContain("Staged recovery view");
    const warnings = await inspect("validate_frame", { page: "design/pages/issues.tsx" });
    expect(warnings).toContain("Broken image");
    expect(warnings).toContain("No action above fold");
    // a page that throws shows no design, so it is an error and not a picture with a warning
    writeFileSync(join(root, "design/pages/crash.tsx"), 'setTimeout(() => { throw new Error("test failure"); }); export default () => <main>Fine at first</main>;');
    const crashed = await client.callTool({ name: "validate_frame", arguments: { page: "design/pages/crash.tsx", width: 390, height: 700 } });
    expect(crashed.isError).toBe(true);
    expect(JSON.stringify(crashed.content)).toContain("test failure");
    const context = await client.callTool({ name: "design_context", arguments: { page } });
    expect(JSON.stringify(context.content)).toContain("Fast orders");
    await client.callTool({ name: "flows", arguments: { action: "new", id: "orders", title: "Orders" } });
    await client.callTool({ name: "flows", arguments: { action: "add", id: "orders", page, title: "Order" } });
    const stacked = await client.callTool({ name: "flows", arguments: { action: "stack", id: "orders", frame: "order", page: stagedEntry, title: "Staged v2", rationale: "Cleaner flow" } });
    expect(JSON.stringify(stacked.content)).toContain("stacked");
    expect(readFlow(root, "orders").frames[0].stack?.map((s) => s.page)).toEqual([page, stagedEntry]);
    expect(visibleVariantEntry(root, stagedEntry)).toBe(true);
  } finally {
    await client.close();
    daemon.kill();
    await daemon.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);

test("multi-selection stacks each copy in place and rejects stale saves and changed sources", () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-stacks-"));
  try {
    mkdirSync(join(root, "design/pages"), { recursive: true });
    const { id } = createFlow(root, "Order");
    const frames = ["start", "finish"].map((name, i) => {
      const page = "design/pages/" + name + ".tsx";
      writeFileSync(join(root, page), "export default () => <h1>Order</h1>;");
      return { id: name, page, title: name, x: 500 * i, y: 0, w: 390, h: 844 };
    });
    updateFlow(root, id, { frames });
    const sources = frames.map(frame => ({ ...frame, page: frame.page + "#open" }));
    const generate = (owner: string) => {
      const { added, inputs } = createReviewVariants(root, frames, sources, ["Improved"], owner);
      for (const entry of added) writeFileSync(join(root, entry.page.split("#")[0]), "export default () => <h1>Updated</h1>;");
      return { owner, recipe: { flowId: id, source: sources[0], duplicates: sources, inputs, intent: null },
        deck: { ...added[0], stack: added.map(({ page, title }) => ({ page, title })) } };
    };
    const first = generate("first");
    publishTakes(root, first);
    const saved = readFlow(root, id).frames;
    expect(takesPublished(saved, first)).toBe(true);
    expect(saved).toHaveLength(2);
    for (const [i, frame] of saved.entries()) {
      expect(frame).toMatchObject(frames[i]);
      expect(frame.stack?.map(item => item.page)).toEqual([sources[i].page, first.deck.stack[i].page]);
      expect(visibleVariantEntry(root, first.deck.stack[i].page.split("#")[0])).toBe(true);
    }
    expect(() => updateFlow(root, id, { frames, placementVersion: placementVersion(frames) })).toThrow("flow changed");
    const stale = generate("second");
    writeFileSync(join(root, frames[0].page), "export default () => <h1>Concurrent edit</h1>;");
    expect(() => publishTakes(root, stale)).toThrow("source frame changed");
    expect(readFlow(root, id).frames).toEqual(saved);
    for (const entry of stale.deck.stack) {
      expect(existsSync(join(root, entry.page.split("#")[0]))).toBe(true);
      expect(visibleVariantEntry(root, entry.page.split("#")[0])).toBe(false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("review capture tailwind scan ignores unrelated staged variants", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-tw-capture-"));
  try {
    mkdirSync(join(root, "design/pages"), { recursive: true });
    writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: true }));
    const page = "design/pages/home.tsx";
    writeFileSync(join(root, page), 'export default function Home() { return <main className="p-4">Home</main>; }');
    const v1 = "design/prototype/variants/11111111-1111-4111-8111-111111111111/design/pages/home.tsx";
    const v2 = "design/prototype/variants/22222222-2222-4222-8222-222222222222/design/pages/home.tsx";
    mkdirSync(join(root, "design/prototype/variants/11111111-1111-4111-8111-111111111111/design/pages"), { recursive: true });
    mkdirSync(join(root, "design/prototype/variants/22222222-2222-4222-8222-222222222222/design/pages"), { recursive: true });
    writeFileSync(join(root, v1), 'export default function Home() { return <main className="p-8 bg-emerald-500">V1</main>; }');
    writeFileSync(join(root, v2), 'export default function Home() { return <main className="p-2 bg-rose-500">V2</main>; }');
    // Real ordinary takes always carry metadata; a folder without it is treated as a private preview copy in creation.
    for (const v of [v1, v2]) writeFileSync(join(root, v.split("/").slice(0, 4).join("/"), "_variant.json"),
      JSON.stringify({ entry: v, source: page, direction: "Take", files: {}, staged: true, owner: "ordinary-owner" }));

    const orig = beginReviewCapture(root);
    try {
      await buildReact(root, page, undefined, orig.capture.readBundleInput);
      expect(orig.capture.inputs.has(page)).toBe(true);
      expect(orig.capture.inputs.has(v1)).toBe(false);
      expect(orig.capture.inputs.has(v2)).toBe(false);
    } finally { orig.close(); }

    // Editing v1 must not invalidate original's captured inputs.
    writeFileSync(join(root, v1), 'export default function Home() { return <main className="p-10 bg-amber-500">V1 edited</main>; }');
    for (const [file, version] of orig.capture.inputs) {
      expect(inputVersion(root, file)).toBe(version);
    }

    // Capturing v1 includes v1's Tailwind classes and tracks v1, but ignores sibling v2.
    const capV1 = beginReviewCapture(root, v1, "design/prototype/variants/11111111-1111-4111-8111-111111111111/");
    try {
      const bundle = await buildReact(root, v1, undefined, capV1.capture.readBundleInput);
      const cssAsset = [...bundle.assets.entries()].find(([k]) => k.endsWith("tailwind.css"))?.[1];
      const css = await cssAsset!.text();
      expect(css).toContain("bg-amber-500");
      expect(css).not.toContain("bg-rose-500");
      expect(capV1.capture.inputs.has(v1)).toBe(true);
      expect(capV1.capture.inputs.has(v2)).toBe(false);
    } finally { capV1.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("staged generation follow-up (continue) guides the agent, preserves takes on read-only questions, and auto-publishes edited staged copies", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-continue-"));
  const prompts: string[] = [];
  let editOnNextTurn = false;
  let stagedEntry = "";
  const mockId = "mock-recovery";
  const mockProvider: Provider = {
    id: mockId,
    label: "Mock",
    perTurn: true,
    discover: async () => ({ id: mockId, label: "Mock", state: "ready", message: "ok" }),
    capabilities: async () => ({ source: "fallback", note: "", models: [], efforts: [], defaultLabel: "Default" }),
    start: async (opts) => {
      const session: ProviderSession = {
        sessionId: "sess-1",
        send: async (text) => {
          prompts.push(text);
          opts.onEvent({ type: "turn.started", turnId: "t-" + prompts.length });
          if (editOnNextTurn) {
            writeFileSync(join(root, stagedEntry), "export default () => <main><h1>Vendas Improved</h1></main>;");
          }
          opts.onEvent({ type: "item.completed", item: { id: "m-" + prompts.length, kind: "message", text: "Done." } });
          opts.onEvent({ type: "turn.completed", status: "completed" });
        },
        respond: () => true,
        interrupt: async () => {},
        close: () => {},
        terminate: async () => {},
      };
      return session;
    },
  };
  PROVIDERS[mockId] = mockProvider;
  try {
    mkdirSync(join(root, "design/pages"), { recursive: true });
    const page = "design/pages/vendas.tsx";
    writeFileSync(join(root, page), "export default () => <main><h1>Vendas</h1></main>;");
    const { id: flowId } = createFlow(root, "Vendas");
    const source = { id: "vendas", title: "Vendas", page, x: 0, y: 0, w: 1280, h: 900 };
    updateFlow(root, flowId, { frames: [source] });

    const owner = "owner-recover";
    const { added, inputs } = createReviewVariants(root, [source], [source], ["Improved"], owner);
    stagedEntry = added[0].page;
    const takes = {
      owner,
      recipe: { flowId, source, duplicates: [source], inputs, intent: "Cards become filter" },
      deck: { ...added[0], originalPage: page, stack: [{ page: stagedEntry, title: "Vendas · Cards filter" }] },
    };
    expect(takesStillStaged(root, takes)).toBe(true);
    expect(hasStagedEdits(root, takes)).toBe(false);
    expect(stagedVariantEntry(root, stagedEntry)).toBe(true);

    // Seed an interrupted generation conversation (like the real transcript before the user typed "continue").
    saveConversation(root, {
      id: "conv1",
      title: "Duplicate and improve Vendas",
      scope: "flow:" + flowId,
      provider: mockId,
      fullAccess: true,
      model: null,
      effort: null,
      last: "interrupted",
      sessionId: "sess-1",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: "idle",
      turnId: null,
      items: [
        { id: "u1", kind: "user", text: "Duplicate and improve Vendas (improve)" },
        { id: "n1", kind: "notice", text: `Generation interrupted. Staged files kept for recovery:\n${stagedEntry}`, status: "interrupted" },
      ],
      approvals: [],
      error: null,
      takes,
    });

    const chat = new ProjectChat(root);
    try {
      expect(chat.isStagedEntry(stagedEntry)).toBe(true);

      // 1. Read-only question must NOT publish unchanged staged files and must keep takes recoverable.
      await chat.send({ conversationId: "conv1", text: "Where is the staged copy?" });
      await Bun.sleep(50);
      expect(readFlow(root, flowId).frames[0].stack).toBeUndefined();
      expect(prompts[0]).toContain("Previous generation outcome");
      expect(prompts[0]).toContain("NOT the real application");
      expect(prompts[0]).toContain("Do NOT run app tests");
      expect(prompts[0]).toContain(stagedEntry);
      expect(prompts[0]).not.toContain("Always make changes in the shared component itself");

      // 2. "continue" that edits the staged copy MUST auto-publish it into the frame's stack.
      const beforeFp = stagedFingerprint(root, takes);
      editOnNextTurn = true;
      await chat.send({ conversationId: "conv1", text: "continue" });
      await Bun.sleep(50);
      expect(stagedFingerprint(root, takes)).not.toBe(beforeFp);
      const publishedFlow = readFlow(root, flowId);
      expect(publishedFlow.frames[0].originalPage).toBe(page);
      expect(publishedFlow.frames[0].stack?.map((s) => s.page)).toEqual([page, stagedEntry]);
      expect(visibleVariantEntry(root, stagedEntry)).toBe(true);
      expect(stagedVariantEntry(root, stagedEntry)).toBe(false);
      const snap = chat.snapshot("conv1").conversation!;
      expect(snap.items.some((it) => it.kind === "notice" && it.text?.includes(`Added designs to the stack on ${flowId}`))).toBe(true);

      // 3. Subsequent normal board chat receives board ID, frame list, flows add/stack commands, and prototype-only rule.
      editOnNextTurn = false;
      await chat.send({ conversationId: "conv1", text: "Create a new details page" });
      await Bun.sleep(50);
      expect(prompts[2]).toContain(`Active board (flow): "${flowId}"`);
      expect(prompts[2]).toContain(`cdesign flows add ${flowId}`);
      expect(prompts[2]).toContain(`cdesign flows stack ${flowId}`);
      expect(prompts[2]).toContain("Do NOT run app tests");
    } finally {
      await chat.close();
    }
  } finally {
    delete PROVIDERS[mockId];
    rmSync(root, { recursive: true, force: true });
  }
});

test("replace original promotes modified/new files (including iterated variants), collapses stack, and preserves board copies", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-replace-"));
  try {
    mkdirSync(join(root, "design/pages"), { recursive: true });
    mkdirSync(join(root, "design/components"), { recursive: true });
    writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));
    const page = "design/pages/vendas.tsx";
    const card = "design/components/Card.tsx";
    const untouched = "design/components/Badge.tsx";
    writeFileSync(join(root, card), `export function Card() { return <div>Card v0</div>; }\n`);
    writeFileSync(join(root, untouched), `export function Badge() { return <span>Badge v0</span>; }\n`);
    writeFileSync(join(root, page), `import { Card } from "../components/Card";\nimport { Badge } from "../components/Badge";\nexport default function Vendas() { return <main><Card /><Badge /></main>; }\n`);

    const { id: flowId } = createFlow(root, "Vendas");
    const source = { id: "vendas", title: "Vendas", page, x: 0, y: 0, w: 1280, h: 900 };
    updateFlow(root, flowId, { frames: [source] });

    // Create two initial variants: v1 (to iterate on) and v2 (to add to board and keep).
    const firstBatch = createReviewVariants(root, [source], [source], ["Take 1", "Take 2"]);
    const v1Page = firstBatch.added[0].page;
    const v2Page = firstBatch.added[1].page;
    const v1Folder = variantDir(v1Page)!;
    const v2Folder = variantDir(v2Page)!;
    writeFileSync(join(root, v1Page), `import { Card } from "../components/Card";\nimport { Badge } from "../components/Badge";\nexport default function Vendas() { return <main><h1>Take 1</h1><Card /><Badge /></main>; }\n`);
    writeFileSync(join(root, v2Page), `import { Card } from "../components/Card";\nimport { Badge } from "../components/Badge";\nexport default function Vendas() { return <main><h1>Take 2</h1><Card /><Badge /></main>; }\n`);

    // Iterate on v1 -> v1Iter, editing Card.tsx and adding a new helper file (leaving vendas.tsx from v1 as-is).
    const iterBatch = createReviewVariants(root, [source], [{ ...source, page: v1Page }], ["Iterated"]);
    const iterPage = iterBatch.added[0].page;
    const iterFolder = variantDir(iterPage)!;
    const iterCard = iterFolder + v1Folder + card;
    const iterHelper = iterFolder + "design/components/Helper.tsx";
    writeFileSync(join(root, iterCard), `export function Card() { return <div>Card v2 iterated</div>; }\n`);
    mkdirSync(join(root, iterFolder, "design/components"), { recursive: true });
    writeFileSync(join(root, iterHelper), `export function Helper() { return <p>New helper</p>; }\n`);

    // Edit the untouched canonical Badge.tsx to ensure promoteVariant does not clobber untouched files.
    writeFileSync(join(root, untouched), `export function Badge() { return <span>Badge canonical updated</span>; }\n`);

    // Put v1, v2, and iterPage in the stack, AND also add v2 to the board as its own standalone frame.
    stackFrame(root, flowId, "vendas", v1Page, "Take 1");
    stackFrame(root, flowId, "vendas", v2Page, "Take 2");
    stackFrame(root, flowId, "vendas", iterPage, "Iterated");
    const standalone = addFrame(root, flowId, v2Page, "Take 2 on board");

    const chat = new ProjectChat(root);
    const review = new DesignReview(root, chat);
    try {
      const result = review.replace(flowId, { frameId: "vendas", page: iterPage });
      expect(result.updatedFiles.sort()).toEqual([card, "design/components/Helper.tsx", page]);
      expect(readFileSync(join(root, page), "utf8")).toContain("<h1>Take 1</h1>");
      expect(readFileSync(join(root, card), "utf8")).toContain("Card v2 iterated");
      expect(readFileSync(join(root, "design/components/Helper.tsx"), "utf8")).toContain("New helper");
      expect(readFileSync(join(root, untouched), "utf8")).toContain("Badge canonical updated");

      // Stack collapsed back to original; v1 and iter folders deleted; v2 kept because it is on the board.
      const updated = readFlow(root, flowId);
      const origFrame = updated.frames.find((f) => f.id === "vendas")!;
      expect(origFrame.page).toBe(page);
      expect(origFrame.originalPage).toBeUndefined();
      expect(origFrame.stack).toBeUndefined();
      expect(existsSync(join(root, v1Folder))).toBe(false);
      expect(existsSync(join(root, iterFolder))).toBe(false);
      expect(existsSync(join(root, v2Folder))).toBe(true);

      // Removing the standalone v2 frame from the board automatically deletes v2's folder too.
      expect(removeFrame(root, flowId, standalone.id)).toBe(true);
      expect(existsSync(join(root, v2Folder))).toBe(false);
    } finally {
      await chat.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("deleteFlow and ProjectChat.remove automatically clean up unreferenced variant folders", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-cleanup-"));
  try {
    mkdirSync(join(root, "design/pages"), { recursive: true });
    writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));
    const page = "design/pages/home.tsx";
    writeFileSync(join(root, page), `export default function Home() { return <main>Home</main>; }\n`);

    const flowA = createFlow(root, "Flow A");
    const flowB = createFlow(root, "Flow B");
    const source = { id: "home", title: "Home", page, x: 0, y: 0, w: 1280, h: 900 };
    updateFlow(root, flowA.id, { frames: [source] });
    updateFlow(root, flowB.id, { frames: [source] });

    const { added } = createReviewVariants(root, [source], [source], ["Only A", "Shared AB"]);
    const onlyAFolder = variantDir(added[0].page)!;
    const sharedFolder = variantDir(added[1].page)!;
    addFrame(root, flowA.id, added[0].page, "Only A");
    addFrame(root, flowA.id, added[1].page, "Shared AB");
    addFrame(root, flowB.id, added[1].page, "Shared AB");

    // Deleting Flow A deletes Only A's variant folder, keeps Shared AB's folder until Flow B is deleted.
    deleteFlow(root, flowA.id);
    expect(existsSync(join(root, onlyAFolder))).toBe(false);
    expect(existsSync(join(root, sharedFolder))).toBe(true);

    deleteFlow(root, flowB.id);
    expect(existsSync(join(root, sharedFolder))).toBe(false);

    // Deleting a conversation with unpublished staged takes deletes those staged variant folders.
    const owner = "owner-del";
    const staged = createReviewVariants(root, [source], [source], ["Staged"], owner);
    const stagedFolder = variantDir(staged.added[0].page)!;
    expect(existsSync(join(root, stagedFolder))).toBe(true);
    saveConversation(root, {
      id: "convdel",
      title: "Staged run",
      scope: "global",
      provider: "codex",
      fullAccess: true,
      model: null,
      effort: null,
      last: "interrupted",
      sessionId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: "idle",
      turnId: null,
      items: [],
      approvals: [],
      error: null,
      takes: {
        owner,
        recipe: { flowId: flowA.id, source, duplicates: [source], inputs: staged.inputs, intent: "test" },
        deck: { ...staged.added[0], originalPage: page, stack: [{ page: staged.added[0].page, title: "Staged" }] },
      },
    });
    const chat = new ProjectChat(root);
    try {
      chat.remove({ conversationId: "convdel" });
      expect(existsSync(join(root, stagedFolder))).toBe(false);
    } finally {
      await chat.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
