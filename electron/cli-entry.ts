// Bundled to resources/cli.cjs. The AppImage launcher runs it under ELECTRON_RUN_AS_NODE from the mount
// that run created, so the paths below are resolved here instead of being written into the launcher.
import { spawn } from "node:child_process";
import path from "node:path";

// Not __dirname/module.filename: the bundler freezes those to the build machine's path. The Electron binary
// sits at the AppImage mount root, so `resources/` is next to it; the override exists for tests.
const resources = process.env.CDESIGN_APP_RESOURCES || path.join(path.dirname(process.execPath), "resources");
const runtime = path.join(resources, "runtime");
const bun = path.join(resources, "bun", process.platform === "win32" ? "bun.exe" : "bun");

const env: NodeJS.ProcessEnv = { ...process.env, CDESIGN_RESOURCES: runtime };
delete env.CDESIGN_APP_RESOURCES;
delete env.ELECTRON_RUN_AS_NODE; // the bundled bun must not inherit Electron's node mode
const child = spawn(bun, [path.join(runtime, "src", "cli.ts"), ...process.argv.slice(1)], { stdio: "inherit", env });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
child.on("error", (err) => {
  console.error(`cdesign: could not start the bundled runtime: ${err.message}`);
  process.exit(127);
});
