import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDaemon, probeDaemon, shutdownDaemon, spawnSidecar, startDaemon, type DaemonHandle } from "../electron/daemon";

const cli = join(import.meta.dir, "..", "src", "cli.ts");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (check: () => boolean | Promise<boolean>, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await check()) return true;
  return false;
};

const homes: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function deps(home: string, env: NodeJS.ProcessEnv = {}) {
  return {
    homeDir: home,
    preferredPort: 0,
    probe: probeDaemon,
    shutdown: shutdownDaemon,
    spawn: () => spawnSidecar({ bun: process.execPath, cli, resources: join(import.meta.dir, ".."), homeDir: home, port: 0, env: { CDESIGN_HOME: home, ...env } }),
  };
}
const newHome = () => { const h = mkdtempSync(join(tmpdir(), "cdesign-desktop-")); homes.push(h); return h; };
const daemonPid = (home: string) => (JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as { pid: number }).pid;

describe("desktop daemon lifecycle", () => {
  test("spawns and owns a daemon, then stops it on quit", async () => {
    const home = newHome();
    const handle = await startDaemon(deps(home));
    cleanups.push(() => handle.stop());
    expect(handle.owned).toBe(true);
    expect((await probeDaemon(handle.port))?.pid).toBe(daemonPid(home));
    const pid = daemonPid(home);
    await handle.stop();
    expect(await until(() => !alive(pid))).toBe(true);
    expect(await probeDaemon(handle.port)).toBeNull();
  }, 30_000);

  test("keeps a healthy daemon, replaces a stopped one and keeps its log", async () => {
    const home = newHome();
    const first = await ensureDaemon(null, deps(home));
    cleanups.push(() => first.stop());
    expect(await ensureDaemon(first, deps(home))).toBe(first);
    await first.stop();
    const second = await ensureDaemon(first, deps(home));
    cleanups.push(() => second.stop());
    expect(second.owned).toBe(true);
    expect(existsSync(join(home, "daemon.log.1"))).toBe(true);
  });

  test("a runtime that cannot be launched fails instead of crashing", async () => {
    const home = newHome();
    const broken = { ...deps(home), spawn: () => spawnSidecar({ bun: join(home, "no-bun"), cli, resources: home, homeDir: home }) };
    await expect(startDaemon(broken)).rejects.toThrow("did not start");
  });

  test("attaches to a running daemon and leaves it alive on quit", async () => {
    const home = newHome();
    const external = Bun.spawn([process.execPath, cli, "serve", "--port", "0"], {
      env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "ignore",
    });
    cleanups.push(() => { external.kill(); });
    expect(await until(() => existsSync(join(home, "daemon.json")))).toBe(true);
    const handle: DaemonHandle = await startDaemon(deps(home));
    expect(handle.owned).toBe(false);
    expect(handle.port).toBe((JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as { port: number }).port);
    await handle.stop();
    expect(alive(external.pid)).toBe(true);
    expect(await probeDaemon(handle.port)).not.toBeNull();
  }, 30_000);

  test("an owned daemon ignores the idle timeout; the same daemon started plainly exits", async () => {
    const owned = newHome();
    const handle = await startDaemon(deps(owned, { CDESIGN_IDLE_SECONDS: "1" }));
    cleanups.push(() => handle.stop());
    await Bun.sleep(3500);
    expect(await probeDaemon(handle.port)).not.toBeNull();

    const plain = newHome();
    const idle = Bun.spawn([process.execPath, cli, "serve", "--port", "0"], {
      env: { ...process.env, CDESIGN_HOME: plain, CDESIGN_IDLE_SECONDS: "1" }, stdout: "ignore", stderr: "ignore",
    });
    cleanups.push(() => { idle.kill(); });
    expect(await until(() => idle.exitCode !== null, 10_000)).toBe(true);
  }, 40_000);

  test("an owned daemon exits when its owner process disappears", async () => {
    const home = newHome();
    const owner = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"]);
    cleanups.push(() => { owner.kill(); });
    const child = Bun.spawn([process.execPath, cli, "daemon", "--port", "0"], {
      env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "0", CDESIGN_OWNER_PID: String(owner.pid) }, stdout: "ignore", stderr: "ignore",
    });
    cleanups.push(() => { child.kill(); });
    expect(await until(() => existsSync(join(home, "daemon.json")))).toBe(true);
    owner.kill();
    expect(await until(() => child.exitCode !== null, 15_000)).toBe(true);
  }, 40_000);
});
