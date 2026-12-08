import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonBusy, probeDaemon } from "../electron/daemon";

const cli = join(import.meta.dir, "../src/cli.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

test("an unreachable daemon or an answer without a busy flag has unknown activity", async () => {
  expect(await daemonBusy(async () => null, 1)).toBe("unknown");
  expect(await daemonBusy(async () => ({ pid: 1, port: 1 }), 1)).toBe("unknown");
  expect(await daemonBusy(async () => ({ pid: 1, port: 1, busy: true }), 1)).toBe(true);
  expect(await daemonBusy(async () => { throw new Error("boom"); }, 1)).toBe("unknown");
  expect(await daemonBusy(async () => ({ pid: 1, port: 1, busy: false }), 1)).toBe(false);
});

test("a real daemon reports busy during an agent chat turn and idle once it stops", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-busy-"));
  const home = join(dir, "home"), root = join(dir, "project"), bin = join(dir, "bin");
  Bun.spawnSync(["mkdir", "-p", home, root, bin]);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "fixtures/fake-codex.ts")} "$@"\n`);
  chmodSync(join(bin, "codex"), 0o755);
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "ignore",
  });
  cleanups.push(async () => { daemon.kill(); await daemon.exited; rmSync(dir, { recursive: true, force: true }); });
  const until = async (fn: () => Promise<boolean> | boolean, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await fn()) return true; return false; };
  let port = 0;
  expect(await until(() => { try { port = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).port; } catch { /* not yet */ } return port > 0; })).toBe(true);
  expect(await until(async () => (await probeDaemon(port)) !== null)).toBe(true);

  expect(await daemonBusy(probeDaemon, port)).toBe(false);
  const id = (await (await fetch(`http://127.0.0.1:${port}/__cd/projects`)).json() as { projects: { id: string }[] }).projects[0]!.id;
  const q = `/__cd/chat/send?project=${id}`;
  expect((await fetch(`http://127.0.0.1:${port}${q}`, { method: "POST", body: JSON.stringify({ text: "slow one" }) })).status).toBe(202);
  expect(await until(async () => (await daemonBusy(probeDaemon, port)) === true)).toBe(true);
  await fetch(`http://127.0.0.1:${port}/__cd/chat/stop?project=${id}`, { method: "POST", body: "{}" });
  expect(await until(async () => (await daemonBusy(probeDaemon, port)) === false)).toBe(true);
}, 60_000);
