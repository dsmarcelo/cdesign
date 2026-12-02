import { expect, test } from "bun:test";
import { legalPlacement } from "../src/board-layout";

test("touching edges are legal and group moves cannot collide with neighbors", () => {
  const a = { id: "a", x: 0, y: 0, w: 200, h: 200 };
  const b = { ...a, id: "b", x: 300 };
  const c = { ...a, id: "c", x: 600 };
  expect(legalPlacement([a, b, c], [{ ...a, x: 100 }, { ...b, x: 400 }, c])).toBe(true);
  expect(legalPlacement([a, b, c], [{ ...a, x: 101 }, { ...b, x: 401 }, c])).toBe(false);
  expect(legalPlacement([a, b], [a, { ...b, x: 199 }])).toBe(false);
  expect(legalPlacement([a, { ...b, x: 199 }], [a, b])).toBe(true);
});
