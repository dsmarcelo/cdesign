export type Rect = { id: string; x: number; y: number; w: number; h: number };
export type LayoutResult<T extends Rect> = { ok: true; frames: T[] } | { ok: false; reason: string };
export type AlignMode = "left" | "center" | "right" | "top" | "middle" | "bottom";
export type DistributeAxis = "horizontal" | "vertical";
export type SnapGuide = { axis: "x" | "y"; pos: number; from: number; to: number };

const MIN_DIM = 200;
const MAX_DIM = 4000;
const clampDim = (n: number) => Math.round(Math.max(MIN_DIM, Math.min(MAX_DIM, n)));

function overlap(a: Rect, b: Rect) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Legacy pairs may stay in place or move apart. A different pair cannot begin to overlap. */
export function legalPlacement(previous: Rect[], next: Rect[]) {
  const old = new Map(previous.map((f) => [f.id, f]));
  for (const a of next) {
    const x = old.get(a.id);
    if (x && x.x === a.x && x.y === a.y && x.w === a.w && x.h === a.h) continue;
    for (const b of next) {
      if (a.id === b.id) continue;
      const area = overlap(a, b);
      const y = old.get(b.id);
      if (area && !(x && y && area <= overlap(x, y))) return false;
    }
  }
  return true;
}

// An in-place stack addition leaves every rectangle unchanged. A stale drag
// must still be rejected because the viewer writes the entire frame list.
export const placementVersion = (frames: (Rect & { page: string; title?: string; stack?: { page: string }[]; originalPage?: string })[]) =>
  JSON.stringify(frames.map(({ id, page, title, x, y, w, h, stack, originalPage }) =>
    [id, page, title ?? "", x, y, w, h, ...(stack ? stack.map(item => item.page) : []), ...(originalPage ? [originalPage] : [])]));

/** Returns ids of frames intersecting a marquee rectangle (handles negative drag width/height). */
export function marqueeSelect<T extends Rect>(frames: T[], box: { x: number; y: number; w: number; h: number }): string[] {
  const x0 = Math.min(box.x, box.x + box.w);
  const y0 = Math.min(box.y, box.y + box.h);
  const x1 = Math.max(box.x, box.x + box.w);
  const y1 = Math.max(box.y, box.y + box.h);
  return frames.filter((f) => f.x < x1 && f.x + f.w > x0 && f.y < y1 && f.y + f.h > y0).map((f) => f.id);
}

/** Moves every selected frame by (dx, dy) atomically; rejects without partial movement if any frame would overlap. */
export function moveGroup<T extends Rect>(frames: T[], ids: Iterable<string>, dx: number, dy: number): LayoutResult<T> {
  const set = new Set(ids);
  if (!set.size || (!dx && !dy)) return { ok: true, frames };
  const rx = Math.round(dx), ry = Math.round(dy);
  const next = frames.map((f) => set.has(f.id) ? { ...f, x: f.x + rx, y: f.y + ry } : f);
  if (!legalPlacement(frames, next)) return { ok: false, reason: "Blocked by a nearby frame." };
  return { ok: true, frames: next };
}

/** Resizes selected frames to custom dimensions or by deltas atomically; validates the full layout before applying. */
export function resizeGroup<T extends Rect>(
  frames: T[],
  ids: Iterable<string>,
  change: { w?: number; h?: number; dw?: number; dh?: number }
): LayoutResult<T> {
  const set = new Set(ids);
  if (!set.size) return { ok: true, frames };
  const next = frames.map((f) => {
    if (!set.has(f.id)) return f;
    const w = change.w !== undefined ? clampDim(change.w) : change.dw !== undefined ? clampDim(f.w + change.dw) : f.w;
    const h = change.h !== undefined ? clampDim(change.h) : change.dh !== undefined ? clampDim(f.h + change.dh) : f.h;
    return w === f.w && h === f.h ? f : { ...f, w, h };
  });
  if (!legalPlacement(frames, next)) return { ok: false, reason: "Resize blocked by a nearby frame." };
  return { ok: true, frames: next };
}

