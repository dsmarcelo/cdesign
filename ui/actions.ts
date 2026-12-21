/**
 * The viewer's shortcuts and commands in one place: key handlers look keys up here, and the palette and the
 * shortcut reference list the same entries. Surfaces register what they can run right now.
 */
import { useEffect, useRef } from "react";

export type Scope = "global" | "page" | "canvas" | "stack" | "review" | "comment" | "prototype";
export type Shortcut = { id: string; scope: Scope; label: string; keys: string[] };

/** `mod` is Ctrl or ⌘. Keys without `mod` never match a Ctrl/⌘ chord; Shift is only checked when a combo names it. */
export const SHORTCUTS: Shortcut[] = [
  { id: "palette.open", scope: "global", label: "Search and commands", keys: ["mod+k"] },
  { id: "palette.shortcuts", scope: "global", label: "Keyboard shortcuts", keys: ["?"] },
  { id: "global.redo", scope: "global", label: "Redo last change", keys: ["mod+shift+z", "mod+y"] },
  { id: "global.undo", scope: "global", label: "Undo last change", keys: ["mod+z"] },
  { id: "sidebar.toggle", scope: "global", label: "Hide or show the sidebar", keys: ["mod+b"] },
  { id: "map.toggle", scope: "global", label: "Switch between canvas and page", keys: ["m"] },
  { id: "page.comment", scope: "page", label: "Comment tool", keys: ["c"] },
  { id: "page.select", scope: "page", label: "Select tool", keys: ["s"] },
  { id: "page.back", scope: "page", label: "Leave the tool, then back to the canvas", keys: ["escape"] },
  { id: "canvas.select", scope: "canvas", label: "Select tool", keys: ["v", "s"] },
  { id: "canvas.hand", scope: "canvas", label: "Hand tool", keys: ["h"] },
  { id: "canvas.comment", scope: "canvas", label: "Comment tool", keys: ["c"] },
  { id: "canvas.design", scope: "canvas", label: "Design mode", keys: ["d"] },
  { id: "canvas.preview", scope: "canvas", label: "Preview mode", keys: ["p"] },
  { id: "canvas.parent", scope: "canvas", label: "Select parent element", keys: ["["] },
  { id: "canvas.child", scope: "canvas", label: "Select child element", keys: ["]"] },
  { id: "canvas.resetFrame", scope: "canvas", label: "Reset frame to saved state", keys: ["r"] },
  { id: "canvas.redo", scope: "canvas", label: "Redo canvas layout", keys: ["mod+shift+z", "mod+y"] },
  { id: "canvas.undo", scope: "canvas", label: "Undo canvas layout", keys: ["mod+z"] },
  { id: "canvas.duplicate", scope: "canvas", label: "Duplicate selected frames", keys: ["mod+d"] },
  { id: "canvas.open", scope: "canvas", label: "Open the selected frame", keys: ["enter"] },
  { id: "canvas.remove", scope: "canvas", label: "Remove the selected frame", keys: ["delete", "backspace"] },
  { id: "canvas.sizePhone", scope: "canvas", label: "Size every frame: Phone", keys: ["1"] },
  { id: "canvas.sizeTablet", scope: "canvas", label: "Size every frame: Tablet", keys: ["2"] },
  { id: "canvas.sizeDesktop", scope: "canvas", label: "Size every frame: Desktop", keys: ["3"] },
  { id: "canvas.fitAll", scope: "canvas", label: "Fit all frames", keys: ["shift+1"] },
  { id: "canvas.fitFrame", scope: "canvas", label: "Fit the selected frame", keys: ["shift+2"] },
  { id: "canvas.zoom100", scope: "canvas", label: "Zoom to 100%", keys: ["0", "mod+0"] },
  { id: "canvas.zoomIn", scope: "canvas", label: "Zoom in", keys: ["+", "=", "mod++", "mod+="] },
  { id: "canvas.zoomOut", scope: "canvas", label: "Zoom out", keys: ["-", "_", "mod+-"] },
  { id: "canvas.pan", scope: "canvas", label: "Pan (Shift for bigger steps)", keys: ["arrowleft", "arrowright", "arrowup", "arrowdown"] },
  { id: "canvas.spacePan", scope: "canvas", label: "Hold to pan", keys: ["space"] },
  { id: "canvas.escape", scope: "canvas", label: "Close the menu or comment, then deselect", keys: ["escape"] },
  { id: "stack.step", scope: "stack", label: "Previous or next alternative", keys: ["arrowleft", "arrowright"] },
  { id: "stack.original", scope: "stack", label: "Hold to see the original", keys: ["o"] },
  { id: "stack.add", scope: "stack", label: "Add to board", keys: ["enter"] },
  { id: "stack.close", scope: "stack", label: "Close the stack", keys: ["escape"] },
  { id: "review.accept", scope: "review", label: "Accept finding", keys: ["enter"] },
  { id: "review.dismiss", scope: "review", label: "Dismiss finding", keys: ["r", "d"] },
  { id: "review.skip", scope: "review", label: "Skip finding", keys: ["s"] },
  { id: "review.step", scope: "review", label: "Previous or next finding", keys: ["arrowleft", "arrowright"] },
  { id: "review.original", scope: "review", label: "Hold to see the original", keys: ["o"] },
  { id: "review.exit", scope: "review", label: "Stop stepping", keys: ["escape"] },
  { id: "comment.send", scope: "comment", label: "Save comment", keys: ["mod+enter"] },
  { id: "prototype.parent", scope: "prototype", label: "Hold to pick the parent element", keys: ["mod"] },
];

