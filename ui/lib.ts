import type { UpdateState } from "../src/desktop-bridge";
export const MAP_RE = /^(map:(pages|flows)|flow:[a-z0-9-]+)$/;
/** The canvas tab a map hash opens; null for the legacy `map:*` routes (first tab). */
export const flowOfHash = (h: string | null | undefined) => h?.startsWith("flow:") ? h.slice(5) : null;
export const isMapHash = (h: string | null | undefined) => MAP_RE.test(h || "");
/** The Components space (React projects): neither a canvas tab nor a page path. */
export const COMPONENTS_HASH = "components";
export const isComponentsHash = (h: string | null | undefined) => h === COMPONENTS_HASH;

export const pageHash = () => {
  const hash = location.hash.slice(1);
  try { return decodeURIComponent(hash); } catch { return hash; }
};

export const pagePath = (file: string) => file.split("/").map(encodeURIComponent).join("/");
/** A flow step's page may carry a URL state after "#" (`page.tsx#venda/cliente`): the page opens with that dialog or sheet showing. */
export const splitState = (file: string): [string, string] => {
  const i = file.indexOf("#");
  return i === -1 ? [file, ""] : [file.slice(0, i), file.slice(i + 1)];
};
export const previewPath = (file: string) => {
  const [base, state] = splitState(file);
  return "/p/" + pagePath(base) + (state ? "#" + state : "");
};
/** Thumbnail preview URL: omits overlay.js and hides scrollbars for stack thumbs and grid cards. */
export const thumbPath = (file: string) => {
  const [base, state] = splitState(file);
  return "/p/" + pagePath(base) + "?thumb=1" + (state ? "#" + state : "");
};
export const baseName = (file: string) => file.split("/").pop()!.replace(/\.(tsx|html)$/, "");

export const DEVICES: Record<string, [number, number]> = {
  "iPhone 18": [402, 874],
  "iPhone Duo inner": [626, 890],
  "iPhone Duo outer": [466, 678],
  "Galaxy Z Fold cover (thin)": [360, 840],
};

/** Frame sizes for the canvas toolbar: picking one resizes every frame of the open tab. */
export const FRAME_PRESETS: Record<string, [number, number]> = {
  ...DEVICES,
  "Tablet": [768, 1024],
  "Desktop": [1440, 900],
};

/** Frame size toggle presets, smallest to largest; each entry names a FRAME_PRESETS key. */
export const SIZE_BUTTONS = [
  ["iPhone 18", "Phone", "M5 2h6v12H5zM7.5 12h1"],
  ["Tablet", "Tablet", "M3.5 2h9v12h-9zM7.5 12h1"],
  ["Desktop", "Desktop", "M2 3h12v8H2zM6 13.5h4"],
] as const;

export type ViewerMode = null | "select" | "comment";
export type BoardElement = {
  page: string;
  file: string;
  cdId: string;
  uses: string[];
  selector: string;
  tag: string;
  text: string;
  size: string;
};
export type SidebarTab = "chat" | "files" | "feedback";

export type CommentItem = {
  id: string;
  file: string;
  cdId: string;
  text: string;
  status: string;
  createdAt?: string;
  uses?: string[];
  selector?: string;
  snippet?: string;
  /** Page (and URL state) the comment was left on. */
  page?: string;
  /** Identifying metadata for target verification. */
  tag?: string;
  targetText?: string;
  /** True when the stored source position no longer matches the original element. */
  detached?: boolean;
  detachedReason?: string;
  /** Handling chat conversation and user turn item id, when known. */
  turn?: { conversationId: string; itemId: string };
  resolution?: "implemented" | "rejected";
  /** Scope of the open review that holds this comment. */
  claim?: string;
};

/** Key for transient comment drafts in sessionStorage so closing the popover preserves unsent text. */
export const commentDraftKey = (file: string, cdId: string) => `cd-comment-draft:${file}:${cdId}`;

export type ProjectInfo = { id: string; name: string; root: string; url: string };

export type StackItem = { page: string; title?: string; rationale?: string };
export type ToastAction = { label: string; onClick: () => void };
export type UndoState = {
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  undoId: string | null;
  redoId: string | null;
  undoLabel: string | null;
  redoLabel: string | null;
  undoKind: string | null;
  redoKind: string | null;
};
export const EMPTY_UNDO: UndoState = {
  canUndo: false,
  canRedo: false,
  undoCount: 0,
  redoCount: 0,
  undoId: null,
  redoId: null,
  undoLabel: null,
  redoLabel: null,
  undoKind: null,
  redoKind: null,
};

export type FlowFrame = { states?: Record<string, string>; id: string; page: string; title?: string; x: number; y: number; w: number; h: number; stack?: StackItem[]; originalPage?: string };
export type Flow = { id: string; title: string; description?: string; frames: FlowFrame[]; errors: string[] };
export type FlowsData = { flows: Flow[] };

export type TunnelInfo = { url?: string | null; starting?: boolean; error?: string | null };

export const lsGet = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
export const lsSet = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch {} };
export const ssGet = (k: string) => { try { return sessionStorage.getItem(k); } catch { return null; } };
export const ssSet = (k: string, v: string) => { try { sessionStorage.setItem(k, v); } catch {} };

/**
 * Where "Add project" gets its folder: the native picker in the desktop app, the path prompt in a browser.
 * `native` tells the caller it cannot use prompt(), which Electron does not implement.
 */
