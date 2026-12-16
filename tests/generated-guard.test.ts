import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertGeneratedCss, assertGeneratedScript, GENERATED_BLOCKED } from "../src/generated-guard";
import { beginReviewCapture } from "../src/review-capture";
import { buildReact } from "../src/react";
import { screenshot } from "../src/shot";

/** Generated review previews: compilers never load model-selected modules, inputs stay inside the reviewed design, captures stop on time. Benign fixtures only. */

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const modules = resolve(import.meta.dir, "../node_modules");

test("generated stylesheets may only use at-rules that cannot select files or modules", () => {
  assertGeneratedCss(`@media (min-width: 40rem) { .a { color: red } } @supports (display: grid) { .b { display: grid } }
    @layer components { .c { @apply px-2; } } @keyframes spin { to { rotate: 1turn } } .d::after { content: "a, b" }`);
  for (const css of [`@plugin "./p.js";`, `@config "./tailwind.config.js";`, `@import "./other.css";`, `@reference "./x.css";`,
    `@source "../**/*";`, `@tailwind utilities;`, `@pl\\75gin "./p.js";`, `.a { color: red`])
    expect(() => assertGeneratedCss(css), css).toThrow(GENERATED_BLOCKED);
});

test("generated scripts may not use import attributes, which select bundler macros", () => {
  assertGeneratedScript("a.tsx", `import React from "react";\nexport default function A() { return <main className="p-2">Hi</main>; }`);
  for (const source of [`import { m } from "./m.ts" with { type: "macro" };`, `import { m } from "./m.ts" assert { type: "macro" };`,
    `export { m } from "./m.ts" with { type: "json" };`, `const m = import("./m.ts", { with: { type: "json" } });`])
    expect(() => assertGeneratedScript("a.tsx", source), source).toThrow(GENERATED_BLOCKED);
});

test("a generated capture reads only allowed design files and the React and Tailwind runtime; ordinary captures are unchanged", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-guard-"));
  roots.push(root);
  fs.mkdirSync(join(root, "design/pages"), { recursive: true });
  fs.writeFileSync(join(root, "design/pages/A.html"), "<main>A</main>");
  fs.writeFileSync(join(root, "design/notes.txt"), "not a dependency");
  const generated = beginReviewCapture(root, undefined, undefined, (file) => file === "design/pages/A.html");
  try {
    expect(generated.capture.read("design/pages/A.html")!.toString()).toBe("<main>A</main>");
    expect(() => generated.capture.read("design/notes.txt")).toThrow(GENERATED_BLOCKED);
    expect(generated.capture.readBundleInput(join(modules, "react/index.js"))).toBeUndefined();
    expect(() => generated.capture.readBundleInput(join(modules, "typescript/package.json"))).toThrow(GENERATED_BLOCKED);
    expect(() => generated.capture.readBundleInput(join(root, "../elsewhere.txt"))).toThrow(GENERATED_BLOCKED);
  } finally { generated.close(); }
  const ordinary = beginReviewCapture(root);
  try {
    expect(ordinary.capture.read("design/notes.txt")!.toString()).toBe("not a dependency");
    expect(ordinary.capture.readBundleInput(join(modules, "typescript/package.json"))).toBeUndefined();
  } finally { ordinary.close(); }
});

