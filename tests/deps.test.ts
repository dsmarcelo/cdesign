import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PreviewDeps } from "../src/deps";

let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));
function setup() {
  root = mkdtempSync(join(tmpdir(), "cdesign-deps-"));
  for (const f of ["design/pages/A.tsx", "design/pages/B.tsx", "design/components/C.tsx", "design/styles.css", "design/tokens.json", "design/data.json"]) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), "x");
  }
  const deps = new PreviewDeps();
  deps.record("design/pages/A.tsx", ["design/components/C.tsx", "design/styles.css", "design/tokens.json"]);
  deps.record("design/pages/B.tsx", ["design/styles.css"]);
  return deps;
}
const A = "design/pages/A.tsx", B = "design/pages/B.tsx";

test("a change drops only the entries that read the file, also when reported twice", () => {
  const deps = setup();
  expect(deps.change(root, "design/components/C.tsx")).toBe(true);
  deps.change(root, "design/components/C.tsx");
  expect(deps.current()).toEqual([B]);
});

test.each(["design/data.json", "design/new.tsx", "design/styles.css", "design/tokens.json", "design/components"])("%s forgets everything", (path) => {
  const deps = setup();
  deps.change(root, path);
  expect(deps.current()).toEqual([]);
});

test("a deleted dependency drops its users; editor scratch files are ignored", () => {
  const deps = setup();
  for (const scratch of ["design/pages/A.tsx~", "design/pages/.A.tsx.swp", "design/pages/A.tsx.tmp.12.ab", "design/pages/4913"]) expect(deps.change(root, scratch)).toBe(false);
  expect(deps.current()).toEqual([A, B]);
  rmSync(join(root, "design/components/C.tsx"));
  deps.change(root, "design/components/C.tsx");
  expect(deps.current()).toEqual([B]);
});

test("a recreated file is unknown again, and renders during a burst are not kept", () => {
  const deps = setup();
  const C = "design/components/C.tsx";
  rmSync(join(root, C));
  deps.change(root, C);
  deps.record(A, []); // rendered again mid-burst: another open document of A predates the change
  expect(deps.flush()).toEqual([B]);
  writeFileSync(join(root, C), "x");
  deps.change(root, C);
  expect(deps.flush()).toEqual([]);
});
