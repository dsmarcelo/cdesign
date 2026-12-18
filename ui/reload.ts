/** Reloading previews after source edits: only the ones the change touched, keeping the last working document. */

/** Previews the change cannot have touched; null reloads everything (unknown or missed changes). */
export type Keep = ReadonlySet<string> | null;
export const RELOAD_EVENT = "cd-reload-previews";

const STALE = "__cd-stale";
const latest = new WeakMap<HTMLIFrameElement, number>();
const checks = new Map<string, Promise<string | null>>();

/** The build error a preview URL currently renders, or null. One request per URL however many frames show it. */
function buildError(url: string): Promise<string | null> {
  let check = checks.get(url);
  if (!check) {
    check = fetch(url, { cache: "no-store" }).then((r) => r.text()).then((html) => {
      if (!html.includes('<pre id="__cd-error"')) return null;
      return new DOMParser().parseFromString(html, "text/html").getElementById("__cd-error")?.textContent ?? "Build failed";
    });
    checks.set(url, check);
    const mine = check;
    void check.catch(() => {}).finally(() => { if (checks.get(url) === mine) checks.delete(url); });
  }
  return check;
}

/** A newer source revision: a check still in flight may answer for the old one. */
export const forgetChecks = () => checks.clear();

export function isCurrent(frame: HTMLIFrameElement, keep: Keep): boolean {
  if (!keep) return false;
  try {
    const path = frame.contentWindow!.location.pathname, doc = frame.contentDocument!;
    // A prototype that embeds other pages is not covered by its own dependencies.
    return path.startsWith("/p/") && keep.has(decodeURIComponent(path.slice(3))) && !doc.querySelector(`#${STALE}, #__cd-error, iframe`);
  } catch {
    return false;
  }
}

function showStale(doc: Document, error: string) {
  let note = doc.getElementById(STALE);
  if (!note) {
    note = doc.body.appendChild(doc.createElement("div"));
    note.id = STALE;
    note.style.cssText = "all:initial;position:fixed;left:0;right:0;bottom:0;z-index:2147483646;max-height:40%;overflow:hidden;padding:8px 12px;background:#b91c1c;color:#fff;font:12px/1.4 monospace;white-space:pre-wrap;pointer-events:none";
  }
  note.textContent = "Build failed. Showing the last working preview.\n" + error;
}

/** Reloads one preview in place, keeping its URL state and scroll position. A broken build keeps the document. */
export async function reloadPreview(frame: HTMLIFrameElement): Promise<void> {
  const turn = (latest.get(frame) ?? 0) + 1;
  latest.set(frame, turn);
  try {
    const win = frame.contentWindow!, href = win.location.href;
    if (href === "about:blank") { frame.src = frame.src; return; }
    const doc = frame.contentDocument!;
    if (doc.body?.childElementCount && !doc.getElementById("__cd-error")) {
      const error = await buildError(href.split("#")[0]);
      // A newer change or a navigation took over while the build was checked.
      if (latest.get(frame) !== turn || frame.contentDocument !== doc) return;
      if (error !== null) return showStale(doc, error);
    }
    const x = win.scrollX, y = win.scrollY;
    if (x || y) frame.addEventListener("load", () => restoreScroll(frame, x, y), { once: true });
    win.location.reload();
  } catch { /* cross-origin or removed frame, or the daemon is away: resync reloads everything */ }
}

/** React content mounts after load, so scroll can only be restored once the preview says it is ready. */
function restoreScroll(frame: HTMLIFrameElement, x: number, y: number, tries = 100) {
  const win = frame.contentWindow as (Window & { __cdReady?: boolean }) | null;
  if (!win) return;
  if (win.__cdReady === false && tries > 0) return void setTimeout(() => restoreScroll(frame, x, y, tries - 1), 30);
  requestAnimationFrame(() => win.scrollTo(x, y));
}

/** Stale frames on screen go first; offscreen ones wait for them (or two seconds) so they do not compete. */
export function reloadStale(frames: Iterable<HTMLIFrameElement>, keep: Keep) {
  const shown: HTMLIFrameElement[] = [], hidden: HTMLIFrameElement[] = [];
  for (const frame of frames) {
    if (isCurrent(frame, keep)) continue;
    const r = frame.getBoundingClientRect();
    (r.width && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth ? shown : hidden).push(frame);
  }
  const loaded = shown.map((frame) => new Promise<void>((done) => {
    frame.addEventListener("load", () => done(), { once: true });
    void reloadPreview(frame);
  }));
  const rest = () => hidden.forEach((frame) => void reloadPreview(frame));
  if (!loaded.length) return rest();
  void Promise.race([Promise.all(loaded), new Promise((done) => setTimeout(done, 2000))]).then(rest);
}
