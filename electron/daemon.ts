import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_PORT = 4747;

export interface DaemonHealth {
  pid: number;
  port: number;
  busy?: boolean;
}

export interface DaemonDeps {
  homeDir: string;
  preferredPort: number;
  /** Health of the daemon answering on `port`, or null when nothing (or no daemon) does. */
  probe: (port: number) => Promise<DaemonHealth | null>;
  /** Starts a daemon this app owns. */
  spawn: () => ChildProcess;
  shutdown: (port: number) => Promise<void>;
  timeoutMs?: number;
}

export interface DaemonHandle {
  port: number;
  /** True when this app spawned the daemon; only then does quitting stop it. */
  owned: boolean;
  stop: () => Promise<void>;
}

function recordedPort(homeDir: string): number | null {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")) as { port?: unknown };
    return Number.isInteger(info.port) && (info.port as number) > 0 ? (info.port as number) : null;
  } catch {
    return null;
  }
}

/** Attaches to a running daemon (a CLI-started one or `bun run dev`), otherwise spawns and owns one. */
export async function startDaemon(deps: DaemonDeps): Promise<DaemonHandle> {
  for (const port of [recordedPort(deps.homeDir), deps.preferredPort]) {
    if (port && (await deps.probe(port))) return { port, owned: false, stop: async () => {} };
  }

  const child = deps.spawn();
  let exited = false;
  // A missing runtime only emits "error"; unhandled, that would take the app down instead of offering a retry.
  for (const event of ["exit", "error"]) {
    child.once(event, () => {
      exited = true;
    });
  }
  const deadline = Date.now() + (deps.timeoutMs ?? 20_000);
  while (Date.now() < deadline && !exited) {
    const port = recordedPort(deps.homeDir);
    const health = port ? await deps.probe(port) : null;
    if (health && health.pid === child.pid) {
      return {
        port: health.port,
        owned: true,
        stop: async () => {
          await deps.shutdown(health.port).catch(() => {});
          await waitForExit(child, 3000);
          if (child.exitCode === null && child.signalCode === null) child.kill();
        },
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!exited) child.kill();
  throw new Error("The cdesign daemon did not start (see daemon.log in the cdesign home folder).");
}

/** The current daemon while it answers; otherwise attaches or spawns again. */
export async function ensureDaemon(current: DaemonHandle | null, deps: DaemonDeps): Promise<DaemonHandle> {
  if (current && (await deps.probe(current.port))) return current;
  return startDaemon(deps);
}

function waitForExit(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function probeDaemon(port: number): Promise<DaemonHealth | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/__cd/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const health = (await res.json()) as Partial<DaemonHealth> & { ok?: boolean };
    return health.ok && Number.isInteger(health.pid) ? { pid: health.pid!, port: health.port ?? port, busy: health.busy } : null;
  } catch {
    return null;
  }
}

/** Only an explicit `busy: false` makes it safe for the updater to restart. */
export async function daemonBusy(probe: DaemonDeps["probe"], port: number): Promise<boolean | "unknown"> {
  try {
    const busy = (await probe(port))?.busy;
    return typeof busy === "boolean" ? busy : "unknown";
  } catch {
    return "unknown";
  }
}

export async function shutdownDaemon(port: number): Promise<void> {
  await fetch(`http://127.0.0.1:${port}/__cd/shutdown?force=1`, { method: "POST", signal: AbortSignal.timeout(2000) });
}

/** Spawns `bun cli.ts daemon` tied to this process: no idle exit, and it stops when the app dies. */
export function spawnSidecar(opts: { bun: string; cli: string; resources: string; homeDir: string; port?: number; env?: NodeJS.ProcessEnv }): ChildProcess {
  fs.mkdirSync(opts.homeDir, { recursive: true });
  const logFile = path.join(opts.homeDir, "daemon.log");
  // A restart or retry must not erase the log that explains why it was needed.
  if (fs.existsSync(logFile)) fs.renameSync(logFile, `${logFile}.1`);
  const log = fs.openSync(logFile, "w");
  try {
    return spawn(opts.bun, [opts.cli, "daemon", ...(opts.port === undefined ? [] : ["--port", String(opts.port)])], {
      stdio: ["ignore", log, log],
      windowsHide: true,
      env: {
        ...process.env,
        ...opts.env,
        CDESIGN_RESOURCES: opts.resources,
        CDESIGN_IDLE_SECONDS: "0",
        CDESIGN_OWNER_PID: String(process.pid),
      },
    });
  } finally {
    fs.closeSync(log);
  }
}
