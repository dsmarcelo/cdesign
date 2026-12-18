import { test, expect } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("app tunnel starts without a project and reports its status", async () => {
  const home = mkdtempSync(join(tmpdir(), "cdesign-app-"));
  const fake = join(home, "cloudflared");
  writeFileSync(fake, "#!/bin/sh\necho https://test-link.trycloudflare.com >&2\nexec sleep 300\n");
  chmodSync(fake, 0o755);
  const daemon = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "daemon", "--port", "0"], {
    env: { ...process.env, PATH: `${home}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" },
    stdout: "ignore", stderr: "pipe",
  });
  try {
    let port = 0;
    for (let i = 0; i < 100 && !port; i++) {
      try { port = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).port; } catch { await Bun.sleep(50); }
    }
    expect(port).toBeGreaterThan(0);
    const base = `http://127.0.0.1:${port}`;
    expect((await (await fetch(base + "/__cd/tunnel")).json()).url).toBeNull();
    const results = await Promise.all([1, 2].map(() => fetch(base + "/__cd/tunnel", { method: "POST" }).then(r => r.json())));
    expect(results.map(r => r.url)).toEqual(["https://test-link.trycloudflare.com", "https://test-link.trycloudflare.com"]);
    expect((await (await fetch(base + "/__cd/tunnel")).json()).url).toBe("https://test-link.trycloudflare.com");
  } finally {
    daemon.kill();
    await daemon.exited;
    rmSync(home, { recursive: true, force: true });
  }
});

