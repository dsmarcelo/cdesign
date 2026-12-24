import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addFrame, movePage, newFlow, readFlow, setFrame, setStates, stackFrame } from "../src/flows";
import { cli } from "./viewer-harness";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function project() {
  const root = mkdtempSync(join(tmpdir(), "cdesign-flow-edits-"));
  dirs.push(root);
  const put = (file: string, body: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), body); };
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  put("design/design-system.md", "# Shop");
  for (const p of ["a", "b", "c"]) put(`design/pages/${p}.tsx`, `import { Card } from "../components/Card";\nexport default () => <Card />;\n`);
  put("design/components/Card.tsx", "export const Card = () => null;\n");
  newFlow(root, "shop", "Shop");
  for (const p of ["a", "b", "c"]) addFrame(root, "shop", `design/pages/${p}.tsx`);
  const run = (...args: string[]) => { const p = Bun.spawnSync([process.execPath, cli, "flows", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" }); return { code: p.exitCode, text: p.stdout.toString() + p.stderr.toString() }; };
  return { root, put, read, run };
}

test("set changes one frame and pushes neighbours only when it grows into them", () => {
  const { root, run } = project();
  const before = readFlow(root, "shop").frames;
  expect(setFrame(root, "shop", "b", { title: "Basket" })).toMatchObject({ id: "b", title: "Basket", x: before[1].x });
  expect(run("set", "shop", "b", "--size", "tablet").code).toBe(0);
  const after = readFlow(root, "shop").frames;
  expect(after.map((f) => f.w)).toEqual([402, 768, 402]);
  expect(after[0]).toEqual(before[0]);
  expect(after[2].x - (after[1].x + after[1].w)).toBe(before[2].x - (before[1].x + before[1].w));
  expect(() => setFrame(root, "shop", "b", { x: 0, y: 0 })).toThrow("overlap");
  expect(run("set", "shop", "b", "--size", "huge")).toMatchObject({ code: 1, text: expect.stringContaining("--size must be") });
  expect(run("set", "shop", "b").text).toContain("Nothing to change");
  expect(run("set", "shop", "nope", "--title", "x").text).toContain("Available frames: a, b, c");
  stackFrame(root, "shop", "c", "design/pages/a.tsx");
  expect(() => setFrame(root, "shop", "c", { page: "design/pages/b.tsx" })).toThrow("is a stack");
});

test("states accept hashes with an equals sign and must include the frame's own", () => {
  const { root, run } = project();
  expect(run("states", "shop", "a", "=Default", "estado=erro=Wrong code").code).toBe(0);
  expect(readFlow(root, "shop").frames[0].states).toEqual({ "": "Default", "estado=erro": "Wrong code" });
  expect(run("states", "shop", "a", "x=X", "y=Y")).toMatchObject({ code: 1, text: expect.stringContaining("include the saved state") });
  expect(run("states", "shop", "a").code).toBe(1);
  expect(run("states", "shop", "a", "--clear").code).toBe(0);
  expect(readFlow(root, "shop").frames[0].states).toBeUndefined();
  expect(setStates(root, "shop", "a", { "": "Default", open: "Open" }).states).toEqual({ "": "Default", open: "Open" });
});

test("mv moves the page, its imports and every link, and loses nothing else in the flow file", () => {
  const { root, put, read, run } = project();
  put("design/pages/uses-a.tsx", 'import A from "./a";\nexport default () => <A />;\n');
  put("design/flows/other.json", JSON.stringify({ title: "Other", note: "kept", frames: [
    { id: "gone", page: "design/pages/deleted.tsx" },
    { id: "s", page: "design/pages/b.tsx#open", originalPage: "design/pages/a.tsx", stack: [{ page: "design/pages/a.tsx" }, { page: "design/pages/b.tsx#open" }] },
  ] }));
  const moved = run("mv", "design/pages/a.tsx", "design/pages/shop/home/a.tsx");
  expect(moved.code, moved.text).toBe(0);
  expect(moved.text).toContain("other (1), shop (1)");
  expect(moved.text).toContain("Update the imports in: design/pages/uses-a.tsx");
  expect(existsSync(join(root, "design/pages/a.tsx"))).toBe(false);
  expect(read("design/pages/shop/home/a.tsx")).toContain('"../../../components/Card"');
  const other = JSON.parse(read("design/flows/other.json"));
  expect(other.note).toBe("kept");
  expect(other.frames[0]).toEqual({ id: "gone", page: "design/pages/deleted.tsx" });
  expect(other.frames[1]).toMatchObject({ page: "design/pages/b.tsx#open", originalPage: "design/pages/shop/home/a.tsx", stack: [{ page: "design/pages/shop/home/a.tsx" }, { page: "design/pages/b.tsx#open" }] });
  // a folder that was already moved only needs its links
  mkdirSync(join(root, "design/pages/store"), { recursive: true });
  rmSync(join(root, "design/pages/shop"), { recursive: true });
  expect(movePage(root, "design/pages/shop", "design/pages/store")).toMatchObject({ moved: false, flows: [{ id: "other" }, { id: "shop" }] });
  expect(readFlow(root, "shop").frames[0].page).toBe("design/pages/store/home/a.tsx");
  for (const [from, to] of [["design/pages/b.tsx", "design/pages/c.tsx"], ["design/pages/b.tsx", "design/../x.tsx"], ["design/pages/b.tsx", "design/pages/b.html"], ["design/pages/none.tsx", "design/pages/none2.tsx"]])
    expect(() => movePage(root, from, to)).toThrow();
  expect(existsSync(join(root, "design/pages/b.tsx"))).toBe(true);
  // an HTML page rebuilt as React: the boards follow the new file, the old one stays for the user to delete
  writeFileSync(join(root, "design/pages/old.html"), "<h1>Old</h1>");
  writeFileSync(join(root, "design/pages/old.tsx"), "export default () => <h1>New</h1>;");
  writeFileSync(join(root, "design/flows/old.json"), JSON.stringify({ title: "Old", frames: [{ id: "old", page: "design/pages/old.html#open", x: 0, y: 0, w: 400, h: 800 }] }));
  expect(movePage(root, "design/pages/old.html", "design/pages/old.tsx")).toMatchObject({ moved: false, flows: [{ id: "old", frames: 1 }] });
  expect(readFlow(root, "old").frames[0].page).toBe("design/pages/old.tsx#open");
  expect(existsSync(join(root, "design/pages/old.html"))).toBe(true);
  expect(read("design/pages/old.tsx")).toContain("New");
});
