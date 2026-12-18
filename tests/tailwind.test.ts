import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configure } from "../src/project";
import { tailwindCss } from "../src/react";
import * as tokens from "../src/tokens";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cdesign-tailwind-"));
  roots.push(root);
  mkdirSync(join(root, "design"), {recursive: true});
  configure(root, {mode: "react", tailwind: true});
  return root;
}
afterEach(() => roots.splice(0).forEach(root => rmSync(root, {recursive: true, force: true})));

test("init creates an editable root stylesheet without parallel token files", () => {
  const root = fixture();
  tokens.initTailwind(root);
  expect(existsSync(tokens.tokensPath(root))).toBe(false);
  expect(readFileSync(tokens.tailwindPath(root), "utf8")).toContain('@import "tailwindcss"');
  writeFileSync(tokens.tailwindPath(root), '@import "tailwindcss";\n@theme { --color-brand: #123456; }');
  tokens.initTailwind(root);
  expect(tokens.search(root, ["brand"], 25)).toContain("#123456");
  expect(tokens.show(root, "color")).toContain("brand");
  expect(tokens.set(root, "color/brand", {value: "red"})).toContain("Edit design/tailwind.css");
  expect(tokens.exportTokens(root, "tailwind")).toContain("#123456");
});

test("compiler uses editable theme, relative CSS imports, utilities and dark overrides", async () => {
  const root = fixture();
  writeFileSync(join(root, "design/palette.css"), '@theme { --color-brand: #123456; --radius-pill: 999px; }');
  writeFileSync(tokens.tailwindPath(root), '@import "tailwindcss";\n@import "./palette.css";\n[data-theme="dark"] { --color-brand: #abcdef; }');
  const css = await tailwindCss(root, ['bg-brand rounded-pill hover:bg-brand']);
  expect(css).toContain(".bg-brand");
  expect(css).toContain(".rounded-pill");
  expect(css).toContain("#abcdef");
  expect(css).toContain("#123456");
});

test("migration preserves legacy variables and CSS becomes authoritative", async () => {
  const root = fixture();
  tokens.init(root);
  tokens.set(root, "color/brand", {value: "#123456", usage: "Brand"});
  tokens.set(root, "size/md", {value: "40px", usage: "Button height"});
  tokens.initTailwind(root);
  const css = await tailwindCss(root, ["bg-brand h-md"]);
  expect(css).toContain("--size-md: 40px");
  expect(css).toContain(".bg-brand");
  writeFileSync(tokens.tailwindPath(root), '@import "tailwindcss";\n@theme { --color-brand: red; }');
  expect(tokens.search(root, ["brand"], 25)).toContain("red");
  expect(tokens.search(root, ["brand"], 25)).not.toContain("#123456");
});

test("migration preserves searchable usage for colors, scales and typography", async () => {
  const root = fixture();
  tokens.init(root);
  tokens.set(root, "color/surface", {light: "#ffffff", dark: "#161618", usage: "Raised surfaces for sidebar and inputs."});
  tokens.set(root, "spacing/12", {value: "12px", usage: "Compact control padding."});
  tokens.set(root, "type/body", {size: "14px", line: "20px", weight: "400", usage: "Body copy for product descriptions."});
  tokens.initTailwind(root);
  expect(tokens.search(root, ["sidebar"], 25)).toContain("Raised surfaces for sidebar");
  expect(tokens.search(root, ["sidebar"], 25)).toContain("#161618");
  expect(tokens.search(root, ["padding"], 25)).toContain("space-12");
  expect(tokens.show(root, "type")).toContain("Body copy for product descriptions");
  expect(tokens.tokenWarnings(root)).toEqual([]);
  expect(await tailwindCss(root, ["bg-surface type-body"])).toContain(".bg-surface");
});

test("usage comments support multiline notes and warn once per undocumented semantic token", () => {
  const root = fixture();
  writeFileSync(tokens.tailwindPath(root), `@import "tailwindcss";
@theme {
  /*
   * Raised surface.
   * Pair with foreground-primary.
   */
  --color-surface: white;
  --color-missing: red;
}
[data-theme="dark"] { --color-surface: black; --color-missing: pink; }
`);
  expect(tokens.search(root, ["pair"], 25)).toContain("foreground-primary");
  expect(tokens.tokenWarnings(root)).toHaveLength(1);
  expect(tokens.tokenWarnings(root)[0]).toContain("color/missing");
  const original = readFileSync(tokens.tailwindPath(root), "utf8");
  tokens.initTailwind(root);
  expect(readFileSync(tokens.tailwindPath(root), "utf8")).toBe(original);
});

