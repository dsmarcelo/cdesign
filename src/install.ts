import { join } from "node:path";

const NAME = "cdesign";
const CLI = join(import.meta.dir, "cli.ts");
// The desktop app registers its stable launcher: the packaged bun/cli.ts paths move with every AppImage mount.
const CMD = process.env.CDESIGN_LAUNCHER ? [process.env.CDESIGN_LAUNCHER, "mcp"] : [process.execPath, CLI, "mcp"];

const run = (args: string[]) => {
  const p = Bun.spawnSync(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { ok: p.exitCode === 0, out: p.stdout.toString() + p.stderr.toString() };
};

type Agent = { bin: string; add: () => string[]; remove: () => string[]; prep?: () => string[] };

const AGENTS: Record<string, Agent> = {
  claude: {
    bin: "claude",
    add: () => ["claude", "mcp", "add", "--scope", "user", NAME, "--", ...CMD],
    remove: () => ["claude", "mcp", "remove", "--scope", "user", NAME],
  },
  codex: {
    bin: "codex",
    add: () => ["codex", "mcp", "add", NAME, "--", ...CMD],
    remove: () => ["codex", "mcp", "remove", NAME],
  },
  agy: {
    bin: "agy",
    add: () => ["agy", "mcp", "add", NAME, ...CMD],
    remove: () => ["agy", "mcp", "remove", NAME],
  },
};

export function installMcp(remove: boolean, targets: string[]): number {
  const names = !targets.length || targets.includes("all") ? Object.keys(AGENTS) : targets;
  const unknown = names.filter((n) => !AGENTS[n]);
  if (unknown.length) { console.error(`unknown agent: ${unknown.join(", ")} (claude, codex, agy, all)`); return 1; }
  const explicit = targets.length > 0 && !targets.includes("all");
  let code = 0, done = 0;
  for (const n of names) {
    const a = AGENTS[n];
    if (!Bun.which(a.bin)) {
      if (explicit) { console.error(`${n}: '${a.bin}' not found on PATH`); code = 1; } else console.log(`${n}: not installed, skipped`);
      continue;
    }
    if (!remove) run(a.remove()); // replace any stale registration (e.g. a different path)
    const r = run(remove ? a.remove() : a.add());
    if (r.ok) { console.log(`${n}: ${remove ? "removed" : "registered"}`); done++; }
    else if (remove) console.log(`${n}: not registered`);
    else { console.error(`${n}: failed\n${r.out.trim()}`); code = 1; }
  }
  if (!remove && !done && !code) console.log("no supported agent found (claude, codex, agy)");
  return code;
}

/** An uninstall must inspect the registration before using name-based removal. */
export function uninstallOwnedMcp(cliPaths: string[]) {
  const samePath = (a: string, b: string) => process.platform === "win32"
    ? a.replaceAll("\\", "/").toLowerCase() === b.replaceAll("\\", "/").toLowerCase() : a === b;
  const matches = (command: string, args: string[]) => /(?:^|[\\/])bun(?:\.exe)?$/i.test(command) &&
    args.length === 2 && args[1] === "mcp" && cliPaths.some((path) => samePath(args[0], path));
  let code = 0;
  for (const [name, agent] of Object.entries(AGENTS)) {
    if (!Bun.which(agent.bin)) continue;
    try {
      const result = run(name === "codex" ? ["codex", "mcp", "get", NAME, "--json"]
        : name === "claude" ? ["claude", "mcp", "get", NAME] : ["agy", "mcp", "list"]);
      if (!result.ok) {
        if (/not found|no (?:mcp )?server|not registered|does not exist/i.test(result.out)) continue;
        throw new Error("could not inspect registration");
      }
      let owned = false;
      if (name === "codex") {
        const { transport } = JSON.parse(result.out);
        owned = transport?.type === "stdio" && typeof transport.command === "string" &&
          Array.isArray(transport.args) && matches(transport.command, transport.args);
      } else if (name === "agy") {
        const entry = result.out.match(/^cdesign\s+stdio\s+\S+\s+(.+)$/m)?.[1]?.trim();
        if (!entry) continue;
        owned = cliPaths.some((path) => {
          const suffix = " " + path + " mcp";
          return entry.endsWith(suffix) && matches(entry.slice(0, -suffix.length), [path, "mcp"]);
        });
      } else {
        const command = result.out.match(/^\s*Command: (.+)$/m)?.[1];
        const args = result.out.match(/^\s*Args: (.+) mcp$/m)?.[1];
        owned = /^\s*Scope: User config\b/im.test(result.out) && !!command && !!args && matches(command.trim(), [args.trim(), "mcp"]);
      }
      if (!owned) {
        console.log(`${name}: kept registration (different or unrecognized command)`);
        continue;
      }
      if (!run(agent.remove()).ok) throw new Error("could not remove registration");
      console.log(`${name}: removed cdesign registration`);
    } catch (e) {
      console.error(`${name}: ${(e as Error).message}`);
      code = 1;
    }
  }
  return code;
}
