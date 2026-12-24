import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectId } from "../src/store";
import { listPages } from "../src/modes";
import { listFlows } from "../src/flows";
import { createStarterPage } from "../src/starter";
import { configure } from "../src/project";
import { cli, until } from "./viewer-harness";

test("starter page: with and without Tailwind it renders a first page once", async () => {
  for (const tailwind of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "cdesign-starter-"));
    try {
      configure(root, { tailwind });
      expect(Bun.spawnSync([process.execPath, cli, "init", root], { stdout: "ignore" }).exitCode).toBe(0);
      const { page, flow } = createStarterPage(root);
      expect(listPages(root)).toContain(page);
      expect(listFlows(root)).toMatchObject([{ id: flow, errors: [], frames: [{ page }] }]);
      expect(Bun.spawnSync([process.execPath, cli, "check", root], { stdout: "pipe" }).exitCode).toBe(0);
      expect(() => createStarterPage(root)).toThrow("already has pages");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 60000);

test("setup endpoints: looking writes nothing, existing config is kept, moved folders stay recoverable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-setup-"));
  const home = join(dir, "home"), first = join(dir, "first"), other = join(dir, "other"), moved = join(dir, "moved");
  for (const d of [home, first, other]) mkdirSync(d);
  const start = () => Bun.spawn([process.execPath, cli, "serve", first, "--port", "0"], { env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "ignore" });
  let daemon = start();
  try {
    const port = async () => (await until(() => { try { const s = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")); return s.pid === daemon.pid && s; } catch { return null; } })).port;
    let api = `http://127.0.0.1:${await port()}/__cd`;
    const post = (body: unknown) => fetch(`${api}/projects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const look = async (root: string) => await (await fetch(`${api}/setup?root=${encodeURIComponent(root)}`)).json() as any;
    const all = async () => await (await fetch(`${api}/projects`)).json() as any;

    expect(await look(other)).toMatchObject({ root: other, existing: false, config: { mode: "react", tailwind: true } });
    expect(existsSync(join(other, "design"))).toBe(false);
    expect((await look("relative")).error).toContain("absolute");

    // invalid configuration is reported and left as it was
    mkdirSync(join(other, "design"));
    writeFileSync(join(other, "design/cdesign.json"), "{}");
    expect((await look(other)).error).toContain("Invalid design/cdesign.json");
    expect((await post({ root: other })).status).toBe(400);
    expect(readFileSync(join(other, "design/cdesign.json"), "utf8")).toBe("{}");

    // corrected, it opens (a config from the removed HTML mode included) as existing without being rewritten
    const config = '{"version":1,"mode":"html","tailwind":false}';
    writeFileSync(join(other, "design/cdesign.json"), config);
    expect(await look(other)).toMatchObject({ existing: true, config: { mode: "react" } });
    expect((await post({ root: other })).status).toBe(200);
    expect(readFileSync(join(other, "design/cdesign.json"), "utf8")).toBe(config);

    // a page left from HTML mode says what to do instead of rendering
    writeFileSync(join(other, "design/pages/Old.html"), "<h1>Old page</h1>");
    const old = await (await fetch(`${api.replace("/__cd", "")}/p/design/pages/Old.html?project=${projectId(other)}`)).text();
    expect(old).toContain("cdesign-convert");
    expect(old).not.toContain("Old page");

    // moved while the daemon was down: listed as missing, survives another restart, can be forgotten
    const missing = { id: projectId(other), root: other, name: "other" };
    daemon.kill(); await daemon.exited;
    renameSync(other, moved);
    for (let i = 0; i < 2; i++) {
      daemon = start();
      api = `http://127.0.0.1:${await port()}/__cd`;
      expect((await all()).missing).toEqual([missing]);
      expect((await all()).projects.map((p: any) => p.root)).toEqual([first]);
      if (!i) { daemon.kill(); await daemon.exited; }
    }
    expect((await fetch(`${api}/projects/${missing.id}/remove`, { method: "POST" })).ok).toBe(true);
    expect((await all()).missing).toEqual([]);
    expect(JSON.parse(readFileSync(join(home, "projects.json"), "utf8"))).toEqual([first]);
  } finally { daemon.kill(); await daemon.exited; rmSync(dir, { recursive: true, force: true }); }
}, 60000);