test("generated React builds refuse stylesheet modules, macros and undeclared files before anything loads", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-guard-react-"));
  roots.push(root);
  const copy = "design/prototype/variants/00000000-0000-4000-8000-000000000001/";
  fs.mkdirSync(join(root, copy), { recursive: true });
  fs.mkdirSync(join(root, "design/pages"), { recursive: true });
  fs.writeFileSync(join(root, copy, "_variant.json"), JSON.stringify({ entry: copy + "Safe.tsx", files: {}, staged: true, owner: "review-preview:test" }));
  fs.writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: true }));
  const put = (file: string, text: string) => fs.writeFileSync(join(root, copy, file), text);
  // Benign marker modules: they only set a flag if something loads them.
  put("plugin.ts", "(globalThis as any).__cdGuardPlugin = true; export default {};");
  put("m.ts", "(globalThis as any).__cdGuardMacro = true; export const m = () => 1;");
  put("plugin.css", `@plugin "./plugin.ts";\n.x { color: red }`);
  put("safe.css", "@media (min-width: 40rem) { .safe { color: rgb(1, 2, 3) } }");
  fs.writeFileSync(join(root, "outside.ts"), "export const o = 1;");
  const page = (body: string) => `import React from "react";\n${body}\nexport default function Page() { return <main className="p-4 safe">Preview</main>; }`;
  const build = (entry: string, text: string, generated = true) => {
    put(entry, text);
    const allow = (file: string) => file.startsWith(copy);
    const session = beginReviewCapture(root, copy + entry, copy, generated ? allow : undefined);
    return buildReact(root, copy + entry, undefined, session.capture.readBundleInput, generated).finally(session.close);
  };

  await expect(build("Plugin.tsx", page(`import "./plugin.css";`))).rejects.toThrow(GENERATED_BLOCKED);
  await expect(build("Macro.tsx", page(`import { m } from "./m.ts" with { type: "macro" };\nm();`))).rejects.toThrow(GENERATED_BLOCKED);
  // Raw generated CSS is checked before Bun resolves its directives: even an @import of an allowed copy file is refused.
  fs.writeFileSync(join(root, "secret.css"), ".secret { color: blue }");
  put("imports.css", `@import "../../../../secret.css";`);
  await expect(build("Imports.tsx", page(`import "./imports.css";`))).rejects.toThrow("the stylesheet rule @import.");
  put("local.css", `@import "./safe.css";`);
  await expect(build("Local.tsx", page(`import "./local.css";`))).rejects.toThrow("the stylesheet rule @import.");
  await expect(build("Outside.tsx", page(`import { o } from "../../../../outside";\nconsole.log(o);`))).rejects.toThrow(GENERATED_BLOCKED);
  expect((globalThis as any).__cdGuardPlugin).toBeUndefined();
  expect((globalThis as any).__cdGuardMacro).toBeUndefined();

  // A safe copy builds with the runtime allowlist, and the ordinary path is unchanged.
  const safe = await build("Safe.tsx", page(`import "./safe.css";`));
  const css = await safe.assets.get([...safe.assets.keys()].find((k) => k.endsWith("tailwind.css"))!)!.text();
  expect(css).toContain(".safe");
  expect(css).toContain(".p-4");
  const ordinary = (entry: string, text: string, folder?: string, allow?: (file: string) => boolean) => {
    fs.writeFileSync(join(root, entry), text);
    const session = beginReviewCapture(root, entry, folder, allow);
    return buildReact(root, entry, undefined, session.capture.readBundleInput, !!allow).finally(session.close);
  };
  expect((await ordinary("design/pages/Ordinary.tsx", page(`import { o } from "../../outside";\nconsole.log(o);`))).html).toContain("page.js");
  expect((await buildReact(root, "design/pages/Ordinary.tsx")).html).toContain("page.js");
  // Ordinary builds check every project file for private copies and still bundle media imports.
  fs.copyFileSync(join(import.meta.dir, "../ui/icon-192.png"), join(root, "design/pages/icon.png"));
  fs.writeFileSync(join(root, "design/pages/Media.tsx"), page(`import icon from "./icon.png";\nconsole.log(icon);`));
  expect([...(await buildReact(root, "design/pages/Media.tsx")).assets.keys()].some((k) => k.endsWith(".png"))).toBe(true);

  // Only the matching generated capture may bundle a private preview copy's files. Ordinary previews, review
  // captures and generated captures of another copy refuse them, in plain and normalized spellings.
  const id = copy.split("/")[3];
  for (const path of [`../prototype/variants/${id}/m.ts`, `../prototype/variants/${id}/../${id}/m.ts`, `../prototype/variants/${id.toUpperCase()}/m.ts`]) {
    const leak = page(`import { m } from "${path}";\nconsole.log(m);`);
    fs.writeFileSync(join(root, "design/pages/Leak.tsx"), leak);
    await expect(buildReact(root, "design/pages/Leak.tsx")).rejects.toThrow("a private review preview copy.");
    await expect(ordinary("design/pages/Leak.tsx", leak)).rejects.toThrow("a private review preview copy.");
  }
  const other = "design/prototype/variants/00000000-0000-4000-8000-000000000002/";
  fs.mkdirSync(join(root, other), { recursive: true });
  fs.writeFileSync(join(root, other, "_variant.json"), JSON.stringify({ entry: other + "Other.tsx", files: {}, staged: true, owner: "review-preview:other" }));
  await expect(ordinary(other + "Other.tsx", page(`import { m } from "../${id}/m.ts";\nconsole.log(m);`), other, () => true)).rejects.toThrow("a private review preview copy.");
  expect((globalThis as any).__cdGuardMacro).toBeUndefined();
}, 30_000);

