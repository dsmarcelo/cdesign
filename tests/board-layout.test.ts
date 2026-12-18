import { expect, test } from "bun:test";
import {
  FlowHistory,
  alignFrames,
  distributeFrames,
  legalPlacement,
  marqueeSelect,
  moveGroup,
  placementVersion,
  resizeGroup,
  snapMove,
} from "../src/board-layout";

test("touching edges are legal and group moves cannot collide with neighbors", () => {
  const a = { id: "a", x: 0, y: 0, w: 200, h: 200 };
  const b = { ...a, id: "b", x: 300 };
  const c = { ...a, id: "c", x: 600 };
  expect(legalPlacement([a, b, c], [{ ...a, x: 100 }, { ...b, x: 400 }, c])).toBe(true);
  expect(legalPlacement([a, b, c], [{ ...a, x: 101 }, { ...b, x: 401 }, c])).toBe(false);
  expect(legalPlacement([a, b], [a, { ...b, x: 199 }])).toBe(false);
  expect(legalPlacement([a, { ...b, x: 199 }], [a, b])).toBe(true);
});

test("placementVersion tracks state fragments and stack metadata so stale whole-list writes are rejected", () => {
  const a = { id: "a", page: "design/pages/A.tsx", x: 0, y: 0, w: 200, h: 200 };
  const v = placementVersion([a]);
  expect(placementVersion([{ ...a }])).toBe(v);
  expect(placementVersion([{ ...a, page: "design/pages/A.tsx#open" }])).not.toBe(v);
  expect(placementVersion([{ ...a, stack: [{ page: a.page }, { page: "design/pages/B.tsx" }] }])).not.toBe(v);
  expect(placementVersion([{ ...a, x: 1 }])).not.toBe(v);
});

test("marqueeSelect matches intersecting frames regardless of drag direction", () => {
  const frames = [
    { id: "a", x: 0, y: 0, w: 200, h: 200 },
    { id: "b", x: 300, y: 0, w: 200, h: 200 },
    { id: "c", x: 700, y: 500, w: 200, h: 200 },
  ];
  expect(marqueeSelect(frames, { x: 150, y: 50, w: 200, h: 100 })).toEqual(["a", "b"]);
  expect(marqueeSelect(frames, { x: 350, y: 150, w: -200, h: -100 })).toEqual(["a", "b"]);
  expect(marqueeSelect(frames, { x: 520, y: 0, w: 50, h: 50 })).toEqual([]);
});

test("moveGroup and resizeGroup preserve offsets and reject invalid placements atomically", () => {
  const a = { id: "a", x: 0, y: 0, w: 200, h: 200 };
  const b = { id: "b", x: 300, y: 50, w: 200, h: 200 };
  const c = { id: "c", x: 600, y: 0, w: 200, h: 200 };
  const moved = moveGroup([a, b, c], ["a", "b"], 50, 20);
  expect(moved.ok).toBe(true);
  if (moved.ok) {
    expect(moved.frames[0]).toEqual({ ...a, x: 50, y: 20 });
    expect(moved.frames[1]).toEqual({ ...b, x: 350, y: 70 });
    expect(moved.frames[1].x - moved.frames[0].x).toBe(300);
  }
  const blocked = moveGroup([a, b, c], ["a", "b"], 150, 0);
  expect(blocked.ok).toBe(false);

  const resized = resizeGroup([a, b], ["a", "b"], { w: 250, h: 300 });
  expect(resized.ok).toBe(true);
  if (resized.ok) {
    expect(resized.frames.map((f) => [f.w, f.h])).toEqual([[250, 300], [250, 300]]);
  }
  const blockedResize = resizeGroup([a, b], ["a"], { w: 350 });
  expect(blockedResize.ok).toBe(false);
});

test("alignFrames and distributeFrames arrange groups and reject overlaps", () => {
  const frames = [
    { id: "a", x: 0, y: 10, w: 200, h: 200 },
    { id: "b", x: 260, y: 60, w: 200, h: 200 },
    { id: "c", x: 700, y: 30, w: 200, h: 200 },
  ];
  const top = alignFrames(frames, ["a", "b", "c"], "top");
  expect(top.ok).toBe(true);
  if (top.ok) expect(top.frames.map((f) => f.y)).toEqual([10, 10, 10]);

  const dist = distributeFrames(frames, ["a", "b", "c"], "horizontal");
  expect(dist.ok).toBe(true);
  if (dist.ok) {
    // Span is 0..900 (900px), 3 frames of 200px = 600px, gap = 150px -> x = 0, 350, 700
    expect(dist.frames.map((f) => f.x)).toEqual([0, 350, 700]);
  }
  // Aligning horizontally overlapping frames to the same left edge is rejected
  const overlapAlign = alignFrames(frames, ["a", "b"], "left");
  expect(overlapAlign.ok).toBe(false);
});

test("snapMove snaps to nearby edges and respects the bypass modifier", () => {
  const frames = [
    { id: "a", x: 0, y: 0, w: 200, h: 200 },
    { id: "b", x: 300, y: 50, w: 200, h: 200 },
  ];
  const snapped = snapMove(frames, ["a"], 0, 46, 8, false);
  expect(snapped.dy).toBe(50);
  expect(snapped.guides.some((g) => g.axis === "y" && g.pos === 50)).toBe(true);

  const bypassed = snapMove(frames, ["a"], 0, 46, 8, true);
  expect(bypassed.dy).toBe(46);
  expect(bypassed.guides).toEqual([]);
});

test("FlowHistory restores exact geometry and stack data and invalidates on external edits", () => {
  const history = new FlowHistory<{ id: string; page: string; x: number; y: number; w: number; h: number; stack?: { page: string; title?: string }[] }>();
  const f0 = [{ id: "a", page: "design/pages/A.tsx", x: 0, y: 0, w: 400, h: 800, stack: [{ page: "design/pages/A.tsx" }, { page: "design/pages/B.tsx" }] }];
  const f1 = [{ ...f0[0], x: 120, y: 40 }];
  const f2 = [{ ...f0[0], x: 240, y: 80, w: 500 }];
  history.record("main", f0, f1);
  history.record("main", f1, f2);
  expect(history.canUndo("main")).toBe(true);
  expect(history.canUndo("other")).toBe(false);

  const u1 = history.undo("main", f2);
  expect(u1).toEqual(f1);
  const u0 = history.undo("main", f1);
  expect(u0).toEqual(f0);
  expect(u0?.[0].stack?.length).toBe(2);
  expect(history.canUndo("main")).toBe(false);
  expect(history.canRedo("main")).toBe(true);

  const r1 = history.redo("main", f0);
  expect(r1).toEqual(f1);

  // External edit invalidates stale history
  const external = [{ ...f0[0], x: 999 }];
  expect(history.syncExternal("main", external)).toBe(true);
  expect(history.canUndo("main")).toBe(false);
  expect(history.canRedo("main")).toBe(false);
});
