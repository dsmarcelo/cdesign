import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromePath, cli } from "./viewer-harness";

const chrome = chromePath(), page = "design/pages/Shop.tsx";
let root = "", home = "", daemon: ReturnType<typeof Bun.spawn> | undefined;
const act = async (...args: string[]) => {
  const p = Bun.spawn([process.execPath, cli, "act", ...args], { cwd: root, env: { ...process.env, CDESIGN_HOME: home }, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text() + await new Response(p.stderr).text();
  return { code: await p.exited, out };
};

beforeAll(async () => {
  if (!chrome) return;
  root = mkdtempSync(join(tmpdir(), "cdesign-act-"));
  home = join(root, ".home");
  expect(Bun.spawnSync([process.execPath, cli, "init", root], { stdout: "ignore" }).exitCode).toBe(0);
  mkdirSync(join(root, "design/pages"), { recursive: true });
  writeFileSync(join(root, page), `import { useState } from "react";
export default function Shop() {
  const [email, setEmail] = useState(""), [size, setSize] = useState("s"), [day, setDay] = useState(""), [open, setOpen] = useState(false), [boom, setBoom] = useState(false);
  if (boom) throw new Error("Kaboom");
  return <main>
    <label>E-mail <input placeholder="you@shop.com" value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") location.hash = "sent"; }} /></label>
    <select aria-label="Size" value={size} onChange={(e) => setSize(e.target.value)}><option value="s">Small</option><option value="l">Large</option></select>
    <input type="date" aria-label="Day" value={day} onChange={(e) => setDay(e.target.value)} />
    <p>Order: {email}/{size}/{day}</p>
    <button disabled>Pay</button><button onClick={() => setBoom(true)}>Break</button>
    <button onClick={() => alert("hi")}>Alert</button>
    <div onClick={() => setOpen(true)} style={{ marginTop: 2000 }}><b>Open cart</b></div>
    {open && <div role="dialog" style={{ position: "fixed", inset: 0, background: "#fff" }}><h2>Your cart</h2><button aria-label="Close" onClick={() => setOpen(false)}>×</button></div>}
  </main>;
}`);
  writeFileSync(join(root, "design/pages/Link.tsx"), `export default () => <a href="/p/design/pages/Shop.tsx?raw=1">Go to shop</a>;`);
  daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "ignore" });
  for (let n = 0; n < 150 && !existsSync(join(home, "daemon.json")); n++) await Bun.sleep(50);
}, 30000);
afterAll(async () => {
  if (!chrome) return;
  daemon?.kill();
  await daemon?.exited;
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(!chrome)("act fills, picks, clicks and presses like a person", async () => {
  const r = await act(page, "fill", "E-mail", "a@b.co", "fill", "Size", "Large", "fill", "Day", "2026-01-31", "expect", "Order: a@b.co/l/2026-01-31",
    "fill", "you@shop.com", "", "expect", "Order: /l/", "click", "Alert", "click", "E-mail", "press", "Enter",
    "click", "Open cart", "expect", "Your cart", "click", "Close", "gone", "Your cart");
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain("-> #sent");
  expect(existsSync(r.out.trim().split("\n").pop()!)).toBe(true);
  const link = await act("design/pages/Link.tsx", "click", "Go to shop", "expect", "Order:");
  expect(link.code, link.out).toBe(0);
  expect(link.out).toContain("-> design/pages/Shop.tsx");
}, 60000);

test.skipIf(!chrome)("act stops at the first step that cannot be done and says what is there", async () => {
  const [missing, disabled, covered, crash, text] = await Promise.all([
    act(page, "click", "Checkout", "click", "Break"),
    act(page, "click", "Pay"),
    act(page, "click", "Open cart", "click", "Break"),
    act(page, "click", "Break"),
    act(page, "expect", "Thank you"),
  ]);
  for (const r of [missing, disabled, covered, crash, text]) expect(r.code, r.out).toBe(1);
  expect(missing.out).toContain('Nothing visible matches "Checkout"');
  expect(missing.out).toContain('<button> "Break"');
  expect(missing.out).not.toContain("Kaboom");
  expect(disabled.out).toContain("is disabled");
  expect(covered.out).toContain("cannot be reached");
  expect(crash.out).toContain("The page crashed: Error: Kaboom");
  expect(text.out).toContain("does not show this text");
}, 60000);

test.skipIf(!chrome)("MCP act returns the page, also when a step fails", async () => {
  const client = new Client({ name: "act-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], cwd: root, env: { CDESIGN_HOME: home }, stderr: "ignore" }));
  try {
    const call = async (steps: object[]) => {
      const r = await client.callTool({ name: "act", arguments: { page, steps, width: 390, height: 700 } });
      return { error: !!r.isError, blocks: r.content as { type: string; text?: string }[] };
    };
    const ok = await call([{ action: "fill", target: "E-mail", value: "x y" }, { action: "expect", target: "Order: x y" }]);
    expect(ok.error, JSON.stringify(ok.blocks.at(-1))).toBe(false);
    expect(ok.blocks[0].type).toBe("image");
    const bad = await call([{ action: "click", target: "Nope" }]);
    expect(bad.error).toBe(true);
    expect(bad.blocks.map((b) => b.type)).toEqual(["image", "text"]);
  } finally { await client.close(); }
}, 40000);
