import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { componentCatalog } from "../src/catalog";
import { GENERATED_PREVIEW_MARKER, saveGeneratedPreview } from "../src/previews";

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

test("catalog extracts boolean, enum, text and unsupported prop metadata, usages and safe save targets", () => {
  const { root, put } = project("react");
  put("design/components/forms/Field.tsx", [
    "/** Purpose: Text input with status. */",
    'type FieldProps = { label?: string; disabled?: boolean; tone?: "ok" | "warn" | "bad"; onChange?: () => void; count?: number; items?: { id: string }[] };',
    'export default function Field({ label = "Email", disabled = false, tone = "ok" }: FieldProps) { return <div>{label} {tone} {String(disabled)}</div>; }',
  ].join("\n"));
  put("design/components/ui/Pill.tsx", [
    'export default function Pill({ text = "New" }: { text?: string }) { return <span>{text}</span>; }',
    "export function Preview() { return <Pill />; }",
  ].join("\n"));
  put("design/components/ui/Box.tsx", "export default function Box() { return <div />; }");
  put("design/components/ui/previews/Box.preview.tsx", 'import Box from "../Box"; export default function Preview() { return <Box />; }');
  put("design/pages/Account.tsx", 'import Field from "../components/forms/Field"; import Pill from "../components/ui/Pill"; export default function Account() { return <main><Field /><Pill /></main>; }');

  const catalog = componentCatalog(root);
  expect(catalog.groups.map((g) => g.folder)).toEqual(["components/forms", "components/ui"]);
  const all = Object.fromEntries(catalog.groups.flatMap((g) => g.components).map((c) => [c.name, c]));

  // Field: missing preview, editable + unsupported props, creatable sidecar
  expect(all.Field.preview).toBe("none");
  expect(all.Field.suggestedSidecar).toBe("design/components/forms/previews/Field.preview.tsx");
  expect(all.Field.saveTarget).toEqual({ file: "design/components/forms/previews/Field.preview.tsx", kind: "create" });
  expect(all.Field.saveBlockedReason).toBeNull();
  expect(all.Field.usages).toEqual([{ page: "design/pages/Account.tsx", direct: true }]);
  const byProp = Object.fromEntries(all.Field.propFields.map((f) => [f.name, f]));
  expect(byProp.label).toMatchObject({ kind: "text", defaultValue: "Email", optional: true });
  expect(byProp.disabled).toMatchObject({ kind: "boolean", defaultValue: false, optional: true });
  expect(byProp.tone).toMatchObject({ kind: "enum", options: ["ok", "warn", "bad"], defaultValue: "ok" });
  expect(byProp.onChange).toMatchObject({ kind: "unsupported" });
  expect(byProp.onChange.reason).toContain("Callback");
  expect(byProp.count).toMatchObject({ kind: "unsupported" });
  expect(byProp.items).toMatchObject({ kind: "unsupported" });

  // Pill (inline Preview) and Box (hand-written sidecar) refuse overwrite
  expect(all.Pill.saveTarget).toBeNull();
  expect(all.Pill.saveBlockedReason).toContain("inline");
  expect(() => saveGeneratedPreview(root, all.Pill.file, "Pill", { text: "Changed" })).toThrow(/Hand-written/);
  expect(all.Box.saveTarget).toBeNull();
  expect(all.Box.saveBlockedReason).toContain("sidecar");
  expect(() => saveGeneratedPreview(root, all.Box.file, "Box", {})).toThrow(/Hand-written/);

  // Creating and updating a generated sidecar succeeds and preserves the marker
  const created = saveGeneratedPreview(root, all.Field.file, "Field", { label: "Username", disabled: true, tone: "warn" });
  expect(created.previewFile).toBe("design/components/forms/previews/Field.preview.tsx");
  const first = readFileSync(join(root, created.previewFile), "utf8");
  expect(first.startsWith(GENERATED_PREVIEW_MARKER)).toBe(true);
  expect(first).toContain('<Field label={"Username"} disabled tone={"warn"} />');

  const afterCreate = Object.fromEntries(componentCatalog(root).groups.flatMap((g) => g.components).map((c) => [c.name, c]));
  expect(afterCreate.Field.preview).toBe("sidecar");
  expect(afterCreate.Field.saveTarget).toEqual({ file: created.previewFile, kind: "update" });
  saveGeneratedPreview(root, all.Field.file, "Field", { label: "Name", disabled: false, tone: "bad" });
  expect(readFileSync(join(root, created.previewFile), "utf8")).toContain('<Field label={"Name"} disabled={false} tone={"bad"} />');
});
