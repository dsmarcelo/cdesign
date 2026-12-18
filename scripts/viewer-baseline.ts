/**
 * Opt-in viewer baseline: deterministic screenshots of fixed checkpoints at 390/768/998/1280 CSS px, geometry
 * (overflow) findings, and timings for cold open, warm switch, selection, source reload, pan and repeated navigation
 * at 5/25/75 frames (150 with --stress). Never part of `bun test`: timings are machine-dependent, so they are recorded,
 * not asserted. Usage and review workflow: docs/viewer-baseline.md.
 *
 *   bun scripts/viewer-baseline.ts [--out DIR] [--sizes 5,25,75] [--stress] [--runs N] [--no-shots]
 */
import { cpus, totalmem, platform, release, arch } from "node:os";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromePath, launchBrowser, makeFixture, MISSING_CHROME, OVERFLOW_PROBE, startDaemon, until, type Browser } from "../tests/viewer-harness";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
const opt = (n: string, d: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const out = resolve(opt("--out", join("build", "viewer-baseline", stamp)));
const sizes = opt("--sizes", "5,25,75").split(",").map(Number).concat(flag("--stress") ? [150] : []);
const runs = Number(opt("--runs", "3"));
const WIDTHS = [390, 768, 998, 1280];
const HEIGHT = 844;

const chrome = chromePath();
if (!chrome) { console.error(MISSING_CHROME); process.exit(2); }

type Checkpoint = { name: string; hash: string; ready: string; prepare?: (b: Browser) => Promise<void>; mode?: "react" | "html" };
const frames = "document.querySelectorAll('.cv-canvas .frame').length";
/** Phones replace the canvas route with the flow's first screen, so "ready" differs by width. */
const flowShown = `(innerWidth <= 700 ? location.hash.startsWith('#design/') && !!document.querySelector('#fr')?.contentDocument?.body?.childElementCount : ${frames} > 0)`;
const CHECKPOINTS: Checkpoint[] = [
  { name: "canvas", hash: "#flow:main", ready: flowShown },
  { name: "canvas-empty", hash: "#flow:empty", ready: "!!document.querySelector('.cv-viewport')" },
  { name: "page", hash: "#design/pages/Home.tsx", ready: "!!document.querySelector('#fr')?.contentDocument?.querySelector('#cta')", mode: "react" },
  { name: "page-state", hash: "#design/pages/Home.tsx#dialog", ready: "!!document.querySelector('#fr')?.contentDocument?.querySelector('#dlg')", mode: "react" },
  { name: "page", hash: "#design/index.html", ready: "!!document.querySelector('#fr')?.contentDocument?.querySelector('#cta')", mode: "html" },
  { name: "chat", hash: "#flow:main", ready: "!!document.querySelector('#chat textarea')" },
  { name: "components", hash: "#components", ready: "document.querySelectorAll('#cmp iframe').length > 0", mode: "react" },
  { name: "project-menu", hash: "#flow:main", ready: flowShown, prepare: async (b) => { await b.ev("document.querySelector('#project-tools')?.showPopover?.()"); } },
  { name: "share-dialog", hash: "#flow:main", ready: flowShown, prepare: async (b) => { await b.ev("document.querySelector('#project-tools')?.showPopover?.(); document.querySelector('#share')?.click()"); await Bun.sleep(150); } },
  { name: "error", hash: "#design/pages/Broken.tsx", ready: "!!document.querySelector('#fr')?.contentDocument?.body?.textContent?.trim()", mode: "react" },
];

const report: any = {
  createdAt: new Date().toISOString(),
  machine: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model, cores: cpus().length, memGB: Math.round(totalmem() / 2 ** 30) },
  bun: Bun.version,
  browser: "",
  captures: [] as any[],
  timings: [] as any[],
  failures: [] as any[],
};
mkdirSync(join(out, "shots"), { recursive: true });

/** Rewritten after every sample, so a killed or wedged run still leaves what it measured. */
const save = () => writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const now = (b: Browser) => b.ev("performance.now()") as Promise<number>;

async function captures(mode: "react" | "html") {
  const f = makeFixture({ mode, frames: 5, comments: true, agent: true });
  if (mode === "react") writeFileSync(join(f.root, "design/pages/Broken.tsx"), "export default function Broken(){ return <main>{oops(</main> }");
  const d = await startDaemon(f);
  const b = await launchBrowser(chrome!, f.profile);
  report.browser = b.version;
  try {
    for (const cp of CHECKPOINTS.filter((c) => !c.mode || c.mode === mode)) {
      for (const w of WIDTHS) {
        await b.viewport(w, HEIGHT);
        await b.open(`${d.base}/${cp.hash}`, cp.ready).catch(async (e) => {
          const state = await b.ev("JSON.stringify({ href: location.href, text: document.body?.innerText.slice(0, 200), tabs: document.querySelector('.tabs')?.textContent })").catch(String);
          throw new Error(`${mode}/${cp.name}@${w}: ${e.message}\n${state}\n${b.consoleErrors.slice(-3).join("\n")}`);
        });
        await cp.prepare?.(b);
        await b.stabilize();
        await Bun.sleep(200); // let iframes paint after layout settles
        const issues = await b.ev(OVERFLOW_PROBE);
        const file = `shots/${mode}-${cp.name}-${w}.png`;
        if (!flag("--no-shots")) writeFileSync(join(out, file), await b.screenshot());
        report.captures.push({ mode, checkpoint: cp.name, width: w, file, overflow: issues });
        save();
        console.log(`${mode}/${cp.name}@${w}: ${issues.length ? issues.length + " overflow finding(s)" : "ok"}`);
      }
    }
    report.consoleErrors = (report.consoleErrors ?? []).concat(b.consoleErrors.map((e) => `${mode}: ${e}`));
  } finally { b.close(); await d.stop(); f.cleanup(); }
}

