import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { componentCatalog } from "../src/catalog";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const cli = join(import.meta.dir, "../src/cli.ts");
function project(mode: "react" | "html") {
  const root = mkdtempSync(join(tmpdir(), "cdesign-catalog-")); roots.push(root);
  expect(Bun.spawnSync([process.execPath, cli, "init", "--mode", mode, "--no-tailwind"], { cwd: root }).exitCode).toBe(0);
  const put = (file: string, body: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), body); };
  return { root, put };
}

test("the catalog groups React components by folder with preview kind, contract, props and transitive page usage", () => {
  const { root, put } = project("react");
  put("design/components/ui/Badge.tsx", '/** Purpose: Small status label. */\ntype BadgeProps = { tone?: "ok" | "bad" };\nexport default function Badge({ tone = "ok" }: BadgeProps) { return <span>{tone}</span> }\nexport function Preview() { return <Badge /> }');
  put("design/components/ui/Card.tsx", 'import Badge from "./Badge";\nexport default function Card() { return <div><Badge /></div> }');
  put("design/components/ui/previews/Card.preview.tsx", 'import Card from "../Card"; export default function Preview() { return <Card /> }');
  put("design/features/billing/Invoice.tsx", "export default function Invoice() { return <table /> }");
  put("design/components/ui/_internal.tsx", "export default function Hidden() { return null }");
  put("design/pages/Home.tsx", 'import Card from "../components/ui/Card"; export default function Home() { return <main><Card /></main> }');
  put("design/pages/Bills.tsx", 'import Invoice from "../features/billing/Invoice"; import Badge from "../components/ui/Badge"; export default function Bills() { return <main><Invoice /><Badge /></main> }');

  const catalog = componentCatalog(root);
  expect(catalog.mode).toBe("react");
  expect(catalog.groups.map((g) => g.folder)).toEqual(["components/ui", "features/billing"]);
  const all = Object.fromEntries(catalog.groups.flatMap((g) => g.components).map((c) => [c.name, c]));
  expect(Object.keys(all).sort()).toEqual(["Badge", "Card", "Invoice"]); // `_` files and sidecars are not components
  expect(all.Badge).toMatchObject({ file: "design/components/ui/Badge.tsx", preview: "inline", previewFile: "design/components/ui/Badge.tsx" });
  expect(all.Badge.header).toContain("Small status label");
  expect(all.Badge.props.join("\n")).toContain("BadgeProps");
  expect(all.Card).toMatchObject({ preview: "sidecar", previewFile: "design/components/ui/previews/Card.preview.tsx" });
  expect(all.Invoice).toMatchObject({ preview: "none", previewFile: null });
  // usage is transitive: Badge inside Card inside Home counts as used in Home
  expect(all.Badge.usedIn).toEqual(["design/pages/Bills.tsx", "design/pages/Home.tsx"]);
  expect(all.Card.usedIn).toEqual(["design/pages/Home.tsx"]);
  expect(all.Invoice.usedIn).toEqual(["design/pages/Bills.tsx"]);
});

test("HTML projects get an empty catalog, not an error", () => {
  const { root, put } = project("html");
  put("design/components/card.html", "<div>card</div>");
  expect(componentCatalog(root)).toEqual({ mode: "html", groups: [] });
});