/** Aligns 2+ selected frames to their shared bounding box edge or center; rejects if alignment would cause overlap. */
export function alignFrames<T extends Rect>(frames: T[], ids: Iterable<string>, mode: AlignMode): LayoutResult<T> {
  const set = new Set(ids);
  const chosen = frames.filter((f) => set.has(f.id));
  if (chosen.length < 2) return { ok: false, reason: "Select at least two frames to align." };
  const minX = Math.min(...chosen.map((f) => f.x));
  const maxX = Math.max(...chosen.map((f) => f.x + f.w));
  const minY = Math.min(...chosen.map((f) => f.y));
  const maxY = Math.max(...chosen.map((f) => f.y + f.h));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  const next = frames.map((f) => {
    if (!set.has(f.id)) return f;
    if (mode === "left") return { ...f, x: Math.round(minX) };
    if (mode === "center") return { ...f, x: Math.round(midX - f.w / 2) };
    if (mode === "right") return { ...f, x: Math.round(maxX - f.w) };
    if (mode === "top") return { ...f, y: Math.round(minY) };
    if (mode === "middle") return { ...f, y: Math.round(midY - f.h / 2) };
    return { ...f, y: Math.round(maxY - f.h) };
  });
  if (!legalPlacement(frames, next)) return { ok: false, reason: "Alignment would overlap frames." };
  return { ok: true, frames: next };
}

/** Distributes 3+ selected frames evenly between the outermost frames along an axis. */
export function distributeFrames<T extends Rect>(frames: T[], ids: Iterable<string>, axis: DistributeAxis): LayoutResult<T> {
  const set = new Set(ids);
  const chosen = frames.filter((f) => set.has(f.id));
  if (chosen.length < 3) return { ok: false, reason: "Select at least three frames to distribute." };
  const horiz = axis === "horizontal";
  const sorted = [...chosen].sort((a, b) => horiz ? (a.x - b.x || a.y - b.y) : (a.y - b.y || a.x - b.x));
  const first = sorted[0], last = sorted.at(-1)!;
  const span = horiz ? (last.x + last.w) - first.x : (last.y + last.h) - first.y;
  const totalSize = sorted.reduce((sum, f) => sum + (horiz ? f.w : f.h), 0);
  const gap = (span - totalSize) / (sorted.length - 1);
  if (gap < 0) return { ok: false, reason: "Not enough space to distribute without overlap." };
  let cursor = horiz ? first.x : first.y;
  const placed = new Map<string, number>();
  for (let i = 0; i < sorted.length; i++) {
    const f = sorted[i];
    if (i === sorted.length - 1) placed.set(f.id, horiz ? last.x : last.y);
    else placed.set(f.id, Math.round(cursor));
    cursor += (horiz ? f.w : f.h) + gap;
  }
  const next = frames.map((f) => {
    const pos = placed.get(f.id);
    if (pos === undefined) return f;
    return horiz ? { ...f, x: pos } : { ...f, y: pos };
  });
  if (!legalPlacement(frames, next)) return { ok: false, reason: "Distribution would overlap frames." };
  return { ok: true, frames: next };
}

/** Snaps a group drag against non-selected frame edges/centers unless bypassed (e.g. Alt held). */
export function snapMove<T extends Rect>(
  frames: T[],
  ids: Iterable<string>,
  dx: number,
  dy: number,
  threshold = 8,
  bypass = false
): { dx: number; dy: number; guides: SnapGuide[] } {
  const rx = Math.round(dx), ry = Math.round(dy);
  if (bypass) return { dx: rx, dy: ry, guides: [] };
  const set = new Set(ids);
  const moving = frames.filter((f) => set.has(f.id));
  const others = frames.filter((f) => !set.has(f.id));
  if (!moving.length || !others.length) return { dx: rx, dy: ry, guides: [] };
  const minX = Math.min(...moving.map((f) => f.x)) + rx;
  const maxX = Math.max(...moving.map((f) => f.x + f.w)) + rx;
  const minY = Math.min(...moving.map((f) => f.y)) + ry;
  const maxY = Math.max(...moving.map((f) => f.y + f.h)) + ry;
  const midX = (minX + maxX) / 2, midY = (minY + maxY) / 2;

  let bestDx = 0, bestXDist = threshold + 1;
  let guideX: SnapGuide | null = null;
  let bestDy = 0, bestYDist = threshold + 1;
  let guideY: SnapGuide | null = null;

  for (const o of others) {
    for (const mx of [minX, midX, maxX]) {
      for (const ox of [o.x, o.x + o.w / 2, o.x + o.w]) {
        const d = ox - mx;
        if (Math.abs(d) <= threshold && Math.abs(d) < bestXDist) {
          bestXDist = Math.abs(d);
          bestDx = Math.round(d);
          guideX = { axis: "x", pos: Math.round(ox), from: Math.min(minY, o.y), to: Math.max(maxY, o.y + o.h) };
        }
      }
    }
    for (const my of [minY, midY, maxY]) {
      for (const oy of [o.y, o.y + o.h / 2, o.y + o.h]) {
        const d = oy - my;
        if (Math.abs(d) <= threshold && Math.abs(d) < bestYDist) {
          bestYDist = Math.abs(d);
          bestDy = Math.round(d);
          guideY = { axis: "y", pos: Math.round(oy), from: Math.min(minX, o.x), to: Math.max(maxX, o.x + o.w) };
        }
      }
    }
  }
  const guides: SnapGuide[] = [];
  if (guideX) guides.push(guideX);
  if (guideY) guides.push(guideY);
  return { dx: rx + bestDx, dy: ry + bestDy, guides };
}

