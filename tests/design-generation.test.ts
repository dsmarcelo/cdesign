import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { placementVersion } from "../src/board-layout";
import { createFlow, readFlow, updateFlow } from "../src/flows";
import { createReviewVariants, publishTakes, takesPublished, visibleVariantEntry } from "../src/review-variants";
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
  const page = "design/pages/order.html";
  const env = { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" };
  mkdirSync(join(root, "design/pages"), { recursive: true });
  mkdirSync(join(root, "design/components"), { recursive: true });
  writeFileSync(join(root, "design/design-system.md"), "# Market\nFast orders.");
  writeFileSync(join(root, "design/components/buy.html"), "<button>Order now</button>");
  writeFileSync(join(root, page), '<main style="width:650px"><c-buy/><h1></h1></main><script>document.querySelector("h1").textContent=location.hash</script>');
  const variant = "design/prototype/variants/11111111-1111-4111-8111-111111111111";
  const entry = variant + "/sample.html";
  mkdirSync(join(root, variant), { recursive: true });
  writeFileSync(join(root, variant, "_variant.json"), JSON.stringify({ entry, files: {} }));
  writeFileSync(join(root, entry), '<main>Alternate layout<button>Checkout</button></main>');
  writeFileSync(join(root, "design/pages/issues.html"), '<main>Broken<img src="/design/missing.png"></main><script>throw new Error("test failure")</script>');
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
    expect(state).toContain('"text":"#checkout"');
    expect(await inspect("compare_frames", { pages: [page, page + "#paid"] })).toContain("#paid");
    expect(await inspect("inspect_component", { query: "buy" })).toContain('"usedIn":["design/pages/order.html"]');
    expect(await inspect("preview_variant", { page: entry })).toContain("Alternate layout");
    const warnings = await inspect("validate_frame", { page: "design/pages/issues.html" });
    expect(warnings).toContain("Runtime error");
    expect(warnings).toContain("Broken image");
    expect(warnings).toContain("No action above fold");
    const context = await client.callTool({ name: "design_context", arguments: { page } });
    expect(JSON.stringify(context.content)).toContain("Fast orders");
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
      const page = "design/pages/" + name + ".html";
      writeFileSync(join(root, page), "<h1>Order</h1>");
      return { id: name, page, title: name, x: 500 * i, y: 0, w: 390, h: 844 };
    });
    updateFlow(root, id, { frames });
    const sources = frames.map(frame => ({ ...frame, page: frame.page + "#open" }));
    const generate = (owner: string) => {
      const { added, inputs } = createReviewVariants(root, frames, sources, ["Improved"], owner);
      for (const entry of added) writeFileSync(join(root, entry.page.split("#")[0]), "<h1>Updated</h1>");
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
    writeFileSync(join(root, frames[0].page), "<h1>Concurrent edit</h1>");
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