test.skipIf(!chrome)("Chromium captures stop at their deadline or on abort, and remove Chrome and its profile", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<main>never ready</main><script>window.__cdReady = false</script>", { headers: { "content-type": "text/html" } }) });
  const profiles = () => fs.readdirSync(tmpdir()).filter((f) => f.startsWith("cdesign-chrome-"));
  const before = new Set(profiles());
  // Every Chrome profile these captures create, seen while they run.
  const seen = new Set<string>();
  const watch = setInterval(() => profiles().forEach((p) => before.has(p) || seen.add(p)), 20);
  const running = () => Bun.spawnSync(["ps", "-eo", "args"]).stdout.toString().split("\n").filter((line) => [...seen].some((p) => line.includes(p)));
  const options = { url: `http://127.0.0.1:${server.port}/`, width: 400, format: "png" as const, maxEdge: 800, maxHeight: 0, y: 0 };
  try {
    let start = Date.now();
    await expect(screenshot({ ...options, deadline: 2_000 })).rejects.toThrow("did not finish within 2s");
    expect(Date.now() - start).toBeLessThan(8_000);
    const abort = new AbortController();
    setTimeout(() => abort.abort(new Error("stopped by the test")), 1_000);
    start = Date.now();
    await expect(screenshot({ ...options, signal: abort.signal })).rejects.toThrow("stopped by the test");
    expect(Date.now() - start).toBeLessThan(7_000);
    await expect(screenshot({ ...options, signal: AbortSignal.abort(new Error("already stopped")) })).rejects.toThrow("already stopped");
    expect(seen.size).toBeGreaterThanOrEqual(2);
    expect(running()).toEqual([]);
    expect(profiles().filter((p) => seen.has(p))).toEqual([]);
  } finally { clearInterval(watch); server.stop(true); }
}, 40_000);

test("a missing or unstartable Chrome fails before or right after its profile is made, and leaves no profile or process", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "cdesign-guard-chrome-"));
  roots.push(dir);
  const profiles = () => fs.readdirSync(tmpdir()).filter((f) => f.startsWith("cdesign-chrome-"));
  const before = new Set(profiles());
  const seen = new Set<string>();
  const watch = setInterval(() => profiles().forEach((p) => before.has(p) || seen.add(p)), 5);
  const env = { chrome: process.env.CDESIGN_CHROME, path: process.env.PATH };
  const options = { url: "about:blank", width: 400, format: "png" as const, maxEdge: 800, maxHeight: 0, y: 0 };
  try {
    // Not found: nothing on PATH and no CDESIGN_CHROME file. No profile is created at all.
    process.env.CDESIGN_CHROME = join(dir, "missing-chrome");
    process.env.PATH = dir;
    await expect(screenshot(options)).rejects.toThrow("Chrome/Chromium not found");
    process.env.PATH = env.path;
    expect(profiles().filter((p) => !before.has(p))).toEqual([]);
    // Found but not executable: the spawn throws and its profile is removed.
    fs.writeFileSync(join(dir, "not-executable"), "");
    fs.chmodSync(join(dir, "not-executable"), 0o600);
    process.env.CDESIGN_CHROME = join(dir, "not-executable");
    await expect(screenshot(options)).rejects.toThrow();
    // Starts and exits at once: the startup failure path removes its profile too.
    const quits = Bun.which("false");
    if (quits) {
      process.env.CDESIGN_CHROME = quits;
      await expect(screenshot(options)).rejects.toThrow("Chrome exited before it was ready");
    }
    await Bun.sleep(50);
    expect(profiles().filter((p) => !before.has(p))).toEqual([]);
    const running = Bun.spawnSync(["ps", "-eo", "args"]).stdout.toString().split("\n").filter((line) => [...seen].some((p) => line.includes(p)));
    expect(running).toEqual([]);
  } finally {
    clearInterval(watch);
    if (env.chrome === undefined) delete process.env.CDESIGN_CHROME; else process.env.CDESIGN_CHROME = env.chrome;
    process.env.PATH = env.path;
  }
});