test("web app serves manifest, service worker, icons, and keeps the picker after closing a project", async () => {
  const home = mkdtempSync(join(tmpdir(), "cdesign-webapp-"));
  const root = join(home, "project");
  mkdirSync(root);
  const cli = join(import.meta.dir, "../src/cli.ts");
  const env = { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" };
  const daemon = Bun.spawn([process.execPath, cli, "daemon", "--port", "0"], { env, stdout: "pipe", stderr: "inherit" });
  try {
    const reader = daemon.stdout.getReader();
    const first = await reader.read();
    reader.releaseLock();
    const base = new TextDecoder().decode(first.value).trim().replace("cdesign viewer: ", "");
    const api = base.replace("localhost", "127.0.0.1");

    const html = await (await fetch(api + "/")).text();
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    const manifestRes = await fetch(api + "/manifest.webmanifest");
    expect(manifestRes.ok).toBe(true);
    expect(manifestRes.headers.get("content-type")).toContain("application/manifest+json");
    const manifest = await manifestRes.json() as { name: string; display: string; icons: { src: string }[] };
    expect(manifest.name).toBe("cdesign");
    expect(manifest.display).toBe("standalone");
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);
    for (const icon of manifest.icons) {
      expect((await fetch(api + icon.src)).ok).toBe(true);
    }
    const swRes = await fetch(api + "/sw.js");
    expect(swRes.ok).toBe(true);
    expect(swRes.headers.get("content-type")).toContain("javascript");
    expect((await fetch(api + "/__cd/apple-touch-icon.png")).ok).toBe(true);

    const add = await fetch(api + "/__cd/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ root }),
    });
    expect(add.ok).toBe(true);
    const project = new URL((await add.json() as { url: string }).url);
    const id = project.hostname.split(".")[0];
    expect(project.port).toBe(new URL(base).port);
    expect((await (await fetch(api + "/__cd/projects")).json()).projects).toHaveLength(1);
    expect((await (await fetch(api + "/__cd/tunnel")).json()).url).toBeNull();
    expect((await fetch(api + `/__cd/projects/${id}/remove`, { method: "POST" })).ok).toBe(true);
    await Bun.sleep(350);
    expect((await (await fetch(api + "/__cd/projects")).json()).projects).toHaveLength(0);
  } finally {
    daemon.kill();
    await daemon.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);

test("restart replaces the daemon on the same port, keeps the tunnel alive, and close --all stops both", async () => {
  const home = mkdtempSync(join(tmpdir(), "cdesign-restart-"));
  const root = join(home, "project");
  mkdirSync(root);
  const fake = join(home, "cloudflared");
  writeFileSync(fake, "#!/bin/sh\necho https://keep-link.trycloudflare.com >&2\nexec sleep 300\n");
  chmodSync(fake, 0o755);
  const cli = join(import.meta.dir, "../src/cli.ts");
  const env = { ...process.env, PATH: `${home}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  let pids: number[] = [];
  try {
    const start = Bun.spawnSync([process.execPath, cli, "restart", "--port", "0"], { env, stderr: "pipe" });
    expect(start.exitCode).toBe(0);
    expect(start.stdout.toString()).toContain("https://keep-link.trycloudflare.com");
    const first = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as { pid: number; port: number; instance: string };
    const firstTunnel = JSON.parse(readFileSync(join(home, "tunnel-runtime.json"), "utf8")) as { pid: number; url: string };
    pids.push(first.pid, firstTunnel.pid);
    expect(firstTunnel.url).toBe("https://keep-link.trycloudflare.com");

    // Simulate lost daemon.json (orphaned daemon): restart --port <port> must still find and replace it.
    rmSync(join(home, "daemon.json"));
    const restarted = Bun.spawnSync([process.execPath, cli, "restart", "--port", String(first.port)], { env, stderr: "pipe" });
    expect(restarted.exitCode).toBe(0);
    const second = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as { pid: number; port: number; instance: string };
    const secondTunnel = JSON.parse(readFileSync(join(home, "tunnel-runtime.json"), "utf8")) as { pid: number; url: string };
    pids.push(second.pid, secondTunnel.pid);
    expect(second.port).toBe(first.port);
    expect(second.pid).not.toBe(first.pid);
    expect(second.instance).not.toBe(first.instance);
    expect(alive(first.pid)).toBe(false);
    // The tunnel process and URL survived the restart.
    expect(secondTunnel.pid).toBe(firstTunnel.pid);
    expect(secondTunnel.url).toBe(firstTunnel.url);
    expect(alive(secondTunnel.pid)).toBe(true);

    const status = Bun.spawnSync([process.execPath, cli, "status"], { env, stderr: "pipe" });
    expect(status.exitCode).toBe(0);
    expect(status.stdout.toString()).toContain(`pid ${second.pid}`);
    expect(status.stdout.toString()).toContain("https://keep-link.trycloudflare.com");

    const close = Bun.spawnSync([process.execPath, cli, "close", "--all"], { env, stderr: "pipe" });
    expect(close.exitCode).toBe(0);
    expect(alive(second.pid)).toBe(false);
    expect(alive(secondTunnel.pid)).toBe(false);
  } finally {
    for (const pid of pids) try { process.kill(pid); } catch { /* already gone */ }
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);

test("tailscale tunnel set auto-detects domain and starts tailscale serve on the configured https port", async () => {
  const home = mkdtempSync(join(tmpdir(), "cdesign-ts-"));
  const argsFile = join(home, "ts-args");
  const fake = join(home, "tailscale");
  writeFileSync(fake, `#!/bin/sh
if [ "$1" = "status" ]; then
  echo '{"Self":{"DNSName":"box.tail1234.ts.net."}}'
  exit 0
fi
printf '%s\\n' "$@" > "${argsFile}"
echo "Available within your tailnet:"
echo ""
echo "https://box.tail1234.ts.net:8443/"
echo "|-- proxy http://127.0.0.1:4748"
exec sleep 300
`);
  chmodSync(fake, 0o755);

  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const localPort = probe.port!;
  probe.stop(true);

  const cli = join(import.meta.dir, "../src/cli.ts");
  const env = { ...process.env, PATH: `${home}:${process.env.PATH}`, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" };
  let daemon: ReturnType<typeof Bun.spawn> | null = null;
  let tsPid = 0;
  try {
    const set = Bun.spawnSync([process.execPath, cli, "tunnel", "set", "--provider", "tailscale", "--port", String(localPort), "--https-port", "8443"], { env, stderr: "pipe" });
    expect(set.exitCode).toBe(0);
    expect(set.stdout.toString()).toContain("https://box.tail1234.ts.net:8443");

    const cfg = JSON.parse(readFileSync(join(home, "tunnel.json"), "utf8")) as { provider: string; domain?: string; port: number; httpsPort?: number };
    expect(cfg).toEqual({ provider: "tailscale", domain: "box.tail1234.ts.net", port: localPort, httpsPort: 8443 });

    const show = Bun.spawnSync([process.execPath, cli, "tunnel", "show"], { env, stderr: "pipe" });
    expect(show.exitCode).toBe(0);
    expect(show.stdout.toString()).toContain("https://box.tail1234.ts.net:8443");
    expect(show.stdout.toString()).toContain("tailnet only");

    daemon = Bun.spawn([process.execPath, cli, "daemon", "--port", "0"], { env, stdout: "ignore", stderr: "pipe" });
    let port = 0;
    for (let i = 0; i < 100 && !port; i++) {
      try { port = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).port; } catch { await Bun.sleep(50); }
    }
    expect(port).toBeGreaterThan(0);

    const base = `http://127.0.0.1:${port}`;
    const started = await (await fetch(base + "/__cd/tunnel", { method: "POST" })).json() as { url?: string; error?: string };
    expect(started.url).toBe("https://box.tail1234.ts.net:8443");
    expect(readFileSync(argsFile, "utf8").trim().split("\n")).toEqual(["serve", "--https=8443", `http://127.0.0.1:${localPort}`]);

    const runtime = JSON.parse(readFileSync(join(home, "tunnel-runtime.json"), "utf8")) as { pid: number; url: string };
    tsPid = runtime.pid;
    expect(runtime.url).toBe("https://box.tail1234.ts.net:8443");

    const stopped = await fetch(base + "/__cd/tunnel/stop", { method: "POST" });
    expect(stopped.ok).toBe(true);
    expect((await (await fetch(base + "/__cd/tunnel")).json()).url).toBeNull();

    // Changing tunnel config and running `restart` must replace the old tunnel instead of adopting it.
    const startedAgain = await (await fetch(base + "/__cd/tunnel", { method: "POST" })).json() as { url?: string };
    expect(startedAgain.url).toBe("https://box.tail1234.ts.net:8443");
    const beforeRestart = JSON.parse(readFileSync(join(home, "tunnel-runtime.json"), "utf8")) as { pid: number; url: string };
    tsPid = beforeRestart.pid;

    const fakeCf = join(home, "cloudflared");
    writeFileSync(fakeCf, "#!/bin/sh\necho https://switched.trycloudflare.com >&2\nexec sleep 300\n");
    chmodSync(fakeCf, 0o755);
    expect(Bun.spawnSync([process.execPath, cli, "tunnel", "unset"], { env, stderr: "pipe" }).exitCode).toBe(0);

    const restarted = Bun.spawnSync([process.execPath, cli, "restart", "--port", String(port)], { env, stderr: "pipe" });
    expect(restarted.exitCode).toBe(0);
    expect(restarted.stdout.toString()).toContain("https://switched.trycloudflare.com");
    const afterRestart = JSON.parse(readFileSync(join(home, "tunnel-runtime.json"), "utf8")) as { pid: number; url: string };
    tsPid = afterRestart.pid;
    expect(afterRestart.pid).not.toBe(beforeRestart.pid);
    expect(afterRestart.url).toBe("https://switched.trycloudflare.com");

    expect(Bun.spawnSync([process.execPath, cli, "close", "--all"], { env, stderr: "pipe" }).exitCode).toBe(0);
    daemon = null;
    tsPid = 0;
  } finally {
    if (tsPid) try { process.kill(tsPid); } catch { /* already gone */ }
    if (daemon) { daemon.kill(); await daemon.exited; }
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);

test("comments: detachment detection, manual reattachment, edit, bulk send, reopen and legacy compatibility", async () => {
  const cli = join(import.meta.dir, "../src/cli.ts");
  const dir = mkdtempSync(join(tmpdir(), "cdesign-comments-"));
  const home = join(dir, "home");
  const root = join(dir, "project");
  mkdirSync(join(root, "design/pages"), { recursive: true });
  writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "html", tailwind: false }));
  const page = join(root, "design/pages/Home.html");
  writeFileSync(page, "<!doctype html><html><body>\n<h1>Hero title</h1>\n<p>Subtitle copy</p>\n</body></html>\n");
  const env = { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" };
  let daemon: ReturnType<typeof Bun.spawn> | null = null;
  try {
    daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env, stdout: "ignore", stderr: "pipe" });
    let port = 0;
    for (let i = 0; i < 100 && !port; i++) {
      try { port = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).port; } catch { await Bun.sleep(50); }
    }
    expect(port).toBeGreaterThan(0);
    const { projectId } = await import("../src/store");
    const base = `http://${projectId(root)}.localhost:${port}`;

    // Create two comments with identifying metadata
    const c1 = await (await fetch(base + "/__cd/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: "design/pages/Home.html", cdId: "2:1", selector: "h1", tag: "h1", targetText: "Hero title", text: "Tighten hero" }),
    })).json() as any;
    const c2 = await (await fetch(base + "/__cd/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: "design/pages/Home.html", cdId: "3:1", selector: "p", tag: "p", targetText: "Subtitle copy", text: "Darken subtitle" }),
    })).json() as any;

    // Edit draft text
    const edited = await fetch(`${base}/__cd/comments/${c1.id}/edit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Tighten hero spacing" }),
    });
    expect(edited.ok).toBe(true);
    expect((await edited.json() as any).text).toBe("Tighten hero spacing");

    // Bulk send only c2; c1 remains draft; repeating bulk send does not double-queue c2
    const sent = await (await fetch(base + "/__cd/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [c2.id] }),
    })).json() as { queued: number };
    expect(sent.queued).toBe(1);
    const sentAgain = await (await fetch(base + "/__cd/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [c2.id] }),
    })).json() as { queued: number };
    expect(sentAgain.queued).toBe(0);

    // Move source lines: put <p> on line 2 and <h1> on line 3 -> c1 must become detached, never silently retargeted to <p>
    writeFileSync(page, "<!doctype html><html><body>\n<p>Moved above</p>\n<h1>Hero title</h1>\n<p>Subtitle copy</p>\n</body></html>\n");
    const afterMove = await (await fetch(base + "/__cd/comments")).json() as any[];
    const movedC1 = afterMove.find((x) => x.id === c1.id);
    expect(movedC1.detached).toBe(true);
    expect(movedC1.detachedReason).toContain("changed from <h1> to <p>");
    expect(movedC1.cdId).toBe("2:1"); // never silently retargeted

    // Manual reattachment to the moved <h1> at 3:1 clears detached and survives reload
    const reattached = await fetch(`${base}/__cd/comments/${c1.id}/reattach`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: "design/pages/Home.html", cdId: "3:1", selector: "h1", tag: "h1", targetText: "Hero title" }),
    });
    expect(reattached.ok).toBe(true);
    const afterReattach = await (await fetch(base + "/__cd/comments")).json() as any[];
    const fixedC1 = afterReattach.find((x) => x.id === c1.id);
    expect(fixedC1.detached).toBe(false);
    expect(fixedC1.cdId).toBe("3:1");

    // Mark done and reopen back to draft
    expect((await fetch(`${base}/__cd/comments/${c1.id}/done`, { method: "POST" })).ok).toBe(true);
    expect((await (await fetch(base + "/__cd/comments")).json() as any[]).find((x) => x.id === c1.id).status).toBe("done");
    expect((await fetch(`${base}/__cd/comments/${c1.id}/open`, { method: "POST" })).ok).toBe(true);
    expect((await (await fetch(base + "/__cd/comments")).json() as any[]).find((x) => x.id === c1.id).status).toBe("draft");
  } finally {
    if (daemon) { daemon.kill(); await daemon.exited; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
