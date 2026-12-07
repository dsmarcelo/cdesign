import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnProvider, terminateProvider } from "../src/chat-providers";

const windows = process.platform === "win32";

test.skipIf(!windows)("the Windows job drains a live descendant after the provider exits", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-win-job-"));
  const marker = join(root, "late.txt");
  writeFileSync(join(root, "tool.ps1"), `
    [IO.File]::WriteAllText((Join-Path (Get-Location) "child-ready"), "ready")
    $deadline = (Get-Date).AddSeconds(15)
    while (!(Test-Path release-child) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 25 }
    if (Test-Path release-child) { [IO.File]::WriteAllText((Join-Path (Get-Location) "late.txt"), "unexpected") }
  `);
  const proc = spawnProvider(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `
    $child = Start-Process powershell.exe -ArgumentList '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File tool.ps1' -WorkingDirectory (Get-Location) -RedirectStandardOutput tool.out -RedirectStandardError tool.err -WindowStyle Hidden -PassThru
    while (!(Test-Path child-ready)) {
      if ($child.HasExited) { exit 8 }
      Start-Sleep -Milliseconds 20
    }
    [Console]::WriteLine($child.Id)
    exit 7
  `], root);
  const stdout = proc.stdout.getReader();
  try {
    // A live descendant can inherit pipe handles, so EOF does not establish leader exit.
    let line = "";
    const decoder = new TextDecoder();
    while (!line.includes("\n")) {
      const chunk = await stdout.read();
      if (chunk.done) break;
      line += decoder.decode(chunk.value, { stream: true });
    }
    expect(await proc.exited).toBe(7);
    const childPid = Number(line.trim());
    expect(childPid).toBeGreaterThan(0);
    expect(existsSync(join(root, "child-ready"))).toBe(true);
    expect(process.kill(childPid, 0)).toBe(true);
    await terminateProvider(proc);
    expect(() => process.kill(childPid, 0)).toThrow();
    writeFileSync(join(root, "release-child"), "try the late write");
    await Bun.sleep(250);
    expect(existsSync(marker)).toBe(false);
  } finally {
    await terminateProvider(proc);
    await stdout.cancel();
    rmSync(root, { recursive: true, force: true });
  }
}, 25000);

test.skipIf(!windows)("a locked Windows archive file leaves a custom target discoverable and retryable", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-win-uninstall-"));
  const install = join(root, "custom-install");
  const home = join(root, "home");
  const launcher = join(home, ".local", "bin", "cdesign.cmd");
  const state = join(home, ".cdesign");
  const cli = join(import.meta.dir, "../src/cli.ts");
  const put = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  put(join(install, ".install.json"), JSON.stringify({ kind: "archive", installer: "powershell", repo: "fixture/cdesign", ref: "main" }));
  put(join(install, "package.json"), JSON.stringify({ name: "cdesign", bin: { cdesign: "src/cli.ts" } }));
  put(join(install, "src", "cli.ts"), "// fixture");
  put(join(install, "locked.txt"), "locked");
  put(join(state, "projects.json"), "[]");
  put(launcher, `@echo off\r\n"${process.execPath}" "${join(install, "src", "cli.ts")}" %*\r\n`);
  const lock = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
    '$handle = [IO.File]::Open($env:CDESIGN_FIXTURE_LOCK, "Open", "Read", "Read"); [Console]::WriteLine("locked"); Start-Sleep -Seconds 30',
  ], { env: { ...process.env, CDESIGN_FIXTURE_LOCK: join(install, "locked.txt") }, stdout: "pipe", stderr: "pipe" });
  const uninstall = async () => {
    const runner = Bun.spawn([process.execPath, cli, "uninstall", "--yes"], {
      cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, CDESIGN_HOME: state, PATH: root },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([runner.exited, new Response(runner.stderr).text()]);
    return { code, stderr };
  };
  try {
    const reader = lock.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked");
    reader.releaseLock();
    const first = await uninstall();
    expect(first.code, first.stderr).toBe(1);
    expect(first.stderr).toContain("Could not remove");
    expect(existsSync(launcher)).toBe(true);
    expect(existsSync(install + ".uninstall.json")).toBe(true);
    lock.kill();
    await lock.exited;
    rmSync(join(install, ".install.json"), { force: true });
    const second = await uninstall();
    expect(second.code, second.stderr).toBe(0);
    expect(existsSync(launcher)).toBe(false);
    expect(existsSync(install)).toBe(false);
    expect(existsSync(install + ".uninstall.json")).toBe(false);
    expect(existsSync(join(state, "projects.json"))).toBe(true);
  } finally {
    lock.kill();
    await lock.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
