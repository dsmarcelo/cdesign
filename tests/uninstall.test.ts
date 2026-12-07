import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const cli = join(import.meta.dir, "../src/cli.ts");
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const linux = process.platform === "linux";

function fixture() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "cdesign-uninstall-")));
  const home = join(tmp, "home");
  const state = join(home, ".cdesign");
  const bin = join(home, ".local", "bin");
  const install = join(home, ".local", "share", "cdesign");
  const launch = join(bin, "cdesign");
  const desktop = join(home, ".local", "share", "applications", "cdesign.desktop");
  const project = join(tmp, "project");
  const mcpLog = join(tmp, "mcp.log");
  const codex = join(tmp, "fake-codex.json");
  const put = (path: string, contents: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };
  const archive = (root = install) => {
    put(join(root, "src/cli.ts"), "// fixture runtime");
    put(join(root, "package.json"), JSON.stringify({ name: "cdesign", bin: { cdesign: "src/cli.ts" } }));
    put(join(root, ".install.json"), JSON.stringify({ kind: "archive", repo: "fixture/cdesign", ref: "main", sha: "a".repeat(40) }));
  };
  const entry = (root = install) => put(desktop, `[Desktop Entry]
Type=Application
Name=cdesign
Comment=Open the cdesign viewer
Exec="${launch}" app
Icon=${root}/ui/icon.svg
Terminal=false

[Desktop Action Restart]
Exec="${launch}" restart --open
[Desktop Action Stop]
Exec="${launch}" close --all
`);
  const launcher = (root = install, link = false) => put(launch, [
    "#!/usr/bin/env bash", 'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"',
    ...(link ? ["export CDESIGN_INSTALL_LINK=" + root] : []),
    `exec ${process.execPath} ${root}/src/cli.ts "$@"`, "",
  ].join("\n"));
  const registration = (root = install) => put(codex, JSON.stringify({
    transport: { type: "stdio", command: process.execPath, args: [join(root, "src", "cli.ts"), "mcp"] },
  }));
  mkdirSync(bin, { recursive: true });
  const mock = `#!/bin/sh
echo "$*" >> "$FAKE_MCP_LOG"
case "$2" in
  get) if test -f "$FAKE_CODEX_REG"; then cat "$FAKE_CODEX_REG"; else echo 'Server not found' >&2; exit 1; fi ;;
  remove) rm -f "$FAKE_CODEX_REG" ;;
esac
`;
  writeFileSync(join(bin, "codex"), mock, { mode: 0o755 });
  writeFileSync(join(bin, "claude"), "#!/bin/sh\necho 'No MCP server found' >&2\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(bin, "agy"), "#!/bin/sh\necho 'NAME TYPE STATUS COMMAND/URL'\n", { mode: 0o755 });
  put(join(state, "projects.json"), "[]");
  put(join(project, "design/pages/page.html"), "<p>project</p>");
  put(join(project, ".cdesign/comments.json"), "[]");
  put(join(home, ".bun/bin/bun"), "keep bun");
  const env = { ...process.env, HOME: home, USERPROFILE: home, CDESIGN_HOME: state,
    XDG_DATA_HOME: join(home, ".local/share"), PATH: `${bin}:${process.env.PATH}`,
    FAKE_MCP_LOG: mcpLog, FAKE_CODEX_REG: codex,
  };
  const run = async (args: string[], overrides: Record<string, string> = {}) => {
    const p = Bun.spawn([process.execPath, cli, "uninstall", ...args], {
      env: { ...env, ...overrides }, cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code, out, err };
  };
  cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  return { tmp, home, state, bin, install, launch, desktop, project, codex, mcpLog, put, archive, entry, launcher, registration, run };
}

test.skipIf(!linux)("script uninstall plans without mutations, stops only its daemon, removes its artifacts and is idempotent", async () => {
  const f = fixture();
  f.archive(); f.launcher(); f.entry(); f.registration();
  const daemon = Bun.spawn([process.execPath, "-e", `
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
      if (new URL(req.url).pathname === "/__cd/shutdown" && req.method === "POST") {
        setTimeout(() => process.exit(0), 10);
        return new Response("ok");
      }
      return Response.json({ pid: process.pid, port: server.port, runtimeRoot: process.argv[1] });
    } });
    console.log(server.port);
  `, f.install], { stdout: "pipe", stderr: "ignore" });
  cleanups.push(async () => { daemon.kill(); await daemon.exited; });
  const port = Number(new TextDecoder().decode((await daemon.stdout.getReader().read()).value).trim());
  expect(port).toBeGreaterThan(0);
  f.put(join(f.state, "daemon.json"), JSON.stringify({ pid: daemon.pid, port }));
  const dry = await f.run(["--dry-run", "--yes"]);
  expect(dry.code, dry.err).toBe(0);
  expect(dry.out).toContain("Uninstall plan");
  expect(daemon.exitCode).toBeNull();
  expect(existsSync(f.mcpLog)).toBe(false);
  expect((await f.run([])).err).toContain("Confirmation requires a terminal");
  expect(existsSync(f.launch)).toBe(true);
  const result = await f.run(["--yes"]);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain("Stopped the script daemon");
  expect(await daemon.exited).toBe(0);
  for (const path of [f.launch, f.install, f.desktop, f.codex]) expect(existsSync(path)).toBe(false);
  for (const path of [join(f.state, "projects.json"), join(f.project, "design/pages/page.html"),
    join(f.project, ".cdesign/comments.json"), join(f.home, ".bun/bin/bun")]) expect(existsSync(path)).toBe(true);
  expect(readFileSync(f.mcpLog, "utf8")).toContain("mcp remove cdesign");
  expect((await f.run(["--yes"])).out).toContain("No script installation found");
}, 15000);

test.skipIf(!linux)("source invocation unlinks a linked dev installation without removing checkout or foreign registrations", async () => {
  const f = fixture();
  const checkout = join(f.tmp, "checkout");
  f.put(join(checkout, "src/cli.ts"), "// checkout");
  f.put(join(checkout, "design/pages/page.html"), "<main>preserve this</main>");
  mkdirSync(dirname(f.install), { recursive: true });
  symlinkSync(checkout, f.install, "dir");
  f.launcher(f.install, true);
  f.registration(join(f.tmp, "another-installation"));
  const result = await f.run(["--yes"]);
  expect(result.code, result.err).toBe(0);
  expect(existsSync(f.install)).toBe(false);
  expect(existsSync(f.launch)).toBe(false);
  expect(existsSync(f.codex)).toBe(true);
  expect(readFileSync(join(checkout, "design/pages/page.html"), "utf8")).toContain("preserve this");
  expect(existsSync(cli)).toBe(true);
});

test.skipIf(!linux)("desktop launcher and registrations are preserved", async () => {
  const f = fixture();
  f.archive(); f.entry(); f.registration();
  f.put(f.launch, "#!/bin/sh\n# cdesign-desktop-launcher\n");
  const result = await f.run(["--yes"]);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain("Desktop installation detected");
  for (const path of [f.install, f.launch, f.desktop, f.codex]) expect(existsSync(path)).toBe(true);
  expect(existsSync(f.mcpLog)).toBe(false);
});

test.skipIf(!linux)("state collisions, an unknown directory, and symlinked parent paths are refused before mutation", async () => {
  const f = fixture();
  f.archive(); f.launcher();
  expect((await f.run(["--yes"], { CDESIGN_HOME: f.install })).err).toContain("overlaps cdesign state");
  f.put(join(f.install, "projects.json"), "[]");
  expect((await f.run(["--yes"])).err).toContain("contains cdesign state");
  const unrelated = join(f.tmp, "unrelated");
  f.put(join(unrelated, "data"), "keep");
  f.launcher(unrelated);
  expect((await f.run(["--yes"])).err).toContain("Could not prove archive ownership");
  const parent = join(f.tmp, "symlink-parent");
  symlinkSync(f.tmp, parent, "dir");
  f.launcher(join(parent, "unrelated"));
  expect((await f.run(["--yes"])).err).toContain("Parent directory resolves through a link");
  expect(lstatSync(parent).isSymbolicLink()).toBe(true);
  expect(existsSync(join(unrelated, "data"))).toBe(true);
  expect(existsSync(f.launch)).toBe(true);
  expect(existsSync(f.mcpLog)).toBe(false);
});

test.skipIf(!linux)("both project registries protect a project nested in the archive", async () => {
  const f = fixture();
  f.archive(); f.launcher();
  const nested = join(f.install, "customer-project");
  const override = join(f.tmp, "override-state");
  f.put(join(nested, "design", "page.html"), "<p>preserve project</p>");
  f.put(join(f.state, "projects.json"), JSON.stringify([nested]));
  f.put(join(override, "projects.json"), "[]");
  const dry = await f.run(["--dry-run"], { CDESIGN_HOME: override });
  expect(dry.code).toBe(1);
  expect(dry.err).toContain(nested);
  f.put(join(f.state, "projects.json"), "[]");
  f.put(join(override, "projects.json"), JSON.stringify([nested]));
  const apply = await f.run(["--yes"], { CDESIGN_HOME: override });
  expect(apply.code).toBe(1);
  expect(apply.err).toContain(nested);
  expect(existsSync(join(nested, "design", "page.html"))).toBe(true);
  expect(existsSync(f.mcpLog)).toBe(false);
});

test.skipIf(!linux || process.getuid?.() === 0)("a failed custom archive removal retains its launcher and can resume after losing internal provenance", async () => {
  const f = fixture();
  const custom = join(f.tmp, "custom-install");
  const lockedDir = join(custom, "locked");
  f.archive(custom); f.launcher(custom); f.entry(custom); f.registration(custom);
  f.put(join(lockedDir, "locked.txt"), "locked");
  chmodSync(lockedDir, 0o500);
  try {
    const failed = await f.run(["--yes"]);
    expect(failed.code, failed.out).toBe(1);
    expect(failed.err).toContain("Could not remove");
    for (const path of [f.launch, f.desktop, f.codex, custom + ".uninstall.json"]) expect(existsSync(path)).toBe(true);
    expect(existsSync(f.mcpLog)).toBe(false);
  } finally { chmodSync(lockedDir, 0o700); }
  // Exercise a retry with the same remaining root after the recursive pass removed provenance.
  rmSync(join(custom, ".install.json"), { force: true });
  rmSync(join(custom, "src"), { force: true, recursive: true });
  const resumed = await f.run(["--yes"]);
  expect(resumed.code, resumed.err).toBe(0);
  for (const path of [custom, custom + ".uninstall.json", f.launch, f.desktop, f.codex]) expect(existsSync(path)).toBe(false);
});
