import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginReviewCapture, type ReviewBuilds } from "../src/review-capture";
import { sharedChrome } from "../src/shot";

/** What the captures of one review share: page builds and one Chrome. */

const chrome = process.env.CDESIGN_CHROME ?? Bun.which("google-chrome") ?? Bun.which("chromium");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

test("captures of one review reuse a page build only while its inputs are unchanged, and each records them", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "cdesign-builds-")));
  roots.push(root);
  const file = join(root, "design/a.tsx"), builds: ReviewBuilds = new Map();
  fs.mkdirSync(join(root, "design"));
  fs.writeFileSync(file, "one");
  let runs = 0;
  const once = async (shared?: ReviewBuilds) => {
    const { capture, close } = beginReviewCapture(root, undefined, undefined, undefined, shared);
    try {
      const bundle = await capture.build("design/a.tsx", async (read) => { runs++; return { html: read(file)!.toString(), assets: new Map() }; });
      return { html: bundle.html, inputs: capture.inputs };
    } finally { close(); }
  };
  const first = await once(builds), second = await once(builds);
  expect(runs).toBe(1);
  expect(second).toEqual(first);
  expect([...second.inputs.keys()]).toEqual(["design/a.tsx"]);
  fs.writeFileSync(file, "two");
  const third = await once(builds);
  expect([third.html, runs]).toEqual(["two", 2]);
  expect(third.inputs).not.toEqual(first.inputs);
  await once();
  expect(runs).toBe(3); // no sharing outside a review
});

test("a failed build is not reused", async () => {
  const builds: ReviewBuilds = new Map(), root = tmpdir();
  const { capture, close } = beginReviewCapture(root, undefined, undefined, undefined, builds);
  try {
    await expect(capture.build("a.tsx", async () => { throw new Error("broken"); })).rejects.toThrow("broken");
    expect((await capture.build("a.tsx", async () => ({ html: "fixed", assets: new Map() }))).html).toBe("fixed");
  } finally { close(); }
});

test.skipIf(!chrome)("a shared Chrome keeps captures apart, times out one at a time, restarts after a crash and cleans up", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => new Response(new URL(r.url).pathname === "/hang"
    ? "<script>window.__cdReady = false</script>"
    : "<main></main><script>document.querySelector('main').textContent = localStorage.getItem('seen') ?? 'fresh'; localStorage.setItem('seen', 'leaked')</script>", { headers: { "content-type": "text/html" } }) });
  const profiles = () => fs.readdirSync(tmpdir()).filter((f) => f.startsWith("cdesign-chrome-"));
  const before = new Set(profiles()), seen = new Set<string>();
  const watch = setInterval(() => profiles().forEach((p) => before.has(p) || seen.add(p)), 20);
  const main = () => Bun.spawnSync(["ps", "-eo", "pid,args"]).stdout.toString().split("\n")
    .filter((line) => [...seen].some((p) => line.includes(p)) && !line.includes("--type=")).map((line) => parseInt(line));
  const shared = sharedChrome(3);
  const shoot = (path = "/", deadline = 20_000) => shared.shoot({ url: `http://127.0.0.1:${server.port}${path}`, width: 400, format: "png", maxEdge: 800, maxHeight: 0, y: 0, stateCheck: true, deadline });
  try {
    const texts = async (n: number) => (await Promise.all(Array.from({ length: n }, () => shoot()))).map((s) => s.dom!.includes("<main>fresh</main>"));
    expect(await texts(5)).toEqual(Array(5).fill(true));
    const [late, fine] = await Promise.allSettled([shoot("/hang", 1_500), shoot()]);
    expect(String((late as PromiseRejectedResult).reason)).toContain("did not finish within 2s");
    expect(fine.status).toBe("fulfilled");
    const pids = main();
    expect(pids).toHaveLength(1); // all of the above in one Chrome
    process.kill(pids[0], "SIGKILL");
    await Bun.sleep(300);
    expect(await texts(1)).toEqual([true]);
    await shared.close();
    await expect(shoot()).rejects.toThrow("stopped");
    expect(main()).toEqual([]);
    expect(profiles().filter((p) => seen.has(p))).toEqual([]);
  } finally { clearInterval(watch); await shared.close(); server.stop(true); }
}, 60_000);

test.skipIf(!chrome)("a process that exits mid-capture takes its Chrome and profile with it", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "cdesign-exit-"));
  roots.push(dir);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { asked.resolve(); return new Response("<script>window.__cdReady = false</script>", { headers: { "content-type": "text/html" } }); } });
  const asked = Promise.withResolvers<void>();
  const script = `import { screenshot } from ${JSON.stringify(join(import.meta.dir, "../src/shot.ts"))};
    process.on("SIGTERM", () => process.exit(0));
    await screenshot({ url: "http://127.0.0.1:${server.port}/", width: 400, format: "png", maxEdge: 800, maxHeight: 0, y: 0 });`;
  const proc = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, TMPDIR: dir }, stdout: "ignore", stderr: "inherit" });
  const chromes = () => Bun.spawnSync(["ps", "-eo", "args"]).stdout.toString().split("\n").filter((line) => line.includes(dir + "/cdesign-chrome-"));
  try {
    await asked.promise;
    expect(chromes().length).toBeGreaterThan(0);
    proc.kill("SIGTERM");
    await proc.exited;
    await Bun.sleep(300);
    expect(chromes()).toEqual([]);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith("cdesign-chrome-"))).toEqual([]);
  } finally { proc.kill("SIGKILL"); server.stop(true); }
}, 30_000);
