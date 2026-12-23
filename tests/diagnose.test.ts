import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diagnose } from "../src/diagnose";
import { configure, projectFiles } from "../src/project";
import { createStarterPage } from "../src/starter";
import { cli } from "./viewer-harness";

const make = () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-diag-"));
  configure(root, { tailwind: false });
  expect(Bun.spawnSync([process.execPath, cli, "init", root], { stdout: "ignore" }).exitCode).toBe(0);
  createStarterPage(root);
  return root;
};
const run = (root: string, ...args: string[]) => Bun.spawnSync([process.execPath, cli, "check", root, ...args], { stdout: "pipe", stderr: "pipe" });
const snapshot = (root: string) => projectFiles(root).map((f) => `${f}:${statSync(join(root, f)).mtimeMs}:${readFileSync(join(root, f), "hex")}`);

test("a healthy project reports nothing and optional tooling never fails it", async () => {
  const root = make();
  try {
    const report = await diagnose(root);
    expect(report).toMatchObject({ ok: true, errors: 0, warnings: 0, omitted: 0 });
    const path = process.env.PATH, chrome = process.env.CDESIGN_CHROME;
    try {
      process.env.PATH = "";
      delete process.env.CDESIGN_CHROME;
      const bare = await diagnose(root);
      expect(bare.ok).toBe(true);
      expect(bare.items.filter((d) => d.severity === "info").map((d) => d.message).join()).toContain("chat agent");
    } finally {
      process.env.PATH = path;
      if (chrome !== undefined) process.env.CDESIGN_CHROME = chrome;
    }
    const out = run(root);
    expect(out.exitCode).toBe(0);
    expect(out.stdout.toString()).toContain("design system in sync");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);

test("broken React sources and flows name the file and the recovery, agree across CLI and JSON, and change nothing", async () => {
  const root = make();
  try {
    writeFileSync(join(root, "design/pages/Home.tsx"), 'import { Nope } from "../components/ui/Nope";\nexport default function Home() { return <Nope />; }\n');
    writeFileSync(join(root, "design/flows/broken.json"), JSON.stringify({ title: "B", frames: [{ id: "gone", page: "design/pages/Gone.tsx" }] }));
    const before = snapshot(root);
    const json = run(root, "--json");
    expect(json.exitCode).toBe(1);
    const report = JSON.parse(json.stdout.toString());
    const errors = report.items.filter((d: any) => d.severity === "error");
    expect(errors.map((d: any) => d.path)).toEqual(expect.arrayContaining(["design/pages/Home.tsx", "design/flows/broken.json"]));
    expect(errors.every((d: any) => d.fix)).toBe(true);
    const text = run(root).stdout.toString();
    expect(text.match(/^ERROR /gm)?.length).toBe(report.errors);
    expect(text).toContain("fix: ");
    expect(snapshot(root)).toEqual(before);

    writeFileSync(join(root, "design/cdesign.json"), "{");
    const invalid = await diagnose(root);
    expect(invalid).toMatchObject({ errors: 1, items: [{ path: "design/cdesign.json" }] });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);

test("large projects keep exact counts and a bounded listing", async () => {
  const root = make();
  try {
    for (let i = 0; i < 130; i++) writeFileSync(join(root, `design/pages/p${i}.tsx`), `import X from "./missing-${i}"; export default () => <X />;`);
    const report = await diagnose(root);
    expect(report.errors).toBeGreaterThanOrEqual(130);
    expect(report.items.length).toBe(100);
    expect(report.omitted).toBeGreaterThanOrEqual(30);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);

test("pages left over from HTML mode are named with a way forward, and imported references are not", async () => {
  const root = make();
  try {
    writeFileSync(join(root, "design/pages/Old.html"), "<h1>Old</h1>");
    mkdirSync(join(root, "design/references"));
    writeFileSync(join(root, "design/references/import.html"), "<h1>Reference</h1>");
    writeFileSync(join(root, "design/flows/old.json"), JSON.stringify({ title: "Old", frames: [{ id: "old", page: "design/pages/Old.html", x: 0, y: 0, w: 400, h: 800 }] }));
    const report = await diagnose(root);
    expect(report.items.filter((d) => d.severity === "warning")).toMatchObject([{ path: "design/pages/Old.html", fix: expect.stringContaining("cdesign-convert") }]);
    expect(report.items.filter((d) => d.severity === "error")).toMatchObject([{ path: "design/flows/old.json", message: expect.stringContaining("cdesign-convert") }]);
    expect(JSON.stringify(report)).not.toContain("import.html");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);
