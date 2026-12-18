import { expect, test } from "bun:test";
import { orderTabs, SHORTCUTS, shortcutId } from "../ui/actions";

const press = (key: string, more: Partial<KeyboardEvent> = {}) =>
  ({ key, code: "", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...more }) as KeyboardEvent;

test("Ctrl and ⌘ are the same modifier, and plain keys ignore chords", () => {
  for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
    expect(shortcutId(press("k", mod), "global")).toBe("palette.open");
    expect(shortcutId(press("b", mod), "global")).toBe("sidebar.toggle");
    expect(shortcutId(press("s", mod), "canvas")).toBeUndefined();
  }
  expect(shortcutId(press("k", { ctrlKey: true, altKey: true }), "global")).toBeUndefined();
  expect(shortcutId(press("!", { shiftKey: true, code: "Digit1" }), "canvas")).toBe("canvas.fitAll");
  expect(shortcutId(press("+", { shiftKey: true }), "canvas")).toBe("canvas.zoomIn");
  expect(shortcutId(press("=", { ctrlKey: true }), "canvas")).toBe("canvas.zoomIn");
  expect(shortcutId(press("?", { shiftKey: true }), "global")).toBe("palette.shortcuts");
});

test("a key means one thing per scope, and every id is unique", () => {
  const keys = SHORTCUTS.flatMap((s) => s.keys.map((k) => s.scope + " " + k));
  expect(new Set(keys).size).toBe(keys.length);
  expect(new Set(SHORTCUTS.map((s) => s.id)).size).toBe(SHORTCUTS.length);
});

test("tabs order pinned first, then the saved order, then new tabs", () => {
  const tabs = ["a", "b", "c", "d"].map((id) => ({ id }));
  expect(orderTabs(tabs, { order: ["c", "a"], pinned: ["b"] }).map((t) => t.id)).toEqual(["b", "c", "a", "d"]);
});
