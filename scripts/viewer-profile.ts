/**
 * Opt-in work counter for the canvas at 5/25/75 frames, React and HTML: preview navigations, builds and requests for
 * one leaf-page edit, a shared-component edit, idle polling (visible and hidden), and listeners/heap across repeated
 * flow switches. Counts, so unlike scripts/viewer-baseline.ts it does not depend much on machine load.
 *
 *   bun scripts/viewer-profile.ts [--sizes 5,25,75] [--modes react,html] [--out FILE]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { chromePath, launchBrowser, makeFixture, MISSING_CHROME, startDaemon, until } from "../tests/viewer-harness";

const argv = process.argv.slice(2);
const opt = (n: string, d: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const sizes = opt("--sizes", "5,25,75").split(",").map(Number);
const modes = opt("--modes", "react,html").split(",") as ("react" | "html")[];
const out = resolve(opt("--out", join("build", "viewer-profile.json")));
const chrome = chromePath();
if (!chrome) { console.error(MISSING_CHROME); process.exit(2); }

const results: Record<string, unknown>[] = [];
for (const mode of modes) for (const n of sizes) {
  const f = makeFixture({ mode, frames: n });
  const d = await startDaemon(f);
  const b = await launchBrowser(chrome, f.profile);
  try {
    let paths: string[] = [], last = Date.now();
    b.on((method, p) => {
      if (method !== "Network.requestWillBeSent") return;
      const url = new URL(p.request.url, d.base);
      if (url.pathname !== "/__cd/chat/context") last = Date.now();
      paths.push(url.pathname);
    });
    await b.cmd("Network.enable");
    await b.cmd("Performance.enable");
    await b.viewport(1280, 900, false);
    const loaded = `[...document.querySelectorAll('.cv-canvas .frame iframe')].length === ${n} && [...document.querySelectorAll('.cv-canvas .frame iframe')].every(i => i.contentDocument?.readyState === 'complete' && i.contentDocument.body?.childElementCount > 0 && i.contentWindow.__cdReady !== false)`;
    await b.open(`${d.base}/#flow:main`, loaded, 120000);
    const quiet = async () => { last = Date.now(); await until(async () => Date.now() - last > 3000 && (await b.ev(loaded)), 180000, "quiet"); };
    await quiet();

    const edit = async (file: string, from: RegExp, to: string) => {
      paths = [];
      await b.ev(`for (const i of document.querySelectorAll('.cv-canvas .frame iframe')) i.contentWindow.__kept = true`);
      const path = join(f.root, file), t = Date.now();
      writeFileSync(path, readFileSync(path, "utf8").replace(from, to));
      await until(() => paths.length > 0, 30000, "reload");
      await quiet();
      return {
        settledMs: last - t,
        navigations: await b.ev(`[...document.querySelectorAll('.cv-canvas .frame iframe')].filter(i => !i.contentWindow.__kept).length`),
        requests: paths.length,
        builds: new Set(paths.filter((p) => p.startsWith("/__cd/react/") && p.endsWith("/page.js"))).size,
      };
    };
    const leaf = mode === "react"
      ? await edit("design/pages/List.tsx", /<ul[^>]*>/, '<ul data-rev="1">')
      : await edit("design/list.html", /<ul[^>]*>/, '<ul data-rev="1">');
    const shared = mode === "react" ? await edit("design/components/Badge.tsx", /background:"#eef"/, 'background:"#fee"') : null;

    const idle = async (hidden: boolean) => {
      await b.ev(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden} })`);
      paths = [];
      await Bun.sleep(12000);
      const by: Record<string, number> = {};
      for (const p of paths) by[p] = (by[p] ?? 0) + 1;
      return by;
    };
    const idleVisible = await idle(false), idleHidden = await idle(true);
    await idle(false);

    const metrics = async () => {
      await b.cmd("HeapProfiler.collectGarbage");
      const m = Object.fromEntries(((await b.cmd("Performance.getMetrics")).metrics as { name: string; value: number }[]).map((x) => [x.name, x.value]));
      return { listeners: m.JSEventListeners, documents: m.Documents, nodes: m.Nodes, heapMB: Math.round(m.JSHeapUsedSize / 2 ** 20) };
    };
    const switches = async (times: number) => {
      for (let i = 0; i < times; i++) {
        await b.ev("location.hash = '#flow:empty'");
        await until(() => b.ev("document.querySelectorAll('.cv-canvas .frame').length === 0"), 30000, "empty flow");
        await b.ev("location.hash = '#flow:main'");
        await until(() => b.ev(loaded), 120000, "frames");
      }
      await quiet();
      return metrics();
    };
    const after2 = await switches(2), after8 = await switches(6);
    results.push({ mode, frames: n, leaf, shared, idle12s: { visible: idleVisible, hidden: idleHidden }, flowSwitches: { after2, after8 } });
    console.log(JSON.stringify(results.at(-1)));
  } finally { b.close(); await d.stop(); f.cleanup(); }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(results, null, 2) + "\n");
}