test("queryTokens paginates large projects, detects usages/dynamic matches, previews and safely edits (#47)", () => {
  // 1) Tailwind CSS project with light/dark overrides, undocumented token, static + dynamic usages
  const twRoot = fixture();
  const many = Array.from({ length: 65 }, (_, i) => `  /* Swatch ${i} */\n  --color-swatch-${i}: #${String(100000 + i)};`).join("\n");
  writeFileSync(tokens.tailwindPath(twRoot), `@import "tailwindcss";
@theme {
  /* Primary brand accent */
  --color-brand: #2563eb;
  --color-undoc: #ef4444;
${many}
}
[data-theme="dark"] {
  --color-brand: #60a5fa;
}
`);
  mkdirSync(join(twRoot, "design/pages"), { recursive: true });
  writeFileSync(join(twRoot, "design/pages/Home.tsx"), 'export default () => <div className="bg-brand text-brand">{`bg-${"brand"}`}</div>;\n');

  const page1 = tokens.queryTokens(twRoot, { limit: 20, offset: 0 });
  expect(page1.source).toBe("tailwind");
  expect(page1.items).toHaveLength(20);
  expect(page1.total).toBe(67);
  expect(page1.hasMore).toBe(true);
  expect(page1.warnings.some((w) => w.includes("color/undoc"))).toBe(true);

  const brandQ = tokens.queryTokens(twRoot, { q: "brand" });
  expect(brandQ.items).toHaveLength(1);
  expect(brandQ.items[0]).toMatchObject({ name: "brand", light: "#2563eb", dark: "#60a5fa", hasDarkOverride: true, usage: "Primary brand accent", undocumented: false });
  expect(tokens.search(twRoot, ["brand"], 10)).toContain("#2563eb");

  const usages = tokens.tokenUsages(twRoot, "color", "brand");
  expect(usages.total).toBe(1);
  expect(usages.matches[0].file).toBe("design/pages/Home.tsx");
  expect(usages.incomplete).toBe(true);
  expect(usages.note).toContain("dynamically");

  // Preview leaves file byte-identical
  const twBefore = readFileSync(tokens.tailwindPath(twRoot), "utf8");
  const preTw = tokens.previewTokenEdit(twRoot, { section: "color", name: "brand", light: "#1d4ed8", dark: "#93c5fd", usage: "Updated brand accent", baseHash: brandQ.hash! });
  expect(preTw.ok).toBe(true);
  if (preTw.ok) expect(preTw.affectedFiles).toEqual(["design/tailwind.css"]);
  expect(readFileSync(tokens.tailwindPath(twRoot), "utf8")).toBe(twBefore);

  // Confirm updates tailwind.css and preserves description; stale hash detects conflict
  const appliedTw = tokens.applyTokenEdit(twRoot, { section: "color", name: "brand", light: "#1d4ed8", dark: "#93c5fd", usage: "Updated brand accent", baseHash: brandQ.hash! });
  expect(appliedTw.ok).toBe(true);
  const twAfter = readFileSync(tokens.tailwindPath(twRoot), "utf8");
  expect(twAfter).toContain("--color-brand: #1d4ed8");
  expect(twAfter).toContain("--color-brand: #93c5fd");
  expect(twAfter).toContain("Updated brand accent");
  expect(tokens.applyTokenEdit(twRoot, { section: "color", name: "brand", light: "#000000", dark: "#ffffff", baseHash: brandQ.hash! })).toMatchObject({ ok: false, code: "conflict" });

  // 2) Legacy JSON project: preview leaves byte-identical, confirm delegates to tokens.set() and rebuilds tokens.css
  const jsonRoot = mkdtempSync(join(tmpdir(), "cdesign-tok-json-"));
  roots.push(jsonRoot);
  mkdirSync(join(jsonRoot, "design"), { recursive: true });
  configure(jsonRoot, { mode: "html", tailwind: false });
  tokens.init(jsonRoot);
  tokens.set(jsonRoot, "color/ink", { light: "#111111", dark: "#fafafa", usage: "Main body copy" });

  const jQ = tokens.queryTokens(jsonRoot, { q: "ink" });
  expect(jQ.source).toBe("json");
  expect(jQ.generatedFile).toBe("design/tokens.css");
  expect(jQ.items[0]).toMatchObject({ name: "ink", light: "#111111", dark: "#fafafa", hasDarkOverride: true, usage: "Main body copy" });

  const jsonBefore = readFileSync(tokens.tokensPath(jsonRoot), "utf8");
  const cssBefore = readFileSync(tokens.cssPath(jsonRoot), "utf8");
  const preJson = tokens.previewTokenEdit(jsonRoot, { section: "color", name: "ink", light: "#222222", dark: "#f5f5f5", usage: "Main body copy", baseHash: jQ.hash! });
  expect(preJson.ok).toBe(true);
  if (preJson.ok) expect(preJson.affectedFiles).toEqual(["design/tokens.json", "design/tokens.css"]);
  expect(readFileSync(tokens.tokensPath(jsonRoot), "utf8")).toBe(jsonBefore);
  expect(readFileSync(tokens.cssPath(jsonRoot), "utf8")).toBe(cssBefore);

  const appliedJson = tokens.applyTokenEdit(jsonRoot, { section: "color", name: "ink", light: "#222222", dark: "#f5f5f5", usage: "Main body copy", baseHash: jQ.hash! });
  expect(appliedJson.ok).toBe(true);
  expect(readFileSync(tokens.tokensPath(jsonRoot), "utf8")).toContain("#222222");
  expect(readFileSync(tokens.tokensPath(jsonRoot), "utf8")).toContain("Main body copy");
  expect(readFileSync(tokens.cssPath(jsonRoot), "utf8")).toContain("--color-ink: #222222");
  expect(readFileSync(tokens.cssPath(jsonRoot), "utf8")).toContain("--color-ink: #f5f5f5");
});