async function timings(n: number) {
  const allLoaded = `[...document.querySelectorAll('.cv-canvas .frame iframe')].length === ${n} && [...document.querySelectorAll('.cv-canvas .frame iframe')].every(i => i.contentDocument?.readyState === 'complete' && i.contentDocument.body?.childElementCount > 0)`;
  const row: Record<string, number[]> = { coldOpen: [], warmSwitch: [], selection: [], sourceReload: [], pan: [], repeatedNav: [] };
  for (let r = 0; r < runs; r++) {
    // Each run gets its own project, daemon and profile, so picks and history never leak into the next sample.
    const f = makeFixture({ mode: "react", frames: n });
    const d = await startDaemon(f);
    const b = await launchBrowser(chrome!, f.profile);
    report.browser = b.version;
    try {
      await b.viewport(1280, 900, false);
      /** A failed metric is recorded (and fails the process) without losing the others; the next one starts from a fresh canvas. */
      let dirty = false, dead = false;
      const measure = async (metric: string, fn: () => Promise<number>) => {
        if (dead) return;
        try {
          if (dirty) {
            dirty = false;
            await b.open(`${d.base}/#flow:main`, allLoaded, 30000).catch((e) => { dead = true; throw new Error(`recovery failed, rest of run ${r} skipped: ${e.message}`); });
          }
          row[metric].push(await fn());
        } catch (e: any) {
          dirty = true;
          const state = await b.ev(`JSON.stringify({ hash: location.hash, frames: ${frames}, f2: document.querySelector('.frame[data-frame=f2] iframe')?.contentWindow?.location.pathname, body: document.querySelector('.frame[data-frame=f2] iframe')?.contentDocument?.body?.innerHTML.slice(0, 200) })`).catch(String);
          report.failures.push({ frames: n, run: r, metric, error: e.message, state });
          process.exitCode = 1;
          console.error(`FAILED ${metric} @${n} frames, run ${r}: ${e.message} ${state}`);
          save();
        }
      };
      const elapsed = async (fn: () => Promise<unknown>) => { const t = Date.now(); await fn(); return Date.now() - t; };

      await measure("coldOpen", () => elapsed(() => b.open(`${d.base}/#flow:main`, allLoaded, 120000)));

      await measure("warmSwitch", () => elapsed(async () => {
        await b.ev("location.hash = '#flow:empty'");
        await until(() => b.ev(`${frames} === 0`), 15000, "empty flow");
        await b.ev("location.hash = '#flow:main'");
        await until(() => b.ev(allLoaded), 120000, "frames");
      }));

      await measure("selection", async () => {
        const selected = "!!document.querySelector('.frame[data-frame=f1].sel')";
        // Escape clears restored picks. Space, not Enter: the canvas's global Enter also opens an already selected frame.
        await b.ev("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))");
        await until(async () => !(await b.ev(selected)), 15000, "cleared picks");
        const t0 = await now(b);
        await b.ev("document.querySelector('.frame[data-frame=f1] .frame-name').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }))");
        await until(() => b.ev(selected), 15000, "selection");
        const ms = (await now(b)) - t0;
        await b.ev("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))");
        await until(async () => !(await b.ev(selected)), 15000, "deselect");
        if ((await b.ev("location.hash")) !== "#flow:main") throw new Error("selection left the canvas");
        return ms;
      });

      await measure("sourceReload", () => elapsed(async () => {
        const list = join(f.root, "design/pages/List.tsx"); // frame f2
        writeFileSync(list, readFileSync(list, "utf8").replace(/<ul[^>]*>/, `<ul data-rev="${r}">`));
        await until(() => b.ev(`!!document.querySelector('.frame[data-frame=f2] iframe')?.contentDocument?.querySelector('[data-rev="${r}"]')`), 30000, "source reload");
      }));

      await measure("pan", () => b.ev(`(async () => {
        const v = document.querySelector('.cv-viewport'), r = v.getBoundingClientRect(), t0 = performance.now();
        for (let i = 0; i < 60; i++) { v.dispatchEvent(new WheelEvent('wheel', { deltaX: 12, deltaY: 8, clientX: r.left + 200, clientY: r.top + 200, bubbles: true, cancelable: true })); await new Promise(q => requestAnimationFrame(q)); }
        return performance.now() - t0;
      })()`));

      await measure("repeatedNav", () => elapsed(async () => {
        for (let i = 0; i < 5; i++) {
          // The frame's Open button, not a bare hash change: see "Known behaviour" in docs/viewer-baseline.md.
          await b.ev("document.querySelector('.frame[data-frame=f0] .frame-acts button[aria-label^=Open]').click()");
          await until(() => b.ev("!!document.querySelector('#fr')?.contentDocument?.querySelector('#cta')"), 30000, "page view");
          // The canvas by hash, not history.back(): see "Known behaviour".
          await b.ev("location.hash = '#flow:main'");
          await until(() => b.ev(`${frames} === ${n}`), 30000, "canvas");
        }
      }));
    } finally { b.close(); await d.stop(); f.cleanup(); }
  }
    const summary = Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v.length ? { median: Math.round(median(v)), runs: v.map(Math.round) } : null]));
    report.timings.push({ frames: n, ms: summary });
    console.log(`timings @${n} frames:`, Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, v?.median ?? "FAILED"])));
}

try {
  if (!flag("--no-captures")) { await captures("react"); await captures("html"); }
  for (const n of sizes) await timings(n);
} finally {
  save();
}
console.log(`\nbaseline written to ${out}/report.json (${report.browser})`);