type VersionedFrame = Rect & { page: string; title?: string; stack?: { page: string }[]; originalPage?: string };
type HistoryEntry<T> = { past: T[][]; future: T[][]; version: string; known: Set<string> };

const cloneFrames = <T>(frames: T[]): T[] => structuredClone(frames);

/** Per-flow undo/redo stack that groups each gesture into one entry and invalidates stale history on external edits. */
export class FlowHistory<T extends VersionedFrame> {
  private stacks = new Map<string, HistoryEntry<T>>();
  constructor(private limit = 50) {}

  private ensure(flowId: string, version: string): HistoryEntry<T> {
    let entry = this.stacks.get(flowId);
    if (!entry) {
      entry = { past: [], future: [], version, known: new Set([version]) };
      this.stacks.set(flowId, entry);
    }
    return entry;
  }

  record(flowId: string, before: T[], after: T[]) {
    const vBefore = placementVersion(before);
    const vAfter = placementVersion(after);
    if (vBefore === vAfter) return;
    const entry = this.ensure(flowId, vBefore);
    if (entry.version !== vBefore) {
      entry.past = [];
      entry.future = [];
      entry.known = new Set([vBefore]);
    }
    entry.past.push(cloneFrames(before));
    if (entry.past.length > this.limit) entry.past.shift();
    entry.future = [];
    entry.version = vAfter;
    entry.known.add(vBefore);
    entry.known.add(vAfter);
  }

  /** Returns true when an external edit invalidated existing local history for this flow. */
  syncExternal(flowId: string, frames: T[]): boolean {
    const v = placementVersion(frames);
    const entry = this.stacks.get(flowId);
    if (!entry) {
      this.stacks.set(flowId, { past: [], future: [], version: v, known: new Set([v]) });
      return false;
    }
    if (entry.version === v || entry.known.has(v)) return false;
    const hadHistory = entry.past.length > 0 || entry.future.length > 0;
    entry.past = [];
    entry.future = [];
    entry.version = v;
    entry.known = new Set([v]);
    return hadHistory;
  }

  undo(flowId: string, current: T[]): T[] | null {
    const entry = this.stacks.get(flowId);
    if (!entry || !entry.past.length) return null;
    if (placementVersion(current) !== entry.version) {
      entry.past = [];
      entry.future = [];
      entry.version = placementVersion(current);
      return null;
    }
    const prev = entry.past.pop()!;
    entry.future.push(cloneFrames(current));
    entry.version = placementVersion(prev);
    return cloneFrames(prev);
  }

  redo(flowId: string, current: T[]): T[] | null {
    const entry = this.stacks.get(flowId);
    if (!entry || !entry.future.length) return null;
    if (placementVersion(current) !== entry.version) {
      entry.past = [];
      entry.future = [];
      entry.version = placementVersion(current);
      return null;
    }
    const next = entry.future.pop()!;
    entry.past.push(cloneFrames(current));
    entry.version = placementVersion(next);
    return cloneFrames(next);
  }

  canUndo(flowId: string): boolean {
    return (this.stacks.get(flowId)?.past.length ?? 0) > 0;
  }

  canRedo(flowId: string): boolean {
    return (this.stacks.get(flowId)?.future.length ?? 0) > 0;
  }

  clear(flowId: string) {
    this.stacks.delete(flowId);
  }
}
