import fs from "node:fs";
import path from "node:path";

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState {
  bounds: Bounds;
  maximized: boolean;
  url: string;
}

const file = (homeDir: string) => path.join(homeDir, "window.json");

export function loadWindowState(homeDir: string): WindowState | null {
  try {
    const s = JSON.parse(fs.readFileSync(file(homeDir), "utf8")) as Partial<WindowState>;
    const b = s.bounds;
    if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite) || b.width <= 0 || b.height <= 0) return null;
    return { bounds: b, maximized: s.maximized === true, url: typeof s.url === "string" ? s.url : "" };
  } catch {
    return null;
  }
}

/** Best effort: losing the saved window position must never break closing or quitting. */
export function saveWindowState(homeDir: string, state: WindowState): void {
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(file(homeDir), JSON.stringify(state));
  } catch {}
}

const overlap = (a: Bounds, b: Bounds) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

/**
 * Fits saved bounds inside the display they overlap most, so a window saved on a monitor that is gone
 * (or larger) stays reachable. `areas` are work areas, primary first.
 */
export function clampBounds(saved: Bounds, areas: Bounds[]): Bounds {
  const best = areas.reduce((a, b) => (overlap(saved, b) > overlap(saved, a) ? b : a), areas[0]!);
  const width = Math.min(saved.width, best.width);
  const height = Math.min(saved.height, best.height);
  if (!overlap(saved, best)) {
    return { width, height, x: best.x + Math.round((best.width - width) / 2), y: best.y + Math.round((best.height - height) / 2) };
  }
  const within = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);
  return { width, height, x: within(saved.x, best.x, best.x + best.width - width), y: within(saved.y, best.y, best.y + best.height - height) };
}

/**
 * The saved page on the daemon's current port. A project that is no longer listed (moved, removed) yields
 * the picker, which offers to locate or forget it.
 */
export function restoreUrl(saved: string, projects: { url: string }[], origin: string): string {
  try {
    const last = new URL(saved);
    for (const p of projects) {
      const current = new URL(p.url);
      if (current.hostname === last.hostname) return current.origin + last.pathname + last.search + last.hash;
    }
  } catch {}
  return origin;
}