export async function chooseProjectFolder(
  bridge: { pickFolder: () => Promise<string | null> } | undefined,
  ask: (message: string) => string | null
): Promise<{ root: string | null; native: boolean }> {
  if (bridge) return { root: await bridge.pickFolder().catch(() => null), native: true };
  return { root: ask("Absolute path of the project folder")?.trim() || null, native: false };
}

export interface UpdateView {
  /** Short status line, empty when there is nothing to say. */
  text: string;
  /** The one action to offer, if any. */
  action: null | { kind: "install" | "retry" | "check"; label: string; disabled: boolean };
  /** Highlights the status (a failed or refused install). */
  alert: boolean;
}

/** What the desktop update controls show for an updater state; the busy-guard and failure messages come from the app. */
export function describeUpdate(s: UpdateState | null): UpdateView {
  if (!s || !s.canAutoInstall) return { text: "", action: null, alert: false };
  if (s.installing) return { text: s.message ?? "Restarting to update…", action: { kind: "install", label: "Restarting…", disabled: true }, alert: false };
  if (s.phase === "downloaded") {
    const label = s.installFailed ? "Retry update" : `Restart & Update${s.availableVersion ? ` to ${s.availableVersion}` : ""}`;
    return { text: s.installFailed ? (s.message ?? "") : "", action: { kind: s.installFailed ? "retry" : "install", label, disabled: false }, alert: Boolean(s.installFailed) };
  }
  if (s.phase === "downloading" || s.phase === "available") return { text: s.message ?? "Downloading update…", action: null, alert: false };
  if (s.phase === "checking") return { text: s.message ?? "Checking for updates…", action: null, alert: false };
  if (s.phase === "error") return { text: s.message ?? "", action: { kind: "check", label: "Check again", disabled: false }, alert: true };
  return { text: s.phase === "not-available" ? (s.message ?? "") : "", action: { kind: "check", label: "Check for updates", disabled: false }, alert: false };
}

/**
 * `showModal` that gives focus back on close. A trigger inside a popover (the project menu) is hidden by the
 * time the dialog closes, which would drop focus on <body>; return it to the popover's own button instead.
 */
export function openDialog(dialog: HTMLDialogElement | null) {
  if (!dialog || dialog.open) return;
  const active = document.activeElement as HTMLElement | null;
  const popover = active?.closest<HTMLElement>("[popover]");
  const origin = popover
    ? [...document.querySelectorAll<HTMLElement>(`[popovertarget="${popover.id}"]`)].find((n) => n.checkVisibility())
    : active;
  dialog.addEventListener("close", () => origin?.focus(), { once: true });
  popover?.hidePopover();
  dialog.showModal();
}
/** Selection writes in flight from App, Components and overlay.js (same-origin frames reach this through `top.__cdSelWrite`).
 * Each carries a monotonic `seq`, so the server drops one that arrives after a newer pick; Send awaits them all before it reads the context.
 * If the newest one failed the server still holds an older target, so Send refuses until it is repeated or replaced. */
type SelectionWrite = { tabId: string; selection?: unknown; selections?: unknown };
const selWrites = new Set<Promise<unknown>>();
let lastSeq = 0;
/** The server forgets a tab's picks when its stream drops or it restarts; this is what to send it again. */
export const SELECTION_KEY = "cd-selection";
const rememberSelection = ({ selection, selections }: { selection?: unknown; selections?: unknown }) => {
  const has = selection || (Array.isArray(selections) && selections.length);
  ssSet(SELECTION_KEY, has ? JSON.stringify({ hash: location.hash, selection, selections }) : "");
};

let failedWrite: SelectionWrite | null = null;
let reportedFile: string | null | undefined;
/** Only a write is user intent (polls and reads never pass here), so it announces itself: a picked element stops being dismissed. */
export const SELECTION_WRITE_EVENT = "cd-selection-write";
export const postSelection = (body: SelectionWrite, restore = false): Promise<Response | null> => {
  rememberSelection(body);
  // Sending a pick again after an outage is not the user picking it.
  if (!restore && typeof window !== "undefined") dispatchEvent(new CustomEvent(SELECTION_WRITE_EVENT, { detail: body }));
  const seq = (lastSeq = Math.max(Date.now(), lastSeq + 1));
  failedWrite = null;
  const p = fetch("/__cd/selection", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, seq }), signal: AbortSignal.timeout(10000) })
    .catch(() => null)
    .then((r) => {
      if (seq === lastSeq && !r?.ok) failedWrite = body;
      return r;
    });
  selWrites.add(p);
  void p.finally(() => selWrites.delete(p));
  return p;
};
/** Waits for every pending write; false when the newest one did not land. */
export const selectionSettled = async () => {
  while (selWrites.size) await Promise.allSettled([...selWrites]);
  return !failedWrite;
};
export const retrySelection = () => { if (failedWrite) void postSelection(failedWrite); };
/** A selection belongs to one page: after moving on, a failed write for the old page must not be repeated. */
export const selectionPage = (file: string | null) => {
  if (reportedFile !== undefined && file !== reportedFile) failedWrite = null;
  reportedFile = file;
};
if (typeof window !== "undefined") (window as unknown as { __cdSelWrite?: typeof postSelection }).__cdSelWrite = postSelection;
