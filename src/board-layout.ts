type Rect = { id: string; x: number; y: number; w: number; h: number };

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
