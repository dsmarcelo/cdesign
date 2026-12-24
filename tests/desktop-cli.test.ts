import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startControlServer } from "../electron/control";
import { installLauncher, LAUNCHER_MARKER, launcherPath, launcherScript, refreshLauncher } from "../electron/launcher";
import { clearDesktopInfo, focusDesktop, planOpen, readDesktopInfo, writeDesktopInfo, type DesktopInfo } from "../src/desktop";

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
const tmp = (p = "cdesign-cli-") => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("launcher", () => {
  const linux = (home: string, appImage = "/opt/apps/cdesign it's.AppImage") => ({ platform: "linux" as const, home, appImage, resourcesDir: "/tmp/.mount_abc/resources" });

  test("Linux launcher targets the AppImage file, never the rotating mount path", () => {
    const script = launcherScript(linux("/home/u"));
    expect(script).toStartWith("#!/bin/sh\n");
    expect(script).toContain(LAUNCHER_MARKER);
    expect(script).toContain(`APP='/opt/apps/cdesign it'\\''s.AppImage'`);
    expect(script).not.toContain(".mount_");
    expect(script).toContain("ELECTRON_RUN_AS_NODE=1");
    expect(script).toContain('"$@"');
  });

  test("the Linux launcher fails clearly when the AppImage moved", () => {
    const home = tmp();
    installLauncher(linux(home, join(home, "gone.AppImage")));
    const r = Bun.spawnSync([launcherPath("linux", home)], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(127);
    expect(r.stderr.toString()).toContain("moved or was deleted");
  });

  test("Windows launcher runs the bundled bun with CDESIGN_RESOURCES and escapes %", () => {
    const script = launcherScript({ platform: "win32", home: "C:\\Users\\u", resourcesDir: "C:\\Apps\\100%\\resources" });
    expect(script).toContain("\r\n");
    expect(script).toContain('set "CDESIGN_RESOURCES=C:\\Apps\\100%%\\resources\\runtime"');
    expect(script).toContain('"C:\\Apps\\100%%\\resources\\bun\\bun.exe" "C:\\Apps\\100%%\\resources\\runtime\\src\\cli.ts" %*');
    expect(launcherPath("win32", "C:\\Users\\u")).toEndWith("cdesign.cmd");
  });

  test("other setups (no AppImage, macOS) are refused instead of writing a broken launcher", () => {
    expect(() => launcherScript({ platform: "linux", home: "/h", resourcesDir: "/r" })).toThrow(/AppImage/);
    expect(() => launcherScript({ platform: "darwin", home: "/h", resourcesDir: "/r" })).toThrow();
  });

  test("install writes an executable file, is idempotent, and refreshes a moved AppImage", () => {
    const home = tmp();
    const first = installLauncher(linux(home, "/a/one.AppImage"));
    expect(first.changed).toBe(true);
    expect(statSync(first.path).mode & 0o111).not.toBe(0);
    expect(installLauncher(linux(home, "/a/one.AppImage")).changed).toBe(false);
    expect(refreshLauncher(linux(home, "/b/two.AppImage"))?.changed).toBe(true);
    expect(readFileSync(first.path, "utf8")).toContain("/b/two.AppImage");
  });

  test("never overwrites or creates a launcher it does not own", () => {
    const home = tmp();
    expect(refreshLauncher(linux(home))).toBeNull();
    expect(existsSync(launcherPath("linux", home))).toBe(false);
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(launcherPath("linux", home), "#!/bin/sh\nexec bun ~/.local/share/cdesign/src/cli.ts \"$@\"\n");
    expect(() => installLauncher(linux(home))).toThrow(/another install/);
    expect(refreshLauncher(linux(home))).toBeNull();
    expect(readFileSync(launcherPath("linux", home), "utf8")).toContain("share/cdesign");
  });
});

describe("open routing", () => {
  const desktop: DesktopInfo = { pid: process.pid, port: 1, token: "t".repeat(24), daemonPort: 4747 };
  const base = { quiet: false, tabs: 0, forceBrowser: false, desktop, daemonPort: 4747 };

  test("the running app wins unless the browser is forced", () => {
    expect(planOpen(base)).toBe("desktop");
    expect(planOpen({ ...base, tabs: 2 })).toBe("desktop");
    expect(planOpen({ ...base, forceBrowser: true })).toBe("browser");
    expect(planOpen({ ...base, forceBrowser: true, tabs: 1 })).toBe("none");
  });
  test("without the app, behavior is unchanged", () => {
    expect(planOpen({ ...base, desktop: null })).toBe("browser");
    expect(planOpen({ ...base, desktop: null, tabs: 1 })).toBe("none");
  });
  test("--no-browser stays quiet, and an app attached to another daemon is ignored", () => {
    expect(planOpen({ ...base, quiet: true })).toBe("none");
    expect(planOpen({ ...base, desktop: { ...desktop, daemonPort: 5000 } })).toBe("browser");
  });
});

describe("desktop.json", () => {
  const withHome = () => { const home = tmp(); process.env.CDESIGN_HOME = home; cleanups.push(() => void delete process.env.CDESIGN_HOME); return home; };
  const info = (pid = process.pid): DesktopInfo => ({ pid, port: 5, token: "x".repeat(32), daemonPort: 4747 });

  test("is private, round-trips and is cleared only by its owner", () => {
    const home = withHome();
    writeDesktopInfo(info());
    expect(statSync(join(home, "desktop.json")).mode & 0o777).toBe(0o600);
    expect(readDesktopInfo()).toEqual(info());
    clearDesktopInfo(process.pid + 1); // a different app instance's file stays
    expect(readDesktopInfo()).not.toBeNull();
    clearDesktopInfo(process.pid);
    expect(readDesktopInfo()).toBeNull();
  });
  test("ignores a dead pid, a short token and garbage", () => {
    const home = withHome();
    writeDesktopInfo(info(2 ** 22 + 7));
    expect(readDesktopInfo()).toBeNull();
    writeFileSync(join(home, "desktop.json"), JSON.stringify({ ...info(), token: "short" }));
    expect(readDesktopInfo()).toBeNull();
    writeFileSync(join(home, "desktop.json"), "{nope");
    expect(readDesktopInfo()).toBeNull();
  });
});

describe("focusDesktop", () => {
  test("hands a daemon URL to the control server and reports refusals and outages", async () => {
    const shown: string[] = [];
    const server = await startControlServer({ daemonPort: () => 4747, show: (u) => shown.push(u) });
    cleanups.push(() => server.close());
    const info: DesktopInfo = { pid: process.pid, port: server.port, token: server.token, daemonPort: 4747 };
    expect(await focusDesktop(info, "http://p.localhost:4747/")).toBe(true);
    expect(shown).toEqual(["http://p.localhost:4747/"]);
    expect(await focusDesktop(info, "https://evil.com/")).toBe(false);
    expect(await focusDesktop({ ...info, token: "y".repeat(32) }, "http://p.localhost:4747/")).toBe(false);
    await server.close();
    expect(await focusDesktop(info, "http://p.localhost:4747/")).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("`cdesign open` end to end", () => {
  const cli = join(import.meta.dir, "..", "src", "cli.ts");

  test("focuses the running app; --browser and CDESIGN_BROWSER=1 use the system browser; a dead app falls back", async () => {
    const home = tmp(), project = tmp("cdesign-proj-"), bin = tmp("cdesign-bin-");
    const log = join(bin, "opened.log");
    writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\necho "$1" >> "${log}"\n`);
    chmodSync(join(bin, "xdg-open"), 0o755);
    const env = { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300", PATH: `${bin}:${process.env.PATH}`, CDESIGN_BROWSER: "" };
    const open = async (extra: string[] = [], e: Record<string, string> = {}) => {
      // --port 0: without it the CLI adopts any daemon already on 4747 (the user's), not this test's own.
      const p = Bun.spawn([process.execPath, cli, "open", project, "--no-tailwind", "--port", "0", ...extra], { env: { ...env, ...e }, stdout: "pipe", stderr: "pipe" });
      await p.exited;
      await Bun.sleep(150); // the opener is spawned detached
      return await new Response(p.stdout).text();
    };
    const opened = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
    cleanups.push(async () => {
      const d = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as { pid: number };
      try { process.kill(d.pid); } catch { /* already gone */ }
    });

    const first = await open(["--no-browser"]);
    const url = /viewer running: (\S+)/.exec(first)![1]!;
    const daemonPort = (JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as { port: number }).port;
    const shown: string[] = [];
    const server = await startControlServer({ daemonPort: () => daemonPort, show: (u) => shown.push(u) });
    cleanups.push(() => server.close());
    process.env.CDESIGN_HOME = home;
    cleanups.push(() => void delete process.env.CDESIGN_HOME);
    writeDesktopInfo({ pid: process.pid, port: server.port, token: server.token, daemonPort });

    await open();
    expect(shown).toEqual([url]);
    expect(opened()).toEqual([]);

    await open(["--browser"]);
    expect(opened()).toEqual([url]);
    await open([], { CDESIGN_BROWSER: "1" });
    expect(opened()).toEqual([url, url]);
    expect(shown).toEqual([url]);

    expect(await open(["--mode", "react", "--no-browser"])).toContain(url); // older instructions still pass it
    const refused = Bun.spawnSync([process.execPath, cli, "open", project, "--mode", "html", "--port", "0", "--no-browser"], { env, stdout: "pipe", stderr: "pipe" });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr.toString()).toContain("HTML mode was removed");

    await server.close(); // the app disappeared without cleaning desktop.json
    await open();
    expect(opened()).toEqual([url, url, url]);
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("AppImage CLI entry (resources/cli.cjs)", () => {
  test("finds the bundled bun and runtime next to itself, wherever it was built", async () => {
    const out = tmp("cdesign-cli-entry-"), resources = join(tmp("cdesign-res-"), "resources");
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, "..", "electron", "cli-entry.ts")], outdir: out, naming: "cli.cjs", target: "node", format: "cjs" });
    expect(built.success).toBe(true);
    mkdirSync(join(resources, "bun"), { recursive: true });
    writeFileSync(join(resources, "cli.cjs"), readFileSync(join(out, "cli.cjs")));
    symlinkSync(process.execPath, join(resources, "bun", "bun"));
    symlinkSync(join(import.meta.dir, ".."), join(resources, "runtime"));
    const p = Bun.spawnSync([process.execPath, "-e", `require(${JSON.stringify(join(resources, "cli.cjs"))})`, "--", "skills", "get", "cdesign"], { env: { ...process.env, CDESIGN_HOME: tmp(), CDESIGN_APP_RESOURCES: resources }, stdout: "pipe", stderr: "pipe" });
    expect(p.stderr.toString()).toBe("");
    expect(p.stdout.toString()).toContain("=== SKILL: cdesign ===");
    expect(p.exitCode).toBe(0);
  });
});
