import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderPages } from "../src/shot";
import { chromePath, cli } from "./viewer-harness";

const chrome = chromePath();
let root = "", home = "", daemon: ReturnType<typeof Bun.spawn> | undefined;
const put = (file: string, body: string) => { mkdirSync(join(root, file, ".."), { recursive: true }); writeFileSync(join(root, file), body); };
const run = (...args: string[]) => {
  const p = Bun.spawnSync([process.execPath, cli, ...args], { cwd: root, env: { ...process.env, CDESIGN_HOME: home }, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
};

beforeAll(async () => {
  if (!chrome) return;
  root = mkdtempSync(join(tmpdir(), "cdesign-render-"));
  home = join(root, ".home");
  expect(Bun.spawnSync([process.execPath, cli, "init", root], { stdout: "ignore" }).exitCode).toBe(0);
  put("design/pages/Good.tsx", `export default function Good() { const open = location.hash === "#open"; return <main><button>Buy</button>{open && <div role="dialog">Dialog</div>}</main>; }`);
  put("design/pages/Crash.tsx", `declare const Missing: () => null;\nexport default function Crash() { return <main><Missing /></main>; }`);
  put("design/flows/shop.json", JSON.stringify({ title: "Shop", frames: [{ id: "good", page: "design/pages/Good.tsx", x: 0, y: 0, w: 402, h: 874, states: { "": "Default", open: "Open", typo: "Typo" } }] }));
  daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "ignore" });
  for (let n = 0; n < 150 && !existsSync(join(home, "daemon.json")); n++) await Bun.sleep(50);
}, 30000);
afterAll(async () => {
  if (!chrome) return;
  daemon?.kill();
  await daemon?.exited;
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(!chrome)("check --render finds pages that build but crash, and states the page ignores", () => {
  const plain = run("check");
  expect(plain.out).not.toContain("Missing is not defined");
  expect(plain.out).toContain("check --render");
  const report = JSON.parse(run("check", "--render", "--json").out);
  const rendered = report.items.map((d: any) => `${d.severity} ${d.message}`).join("\n");
  expect(rendered).toMatch(/error design\/pages\/Crash\.tsx \(1280×900\).*Missing is not defined/);
  expect(rendered).toContain("warning design/pages/Good.tsx#typo (402×874): State looks ignored");
  expect(rendered).not.toContain("#open");
  const one = run("check", "--render", "design/pages/Crash.tsx");
  expect(one.code).toBe(1);
  expect(one.out).toContain("rendered 1 page");
  expect(one.out).not.toContain("Good.tsx");
  expect(run("shot", "design/pages/Good.tsx#typo").out).toContain("State looks ignored");
  expect(run("shot", "design/pages/Good.tsx#open").out).not.toContain("State looks ignored");
}, 90000);

test.skipIf(!chrome)("shot --flow returns every frame and state on numbered sheets, failures included", () => {
  put("design/flows/all.json", JSON.stringify({ title: "All", frames: [
    { id: "good", title: "Shop", page: "design/pages/Good.tsx", x: 0, y: 0, w: 402, h: 874, states: { "": "Default", open: "Open" } },
    { id: "crash", page: "design/pages/Crash.tsx", x: 500, y: 0, w: 402, h: 874 },
    { id: "wide", page: "design/pages/Good.tsx#open", x: 1000, y: 0, w: 1440, h: 900 },
  ] }));
  const r = run("shot", "--flow", "all", "--json");
  expect(r.code, r.out).toBe(0);
  const { sheets } = JSON.parse(r.out);
  expect(sheets).toHaveLength(2); // phones, then wide screens
  expect(sheets[0].note).toContain("1. Shop · Default — design/pages/Good.tsx: ");
  expect(sheets[0].note).toContain("2. Shop · Open — design/pages/Good.tsx#open");
  expect(sheets[0].note).toMatch(/3\. crash — design\/pages\/Crash\.tsx: failed: .*Missing is not defined/);
  expect(sheets[1].note).toContain("4. wide");
  for (const s of sheets) expect(existsSync(s.path)).toBe(true);
  expect(run("shot", "--flow", "none").code).toBe(1);
  expect(run("shot", "--flow", "all", "--full").code).toBe(1);
  rmSync(join(root, "design/flows/all.json"));
}, 60000);

test.skipIf(!chrome)("an obscured control is one the user cannot reach, and its element is named", async () => {
  const button = '<button data-cd-file="p.html" data-cd-id="3:1" style="position:absolute;top:100px;left:20px;width:120px;height:40px">Pay</button>';
  const layer = (style: string, attrs = "") => `<div ${attrs} style="background:#fff;${style}">Layer</div>`;
  const cases: [string, string, boolean][] = [
    ["a stray element on top", button + layer("position:absolute;top:90px;left:0;width:200px;height:60px"), true],
    ["a fixed bar on a page that cannot scroll", button + layer("position:fixed;top:80px;left:0;width:100%;height:80px"), true],
    ["behind an open dialog", button + layer("position:fixed;top:80px;left:0;width:200px;height:200px", 'role="dialog"'), false],
    ["behind a backdrop", button + layer("position:fixed;inset:0"), false],
    ["under a fixed bar on a page that scrolls", button + layer("position:fixed;top:80px;left:0;width:100%;height:80px") + '<div style="height:3000px"></div>', false],
    ["disabled without pointer events", `<main>${button.replace('style="', 'disabled style="pointer-events:none;')}</main>`, false],
    ["scrolled out of its container", `<div style="position:absolute;top:0;left:0;width:300px;height:60px;overflow:auto">${button}</div><p style="position:absolute;top:80px;height:80px;width:300px">Below</p>`, false],
  ];
  const results = await renderPages(cases.map(([, body]) => ({ url: `data:text/html,${encodeURIComponent(`<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0">${body}</body>`)}`, width: 402, height: 800 })));
  cases.forEach(([name, , expected], i) => {
    expect(results[i].error, name).toBeUndefined();
    expect(results[i].issues.includes("Possibly obscured control"), name).toBe(expected);
    if (expected) expect(results[i].elements).toContainEqual({ issue: "Possibly obscured control", file: "p.html", cdId: "3:1", tag: "button", text: "Pay" });
  });
}, 60000);
