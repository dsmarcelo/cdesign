// Runs the Electron shell against the local daemon: attaches to a running one (e.g. `bun run dev`) or spawns its own.
import { spawn } from "node:child_process";
import { join } from "node:path";
import electronPath from "electron";

const root = join(import.meta.dir, "..");
const build = Bun.spawnSync([process.execPath, join(root, "scripts", "build-electron.ts")], { cwd: root, stdio: ["inherit", "inherit", "inherit"] });
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

const child = spawn(electronPath as unknown as string, ["."], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, CDESIGN_BUN: process.execPath },
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => child.kill(sig));
child.on("exit", (code) => process.exit(code ?? 0));
