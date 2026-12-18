// Headless-style Electron smoke test in an isolated HOME / CDESIGN_HOME: starts the shell (which spawns its own
// daemon), switches projects across <id>.localhost, and checks that foreign navigation, popups and iframe IPC are refused.
// Needs a display (use xvfb-run on a headless box). Usage: bun scripts/smoke-electron.ts [--packaged <AppImage>]
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electronPath from "electron";

const root = join(import.meta.dir, "..");
const packaged = process.argv.includes("--packaged") ? process.argv[process.argv.indexOf("--packaged") + 1] : undefined;
const sandbox = mkdtempSync(join(tmpdir(), "cdesign-smoke-"));
const project = join(sandbox, "proj");
mkdirSync(join(project, "design", "prototype"), { recursive: true });
writeFileSync(join(project, "design", "prototype", "index.html"), "<!doctype html><title>x</title><h1>hi</h1>");

const env: Record<string, string | undefined> = {
  ...process.env,
  HOME: join(sandbox, "home"),
  USERPROFILE: join(sandbox, "home"),
  CDESIGN_HOME: join(sandbox, "cdesign-home"),
  CDESIGN_PORT: "0",
  CDESIGN_SMOKE_TEST: "1",
  CDESIGN_SMOKE_PROJECT: project,
  CDESIGN_BUN: process.execPath,
};
// When invoked from an Electron-backed host shell, ELECTRON_RUN_AS_NODE=1 makes the spawned Electron run as plain Node.
delete env.ELECTRON_RUN_AS_NODE;
mkdirSync(env.HOME!, { recursive: true });

const proc = Bun.spawn(packaged ? [packaged] : [electronPath as unknown as string, "."], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
const timer = setTimeout(() => proc.kill(), 90_000);
const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
clearTimeout(timer);
console.log(out.trim());
if (code !== 0) console.error(err.trim().split("\n").slice(-15).join("\n"));
rmSync(sandbox, { recursive: true, force: true });
process.exit(code === 0 ? 0 : 1);
