import { expect, test } from "bun:test";
import type { FlowFrame } from "../ui/lib";
import { frameOfRoute, newFrame, stackIndex, stackPages, unstack } from "../ui/stack";

const frame = (id: string, page: string, more: Partial<FlowFrame> = {}): FlowFrame => ({ id, page, x: 0, y: 0, w: 402, h: 874, ...more });
const take = (n: number) => `design/prototype/variants/v${n}/Cart.tsx`;
const deck = frame("cart", "design/pages/Cart.tsx", {
  title: "Cart", originalPage: "design/pages/Cart.tsx",
  stack: [{ page: "design/pages/Cart.tsx", title: "Cart" }, { page: take(1), title: "Take 1" }],
});

test("stackPages leads with an original the stack does not list", () => {
  expect(stackPages(deck).map((i) => i.page)).toEqual(["design/pages/Cart.tsx", take(1)]);
  expect(stackPages(frame("t", take(1), { originalPage: "design/pages/Cart.tsx" })).map((i) => i.title)).toEqual(["Original", undefined]);
  expect(stackPages(frame("plain", "design/pages/Home.tsx"))).toHaveLength(1);
});

test("stackIndex prefers the exact state, then the file", () => {
  const items = [{ page: "a.tsx#one" }, { page: "a.tsx#two" }, { page: "b.tsx" }];
  expect(stackIndex(items, "a.tsx#two")).toBe(1);
  expect(stackIndex(items, "b.tsx#error")).toBe(2);
  expect(stackIndex(items, "c.tsx")).toBe(-1);
});

test("a variant on the board stays with the stack being browsed", () => {
  const frames = [deck, frame("take-1", take(1))];
  expect(frameOfRoute([deck], take(1))?.id).toBe("cart");
  expect(frameOfRoute(frames, take(1))?.id).toBe("take-1");
  expect(frameOfRoute(frames, take(1), "cart")?.id).toBe("cart");
  // The remembered stack does not claim other pages.
  expect(frameOfRoute([...frames, frame("home", "design/pages/Home.tsx")], "design/pages/Home.tsx", "cart")?.id).toBe("home");
});

test("unstack keeps the first frame's id and place, and newFrame follows the last frame", () => {
  const split = unstack([deck, frame("home", "design/pages/Home.tsx", { x: 482 })], "cart")!;
  expect(split.expanded.map((f) => [f.id, f.page, f.x])).toEqual([["cart", "design/pages/Cart.tsx", 0], ["take-1", take(1), 964]]);
  expect(split.frames.every((f) => !f.stack)).toBe(true);
  expect(unstack([frame("home", "design/pages/Home.tsx")], "home")).toBeNull();
  expect(newFrame([deck], take(1), "Take 1")).toEqual({ id: "take-1", page: take(1), title: "Take 1", x: 482, y: 0, w: 402, h: 874 });
});