export const SCOPE_LABELS: Record<Scope, string> = {
  global: "Everywhere", page: "Full page", canvas: "Canvas", stack: "Stack viewer", review: "Review",
  comment: "Comment box", prototype: "Select tool",
};

const CODES: Record<string, string> = { "shift+1": "Digit1", "shift+2": "Digit2" };

export function matches(e: KeyboardEvent, combo: string) {
  if (e.altKey) return false;
  const parts = combo.split(/\+(?=.)/); // "+" is also a key
  const key = parts.pop()!;
  const mod = parts.includes("mod"), shift = parts.includes("shift");
  if (mod !== (e.ctrlKey || e.metaKey)) return false;
  if (shift && !e.shiftKey) return false;
  if (CODES[combo] && e.code === CODES[combo]) return true;
  if (key === "space") return e.code === "Space";
  return e.key.toLowerCase() === key;
}

/** The id of the shortcut this key press means in `scope`. */
export const shortcutId = (e: KeyboardEvent, scope: Scope) =>
  SHORTCUTS.find((s) => s.scope === scope && s.keys.some((k) => matches(e, k)))?.id;

const NAMES: Record<string, string> = {
  escape: "Esc", enter: "Enter", delete: "Delete", backspace: "Backspace", space: "Space", shift: "Shift",
  arrowleft: "←", arrowright: "→", arrowup: "↑", arrowdown: "↓",
};
const mac = typeof navigator !== "undefined" && /Mac|iP(hone|ad)/.test(navigator.platform);
export const keyLabel = (combo: string) =>
  combo.split(/\+(?=.)/)
    .map((k) => k === "mod" ? (mac ? "⌘" : "Ctrl") : NAMES[k] ?? k.toUpperCase()).join(mac ? " " : "+");

export type Action = {
  /** A SHORTCUTS id, or any unique id for a command without keys. */
  id: string;
  label: string;
  group?: string;
  /** Why it cannot run right now; listed but not runnable. */
  disabled?: string;
  run: () => void;
};

const sources = new Map<string, () => Action[]>();
export const registeredActions = () => [...sources.values()].flatMap((get) => get());

/** Registers a surface's commands; `get` is read when the palette opens, so it sees current state. */
export function useActions(source: string, get: () => Action[]) {
  const ref = useRef(get);
  ref.current = get;
  useEffect(() => {
    sources.set(source, () => ref.current());
    return () => { sources.delete(source); };
  }, [source]);
}

export type TabPrefs = { order: string[]; pinned: string[] };

/** Pinned tabs first, then the user's order; tabs never moved keep the project's order at the end. */
export function orderTabs<T extends { id: string }>(tabs: T[], prefs: TabPrefs): T[] {
  const at = (id: string) => { const i = prefs.order.indexOf(id); return i < 0 ? prefs.order.length : i; };
  return [...tabs].sort((a, b) =>
    Number(prefs.pinned.includes(b.id)) - Number(prefs.pinned.includes(a.id)) || at(a.id) - at(b.id));
}
