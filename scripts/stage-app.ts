// Prepares what electron-builder packs, under build/ (git-ignored):
//   build/app    the Electron app itself (main + preload + a minimal package.json; no node_modules)
//   build/stage  extraResources: runtime/ (src, ui, skills, production node_modules), bun/, cli.cjs, icon.png
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const at = (...p: string[]) => join(root, ...p);
const run = (cmd: string[], cwd = root) => {
  const r = Bun.spawnSync(cmd, { cwd, stdio: ["inherit", "inherit", "inherit"] });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed`);
};

run([process.execPath, at("scripts", "build-electron.ts")]);

const pkg = JSON.parse(readFileSync(at("package.json"), "utf8"));
pkg.version = process.env.CDESIGN_RELEASE_VERSION ?? pkg.version;
rmSync(at("build", "app"), { recursive: true, force: true });
rmSync(at("build", "stage"), { recursive: true, force: true });
mkdirSync(at("build", "app"), { recursive: true });

writeFileSync(
  at("build", "app", "package.json"),
  JSON.stringify({ name: "cdesign", version: pkg.version, description: pkg.description, author: "dsmarcelo", homepage: "https://github.com/dsmarcelo/cdesign", main: "main.mjs" }, null, 2)
);
copyFileSync(at("dist-electron", "main.mjs"), at("build", "app", "main.mjs"));
copyFileSync(at("dist-electron", "preload.cjs"), at("build", "app", "preload.cjs"));

const runtime = at("build", "stage", "runtime");
mkdirSync(runtime, { recursive: true });
for (const dir of ["src", "ui", "skills", ".claude-plugin"]) cpSync(at(dir), join(runtime, dir), { recursive: true });
// Production dependencies only: Electron and the packaging tools never reach the runtime.
const { devDependencies: _dev, scripts: _scripts, ...runtimePkg } = pkg;
writeFileSync(join(runtime, "package.json"), JSON.stringify(runtimePkg, null, 2));
run([process.execPath, "install", "--production"], runtime); // same resolution as install.sh; the repo lock lists devDependencies and bun refuses to prune it as frozen

const bunDir = at("build", "stage", "bun");
mkdirSync(bunDir, { recursive: true });
const bunExe = join(bunDir, process.platform === "win32" ? "bun.exe" : "bun");
copyFileSync(process.execPath, bunExe);
chmodSync(bunExe, 0o755);

copyFileSync(at("dist-electron", "cli.cjs"), at("build", "stage", "cli.cjs"));
copyFileSync(at("build", "icon.png"), at("build", "stage", "icon.png"));
console.log("Staged build/app and build/stage");
