import {
  FlowHistory,
  alignFrames,
  distributeFrames,
  legalPlacement,
  marqueeSelect,
  moveGroup,
  resizeGroup,
  snapMove,
  type AlignMode,
  type DistributeAxis,
  type SnapGuide,
} from "../src/board-layout";
import { changeSelection, reviewNodes, type ReviewPick } from "../src/review-dom";
import { matchReviewElements, reportMissingElement, reviewAPI, reviewTargetIds, showProposals, type ReviewFocus, ReviewVariant, showsVariant } from "./Review";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  commentDraftKey,
  FRAME_PRESETS,
  previewPath,
  splitState,
  lsGet,
  lsSet,
  ssGet,
  ssSet,
  type BoardElement,
  type Flow,
  type FlowFrame,
  type StackItem,
  type ViewerMode,
} from "./lib";
import { SHORTCUTS, shortcutId, useActions } from "./actions";
import { StackViewer } from "./StackViewer";

const GAP = 80;
const ZOOM_STEPS = [0.05, 0.1, 0.15, 0.25, 0.35, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const ZOOM_PRESETS = [0.5, 1, 1.5, 2] as const;
const DEFAULT_SIZE: [number, number] = FRAME_PRESETS["iPhone 18"];
/** The toolbar's frame size toggle, smallest to largest; each entry names a FRAME_PRESETS key. */
const SIZE_BUTTONS = [
  ["iPhone 18", "Phone", "M5 2h6v12H5zM7.5 12h1"],
  ["Tablet", "Tablet", "M3.5 2h9v12h-9zM7.5 12h1"],
  ["Desktop", "Desktop", "M2 3h12v8H2zM6 13.5h4"],
] as const;

/** An element's box in its frame's own CSS pixels (the iframe lays out unscaled inside the transformed canvas). */
type Box = { frame: string; x: number; y: number; w: number; h: number; tag: string };
const boxOf = (frame: string, el: Element): Box => {
  const r = el.getBoundingClientRect();
  return { frame, x: r.left, y: r.top, w: r.width, h: r.height, tag: el.tagName.toLowerCase() };
};
const sameBox = (a: Box | null, b: Box | null) =>
  a === b || (!!a && !!b && a.frame === b.frame && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);

/** The stamped element under a viewport point inside a frame card, if its preview is loaded. `up` picks its parent (Ctrl/⌘ held). */
export function elementAt(card: Element, clientX: number, clientY: number, up = false): Element | null {
  const frame = card.querySelector("iframe");
  const doc = frame?.contentDocument;
  if (!frame || !doc) return null;
  const b = frame.getBoundingClientRect();
  if (!b.width || !b.height) return null;
  const x = (clientX - b.left) * frame.clientWidth / b.width;
  const y = (clientY - b.top) * frame.clientHeight / b.height;
  const hit = doc.elementFromPoint(x, y)?.closest("[data-cd-id]") ?? null;
  return (up && hit?.parentElement?.closest("[data-cd-id]")) || hit;
}

export const frameTitle = (f: FlowFrame) => {
  if (f.title) return f.title;
  const [file, state] = splitState(f.page);
  const name = file.split("/").pop()!.replace(/\.(tsx|html)$/, "");
  return state ? `${name} · ${state}` : name;
};

/** Takes and duplicates live in their own variant folder; removing one deletes that folder. */
const isTake = (f: FlowFrame) =>
  [f.page, ...(f.stack ?? []).map((s) => s.page)].some((p) => p.startsWith("design/prototype/variants/"));
const slug = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56) || "frame";
const uniqueId = (frames: FlowFrame[], base: string) => {
  let id = slug(base), n = 2;
  while (frames.some((f) => f.id === id)) id = `${slug(base)}-${n++}`;
  return id;
};
const nextSlot = (frames: FlowFrame[]) =>
  frames.length ? { x: Math.max(...frames.map((f) => f.x + f.w)) + GAP, y: Math.min(...frames.map((f) => f.y)) } : { x: 0, y: 0 };

/** Asks the chat to apply one saved comment now (ChatPane sends it as its own turn; App opens the panel). */
export const applyComment = (id: string, text: string, page?: string) =>
  dispatchEvent(new CustomEvent("cd-apply-comment", { detail: { id, text, page } }));

/** Mirrors overlay.js .__cd-pop: anchored under the picked element, `file:id · selector`, a one-to-three-line input, Cancel / Add (queue) / Apply (send to chat now). */
function BoardComment({ element, style, onClose }: { element: BoardElement; style: React.CSSProperties; onClose: () => void }) {
  const draftKey = commentDraftKey(element.file, element.cdId);
  const [text, setText] = useState(() => ssGet(draftKey) ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (matchMedia("(pointer: fine)").matches) input.current?.focus({ preventScroll: true });
  }, []);

  const save = async (apply: boolean) => {
    const trimmed = (input.current?.value ?? text).trim();
    if (pending) return;
    if (!trimmed) {
      setError("Enter a comment.");
      input.current?.focus();
      return;
    }
    setPending(true);
    setError("");
    try {
      const { file, cdId, uses, selector, page, tag, text: targetText } = element;
      const response = await fetch("/__cd/comments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The page and state the note was written on, so a review of it captures only that frame.
        body: JSON.stringify({ file, cdId, uses, selector, text: trimmed, ...(page ? { page } : {}), ...(tag ? { tag } : {}), ...(targetText ? { targetText: targetText.slice(0, 120) } : {}) }),
      });
      if (!response.ok) throw new Error();
      ssSet(draftKey, "");
      const saved = await response.json().catch(() => null);
      if (apply && saved?.id) applyComment(saved.id, saved.text ?? trimmed, element.page);
      if (input.current?.isConnected) onClose();
    } catch {
      setError("Could not save the comment. Try again.");
      setPending(false);
    }
  };

  return (
    <form className="board-comment" aria-label={`Comment on <${element.tag}>`} style={style}
      onPointerDown={(e) => e.stopPropagation()}
      onSubmit={(e) => { e.preventDefault(); void save(false); }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          if (e.shiftKey) void save(true);
          else e.currentTarget.requestSubmit();
        }
      }}>
      <small title={element.file}>{element.file}:{element.cdId}{element.selector ? ` · ${element.selector}` : ""}</small>
      <textarea ref={input} rows={1} name="comment" aria-label="Comment" placeholder="Comment…" required
        value={text} onChange={(e) => { const v = e.currentTarget.value; setText(v); ssSet(draftKey, v); if (error) setError(""); }} />
      {error && <p role="alert">{error}</p>}
      <div className="grp">
        <button type="button" className="cancel" onClick={onClose}>Cancel</button>
        <button type="submit" title="Save the comment to send later with the others" disabled={pending}>Add</button>
        <button type="button" className="go" title="Send this comment to the chat now and ask the agent to apply it" disabled={pending} onClick={() => void save(true)}>Apply</button>
      </div>
    </form>
  );
}

function AddPage({ files, onAdd, onClose }: { files: string[]; onAdd: (file: string) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (t ? files.filter((f) => f.toLowerCase().includes(t)) : files).slice(0, 200);
  }, [files, q]);
  return (
    <div className="cv-add" role="dialog" aria-label="Add a page to this tab" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <input
        autoFocus
        type="search"
        placeholder="Find a page…"
        aria-label="Find a page"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && list[0]) onAdd(list[0]); }}
      />
      <div className="cv-add-list">
        {list.map((f) => (
          <button key={f} type="button" className="f" title={f} onClick={() => onAdd(f)}>
            {f.replace(/^design\//, "")}
          </button>
        ))}
        {!list.length && <small>No pages match.</small>}
      </div>
    </div>
  );
}

function FirstPage() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const create = async () => {
    setBusy(true);
    setError("");
    const r = await fetch("/__cd/starter", { method: "POST" }).catch(() => null);
    const b = await r?.json().catch(() => null);
    setBusy(false);
    if (r?.ok) location.hash = "flow:" + b.flow;
    else setError(b?.error ?? "Could not create the page.");
  };
  return (
    <div className="cv-empty">
      <p>This project has no pages yet. Ask your agent to design one, or start from a blank page.</p>
      <button type="button" disabled={busy} onClick={create}>{busy ? "Creating…" : "Create a first page"}</button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

const Icon = ({ d, fill }: { d: string; fill?: boolean }) => (
  <svg aria-hidden="true" viewBox="0 0 16 16" fill={fill ? "currentColor" : "none"} stroke={fill ? "none" : "currentColor"} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d={d} />
  </svg>
);

/**
 * The canvas: one tab (flow) of pages as live frames the user drags, resizes and arranges freely. Design mode keeps
 * the previews inert so a click selects an element (or comments on it) and a drag moves the frame; Preview mode
 * hands the pointer to the pages so they scroll and respond like the real app.
 */
export function Canvas({
  generationSettings,
  visible,
  flow,
  files,
  mode,
  interact,
  onInteract,
  onToolChange,
  onElementSelect,
  onOpen,
  onSave,
  otherFlows,
  onMoveToFlow,
  onToast,
  onFrameLoad,
  onNewTab,
  picks,
  onPicks,
  reviewFocus,
  reviewActive,
  runningPages,
  onEmptyClick,
  focusRequest,
  onFocused,
}: {
  generationSettings: { agent: { id: string }; theme: string };
  visible: boolean;
  flow: Flow | null;
  files: string[];
  mode: ViewerMode;
  interact: boolean;
  onInteract: (on: boolean) => void;
  onToolChange: (tool: "select" | "comment") => void;
  onElementSelect: (element: BoardElement | null) => void;
  onOpen: (page: string) => void;
  onSave: (flow: string, frames: FlowFrame[], previous: FlowFrame[]) => void;
  otherFlows?: { id: string; title: string }[];
  onMoveToFlow?: (sourceId: string, targetId: string, frameIds: string[]) => Promise<boolean>;
  onToast?: (msg: string) => void;
  onFrameLoad: (f: HTMLIFrameElement) => void;
  onNewTab: () => void;
  picks: ReviewPick[];
  onPicks: (picks: ReviewPick[]) => void;
  reviewFocus: ReviewFocus | null;
  reviewActive: boolean;
  runningPages?: Set<string>;
  onEmptyClick?: () => void;
  focusRequest: { flow: string; frame: string } | null;
  onFocused: () => void;
}) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const pickedFrame = useRef<HTMLIFrameElement | null>(null);
  const position = useRef({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  const space = useRef(false);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  /** The two-finger pinch's baseline (finger spread, midpoint, camera), reset whenever the finger count changes. */
  const pinch = useRef<{ d: number; mx: number; my: number; z: number; x: number; y: number } | null>(null);
  const dragged = useRef(false);
  const busy = useRef(false);
  const obsRef = useRef<IntersectionObserver | null>(null);
  const iframesRef = useRef<Set<HTMLIFrameElement>>(new Set());
  const [hand, setHand] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const selected = picks.find((p) => !p.elementId)?.frameId ?? null;
  const setSelected = (id: string | null) => onPicks(id ? [{ frameId: id, label: frameTitle(framesRef.current.find((f) => f.id === id)!) }] : []);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [blockedMsg, setBlockedMsg] = useState<string | null>(null);
  const [guides, setGuides] = useState<SnapGuide[]>([]);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const marqueeStart = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const historyRef = useRef(new FlowHistory<FlowFrame>());
  const [, setHistTick] = useState(0);
  const [lockedIds, setLockedIds] = useState<Set<string>>(() => new Set());
  const [dimW, setDimW] = useState("");
  const [dimH, setDimH] = useState("");
  const [reviewBoxes, setReviewBoxes] = useState<Box[]>([]);
  const reviewCamera = useRef<number | null>(null);
  const [hover, setHover] = useState<Box | null>(null);
  const [pickedBoxes, setPickedBoxes] = useState<Box[]>([]);
  const picked = pickedBoxes.at(-1) ?? null;
  const [zoom, setZoom] = useState(1);
  const [zoomMenu, setZoomMenu] = useState(false);
  const [resetCounts, setResetCounts] = useState<Record<string, number>>({});
  const [invalidatedSelection, setInvalidatedSelection] = useState(false);
  const [pickNav, setPickNav] = useState<{ canParent: boolean; canChild: boolean }>({ canParent: false, canChild: false });
  const childTrail = useRef<Element[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [comment, setComment] = useState<(BoardElement & { box: Box | null }) | null>(null);
  const [adding, setAdding] = useState(false);
  const [openStackId, setOpenStackId] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [more, setMore] = useState(false);
  /** Closes the Add page / menu / more / zoom panels and returns focus to the button that opened them. */
  const closeSurface = useCallback((returnTo: ".cv-menu-btn" | ".cv-zoom-btn" = ".cv-menu-btn") => {
    setAdding(false); setMenu(false); setMore(false); setZoomMenu(false);
    document.querySelector<HTMLElement>(returnTo)?.focus();
  }, []);
  const [frames, setFramesState] = useState<FlowFrame[]>(flow?.frames ?? []);
  const framesRef = useRef(frames);
  const flowId = flow?.id ?? null;
  const cameraKey = `cd-cv-camera:${flowId}`;
  const lockKey = `cd-cv-locked:${flowId}`;

  useEffect(() => {
    try {
      const saved = JSON.parse(lsGet(lockKey) || "[]");
      setLockedIds(new Set(Array.isArray(saved) ? saved.filter((x): x is string => typeof x === "string") : []));
    } catch { setLockedIds(new Set()); }
  }, [lockKey]);

  const toggleLockSelected = () => {
    if (!selectedFrameIds.length) return;
    const allLocked = selectedFrameIds.every((id) => lockedIds.has(id));
    const next = new Set(lockedIds);
    for (const id of selectedFrameIds) {
      if (allLocked) next.delete(id);
      else next.add(id);
    }
    setLockedIds(next);
    if (flowId) lsSet(lockKey, JSON.stringify([...next]));
  };

  /** The server copy wins unless the user is mid-drag; our own saves come back identical. */
  useEffect(() => {
    if (busy.current) return;
    const incoming = flow?.frames ?? [];
    if (flow?.id) {
      if (historyRef.current.syncExternal(flow.id, incoming)) setHistTick((t) => t + 1);
    }
    framesRef.current = incoming;
    setFramesState(incoming);
  }, [flow]);

  const setFrames = (next: FlowFrame[]) => {
    framesRef.current = next;
    setFramesState(next);
  };
  const save = (next: FlowFrame[], previous: FlowFrame[], recordHistory = true) => {
    if (!flowId) return;
    if (recordHistory) {
      historyRef.current.record(flowId, previous, next);
      setHistTick((t) => t + 1);
    }
    onSave(flowId, next, previous);
  };

  const clearPick = useCallback(() => {
    childTrail.current = [];
    setInvalidatedSelection(false);
    const frame = pickedFrame.current;
    if (!frame) return;
    frame.contentDocument?.dispatchEvent(new Event("cd-board-clear"));
    pickedFrame.current = null;
    onElementSelect(null);
  }, [onElementSelect]);

  const closeComment = useCallback(() => {
    if (document.activeElement?.closest(".board-comment")) viewportRef.current?.focus({ preventScroll: true });
    setComment(null);
  }, []);

  const applyZoom = (z: number) => {
    zoomRef.current = z;
    setZoom((old) => Math.round(old * 100) === Math.round(z * 100) ? old : z);
    const canvas = canvasRef.current;
    if (canvas) {
      // A transform, not CSS zoom: WebKit lays out iframes under a zoomed ancestor at the wrong size (bug 301148).
      canvas.style.transform = `scale(${z})`;
      canvas.style.setProperty("--z", String(Math.max(z, 0.1)));
    }
  };

  const panTo = (x: number, y: number, persist = true) => {
    position.current = { x, y };
    if (persist && flowId) lsSet(cameraKey, JSON.stringify({ x, y, zoom: zoomRef.current }));
    if (canvasRef.current?.parentElement) canvasRef.current.parentElement.style.translate = `${x}px ${y}px`;
  };

  /** A camera that was only fitted is not stored; a reload after a daemon restart must still come back to it. */
  useEffect(() => {
    const keep = () => { if (visible) panTo(position.current.x, position.current.y); };
    addEventListener("cd-save-view", keep);
    return () => removeEventListener("cd-save-view", keep);
  }, [visible, cameraKey]);

  const setZoomAt = (z: number, x?: number, y?: number, dx = 0, dy = 0) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const next = Math.max(0.02, Math.min(16, z));
    const ratio = next / zoomRef.current;
    const cx = x ?? viewport.clientWidth / 2, cy = y ?? viewport.clientHeight / 2;
    const from = position.current;
    applyZoom(next);
    panTo(cx + (from.x - cx) * ratio + dx, cy + (from.y - cy) * ratio + dy);
  };
  const setZoomAtRef = useRef(setZoomAt);
  setZoomAtRef.current = setZoomAt;

  const stepZoom = (dir: 1 | -1) => {
    const cur = zoomRef.current, eps = 0.005;
    const next = dir > 0
      ? ZOOM_STEPS.find((z) => z > cur + eps) ?? cur * 1.25
      : [...ZOOM_STEPS].reverse().find((z) => z < cur - eps) ?? cur / 1.25;
    setZoomAt(next);
  };

  /** Centres a canvas rectangle (canvas units) and zooms to fit it, leaving room for the labels and toolbars. */
  const fitRect = (x: number, y: number, w: number, h: number, maxZoom: number, persist = true, review = false) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const vr = viewport.getBoundingClientRect();
    const cornerEl = document.querySelector(".review-corner");
    const cornerRect = cornerEl && cornerEl.getClientRects().length ? cornerEl.getBoundingClientRect() : undefined;
    const panel = review ? cornerRect : undefined;
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight - (panel ? panel.height + 24 : 0);
    // Room above for the floating mode switch, left for the vertical toolbar, and below for the bottom-center review dock or bottom-right chat card.
    const left = 58, right = review ? 32 : 6;
    const top = 64;
    let bottom = review ? 24 : 112;
    let z = Math.max(0.02, Math.min(maxZoom, (vw - left - right) / Math.max(1, w), (vh - top - bottom) / Math.max(1, h)));
    let px = left + (vw - left - right - w * z) / 2 - x * z;
    let py = top + (vh - top - bottom - h * z) / 2 - y * z;
    // If the fitted frame's bottom-right resize handle would sit behind a minimized corner chat card, lift it clear of the card.
    if (!review && cornerEl?.classList.contains("minimized") && cornerRect && cornerRect.height > 0 && cornerRect.width > 0) {
      const seX = vr.left + px + (x + w) * z;
      const seY = vr.top + py + (y + h) * z;
      if (seX + 12 >= cornerRect.left && seY + 12 >= cornerRect.top) {
        bottom = Math.max(bottom, Math.ceil(vr.bottom - cornerRect.top) + 28);
        z = Math.max(0.02, Math.min(maxZoom, (vw - left - right) / Math.max(1, w), (vh - top - bottom) / Math.max(1, h)));
        px = left + (vw - left - right - w * z) / 2 - x * z;
        py = top + (vh - top - bottom - h * z) / 2 - y * z;
      }
    }
    applyZoom(z);
    panTo(px, py, persist);
  };

  const fit = (only?: FlowFrame[], persist = true) => {
    const list = only ?? framesRef.current;
    if (!list.length) {
      applyZoom(1);
      panTo(64, 64, persist);
      return;
    }
    const x0 = Math.min(...list.map((f) => f.x)), y0 = Math.min(...list.map((f) => f.y));
    const x1 = Math.max(...list.map((f) => f.x + f.w)), y1 = Math.max(...list.map((f) => f.y + f.h));
    fitRect(x0, y0, x1 - x0, y1 - y0, only ? 4 : 1, persist);
  };

  const focusFrame = (id: string) => {
    const f = framesRef.current.find((x) => x.id === id);
    if (!f) return;
    setSelected(id);
    fit([f]);
  };

  /** Phones start on the first frame (the whole tab is too small to read there); wider screens fit every frame. */
  const fitInitial = () => fit(matchMedia("(max-width: 700px)").matches ? framesRef.current.slice(0, 1) : undefined, false);

  // Restore the tab's camera, or fit its frames the first time it opens.
  useLayoutEffect(() => {
    if (!visible) return;
    let saved: { x: number; y: number; zoom: number } | null = null;
    try {
      const c = JSON.parse(lsGet(cameraKey) || "null");
      if (Number.isFinite(c?.x) && Number.isFinite(c?.y) && c.zoom >= 0.02 && c.zoom <= 16) saved = c;
    } catch { /* an invalid saved view falls back to Fit */ }
    if (saved) {
      applyZoom(saved.zoom);
      panTo(saved.x, saved.y, false);
      return;
    }
    fitInitial();
    const viewport = viewportRef.current;
    if (!viewport) return;
    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => { if (!lsGet(cameraKey)) fitInitial(); });
    });
    observer.observe(viewport);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [visible, cameraKey, frames.length === 0]);

  useEffect(() => {
    setBlocked(null);
    setBlockedMsg(null);
    setGuides([]);
    setMarquee(null);
    marqueeStart.current = null;
    setRenaming(null);
    setAdding(false);
    setMenu(false);
    setMore(false);
    setZoomMenu(false);
    pointers.current.clear();
    pinch.current = null;
    viewportRef.current?.classList.remove("panning");
    dragged.current = false;
    space.current = false;
    setSpaceHeld(false);
    closeComment();
    clearPick();
  }, [visible, flowId, closeComment, clearPick]);

  useEffect(() => {
    setHand(false);
    if (mode !== "comment") closeComment();
  }, [mode, closeComment]);

  const interactRef = useRef(interact);
  interactRef.current = interact;
  useEffect(() => {
    for (const f of iframesRef.current) {
      try { f.contentDocument?.documentElement.classList.toggle("__cd-live", interact); } catch {}
    }
    if (interact) {
      closeComment();
      clearPick();
    }
  }, [interact, closeComment, clearPick]);

  // Previews load as they come near the viewport.
  useEffect(() => {
    if (!visible || !viewportRef.current) return;
    const obs = new IntersectionObserver(
      (es) => es.forEach((e) => {
        const el = e.target as HTMLIFrameElement;
        if (e.isIntersecting && !el.src && el.dataset.src) {
          el.src = el.dataset.src;
          obs.unobserve(el);
        }
      }),
      { root: viewportRef.current, rootMargin: "800px" }
    );
    obsRef.current = obs;
    for (const el of iframesRef.current) if (!el.src && el.dataset.src) obs.observe(el);
    return () => {
      obs.disconnect();
      obsRef.current = null;
    };
  }, [visible, flowId]);

  const registerFrame = useCallback<React.RefCallback<HTMLIFrameElement>>((el) => {
    if (!el) return;
    iframesRef.current.add(el);
    if (obsRef.current && !el.src && el.dataset.src) obsRef.current.observe(el);
    return () => {
      obsRef.current?.unobserve(el);
      iframesRef.current.delete(el);
    };
  }, []);

  /** In Preview the page gets the wheel; a pinch (ctrl+wheel) inside it still zooms the canvas instead of the page. */
  const frameLoaded = (f: HTMLIFrameElement) => {
    onFrameLoad(f);
    try {
      f.contentDocument?.documentElement.classList.toggle("__cd-live", interactRef.current);
      f.contentWindow?.addEventListener("wheel", (e: WheelEvent) => {
        if (!(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        const vr = viewportRef.current?.getBoundingClientRect(), fr = f.getBoundingClientRect();
        if (!vr) return;
        const s = fr.width / Math.max(1, f.clientWidth);
        const d = Math.max(-40, Math.min(40, e.deltaY * (e.deltaMode === 1 ? 16 : 1)));
        setZoomAtRef.current(zoomRef.current * Math.exp(-d / 100), fr.left + e.clientX * s - vr.left, fr.top + e.clientY * s - vr.top);
      }, { passive: false });
    } catch { /* cross-origin preview: nothing to forward */ }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    setMenu(false);
    setMore(false);
    setZoomMenu(false);
    const touch = e.pointerType === "touch";
    const onEmpty = !(e.target as Element).closest(".frame,.cv-toolbar,.cv-add,.cv-menu-wrap,.cv-head,.cv-more,.cv-sel-bar,.cv-layout-bar,.board-comment");
    if (onEmpty && e.shiftKey && e.button === 0 && !space.current && !hand && !interact && !touch) {
      const vp = viewportRef.current;
      if (vp) {
        e.preventDefault();
        const r = vp.getBoundingClientRect();
        const cx = (e.clientX - r.left - position.current.x) / zoomRef.current;
        const cy = (e.clientY - r.top - position.current.y) / zoomRef.current;
        marqueeStart.current = { x: cx, y: cy, pointerId: e.pointerId };
        dragged.current = false;
        setMarquee({ x: cx, y: cy, w: 0, h: 0 });
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
    }
    const pan = e.button === 1 || (e.button === 0 && (space.current || hand || touch || (onEmpty && !e.shiftKey)));
    if (!pointers.current.size) dragged.current = false;
    if (!pan) return;
    if (!touch) e.preventDefault();
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    pinch.current = null;
    // Defer capture on touch so a stationary tap still reaches its original target.
    if (!touch || pointers.current.size > 1) {
      for (const id of pointers.current.keys()) e.currentTarget.setPointerCapture(id);
      dragged.current = pointers.current.size > 1;
    }
  };

  /** Figma-style hover: outline the element under a mouse pointer in Design mode. */
  const lastHover = useRef<React.PointerEvent<HTMLDivElement> | null>(null);
  const trackHover = (e: React.PointerEvent<HTMLDivElement>, up = e.ctrlKey || e.metaKey) => {
    lastHover.current = e;
    const target = e.target as Element;
    const card = !interact && !hand && !space.current && e.pointerType === "mouse" && !e.buttons && !pointers.current.size
      ? target.closest(".frame-body")?.closest<HTMLElement>("[data-frame]") : null;
    const el = card ? elementAt(card, e.clientX, e.clientY, up) : null;
    const next = card && el ? boxOf(card.dataset.frame!, el) : null;
    setHover((h) => sameBox(h, next) ? h : next);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (marqueeStart.current && marqueeStart.current.pointerId === e.pointerId) {
      const vp = viewportRef.current;
      if (!vp) return;
      const r = vp.getBoundingClientRect();
      const cx = (e.clientX - r.left - position.current.x) / zoomRef.current;
      const cy = (e.clientY - r.top - position.current.y) / zoomRef.current;
      const w = cx - marqueeStart.current.x, h = cy - marqueeStart.current.y;
      if (Math.hypot(w * zoomRef.current, h * zoomRef.current) >= 4) dragged.current = true;
      setMarquee({ x: marqueeStart.current.x, y: marqueeStart.current.y, w, h });
      return;
    }
    trackHover(e);
    const points = pointers.current;
    const previous = points.get(e.pointerId);
    if (!previous) return;
    const current = { x: e.clientX, y: e.clientY };
    const dx = current.x - previous.x, dy = current.y - previous.y;
    if (!dragged.current && Math.hypot(dx, dy) < 4) return;
    dragged.current = true;
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.classList.add("panning");
    const r = e.currentTarget.getBoundingClientRect();
    const spread = () => {
      const [a, b] = [...points.values()];
      return { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2 - r.left, my: (a.y + b.y) / 2 - r.top };
    };
    // The baseline is taken before this move lands, from where both fingers were when the pinch began.
    if (points.size === 2 && !pinch.current) {
      const s = spread();
      pinch.current = { ...s, d: Math.max(1, s.d), z: zoomRef.current, ...position.current };
    }
    points.set(e.pointerId, current);
    if (points.size === 2 && pinch.current) {
      // Zoom by the spread since the pinch began and keep the canvas point under the starting midpoint under the
      // moving one, so steps never compound and fingers moving together only pan.
      const p = pinch.current, { d, mx, my } = spread();
      applyZoom(Math.max(0.02, Math.min(16, p.z * d / p.d)));
      const ratio = zoomRef.current / p.z;
      panTo(mx - (p.mx - p.x) * ratio, my - (p.my - p.y) * ratio);
    } else if (points.size === 1) {
      panTo(position.current.x + dx, position.current.y + dy);
    }
  };

  const endPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.type === "lostpointercapture" && e.target !== e.currentTarget) return;
    if (marqueeStart.current && marqueeStart.current.pointerId === e.pointerId) {
      const start = marqueeStart.current;
      marqueeStart.current = null;
      const vp = viewportRef.current;
      if (vp && dragged.current) {
        const r = vp.getBoundingClientRect();
        const cx = (e.clientX - r.left - position.current.x) / zoomRef.current;
        const cy = (e.clientY - r.top - position.current.y) / zoomRef.current;
        const hitIds = marqueeSelect(framesRef.current, { x: start.x, y: start.y, w: cx - start.x, h: cy - start.y });
        clearPick();
        onPicks(hitIds.map((id) => {
          const f = framesRef.current.find((x) => x.id === id)!;
          return { frameId: f.id, label: frameTitle(f) };
        }));
      }
      setMarquee(null);
      return;
    }
    if (pointers.current.delete(e.pointerId)) pinch.current = null;
    if (!pointers.current.size) e.currentTarget.classList.remove("panning");
  };

  /** Drag a frame by its label (any mode) or its body (Design, select tool); a click without movement selects it. */
  const startMove = (id: string, body: boolean) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || space.current || hand || (body && e.pointerType === "touch")) return;
    if ((e.target as Element).closest("button,input")) return;
    e.stopPropagation();
    const el = e.currentTarget;
    const f0 = framesRef.current.find((f) => f.id === id);
    if (!f0) return;
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX, y0 = e.clientY;
    const initial = framesRef.current;
    const ids = new Set(picks.filter((p) => !p.elementId).map((p) => p.frameId));
    const keptGroup = ids.has(id);
    if (!keptGroup) ids.clear();
    ids.add(id);
    const movable = [...ids].filter((fid) => !lockedIds.has(fid));
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    let moved = false;
    dragged.current = false;
    busy.current = true;
    document.body.classList.add("drag");
    const move = (m: PointerEvent) => {
      if (m.pointerId !== e.pointerId) return;
      if (!moved && Math.hypot(m.clientX - x0, m.clientY - y0) < 4) return;
      if (!movable.length) {
        setBlocked(id);
        setBlockedMsg("Locked frame cannot move");
        return;
      }
      if (!moved) {
        moved = true;
        dragged.current = true;
        if (!keptGroup) setSelected(id);
      }
      const z = zoomRef.current;
      const rawX = (m.clientX - x0) / z, rawY = (m.clientY - y0) / z;
      const snapped = snapMove(initial, movable, rawX, rawY, 8 / Math.max(z, 0.25), m.altKey);
      const res = moveGroup(initial, movable, snapped.dx, snapped.dy);
      setGuides(res.ok ? snapped.guides : []);
      setBlocked(res.ok ? null : id);
      setBlockedMsg(res.ok ? null : "reason" in res ? res.reason : "Blocked by a nearby frame.");
      if (res.ok) setFrames(res.frames);
    };
    const up = (end: PointerEvent) => {
      if (end.pointerId !== e.pointerId) return;
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", up);
      document.body.classList.remove("drag");
      busy.current = false;
      setBlocked(null);
      setBlockedMsg(null);
      setGuides([]);
      if (moved) save(framesRef.current, initial);
      else if (!body) { clearPick(); onPicks(changeSelection(picks, { frameId: id, label: frameTitle(f0) }, additive)); }
    };
    // On window, not the element: capture can be dropped mid-drag when the frame re-renders as selected.
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
  };

  const startResize = (id: string, dx: number, dy: number) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    const f0 = framesRef.current.find((f) => f.id === id);
    if (!f0) return;
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX, y0 = e.clientY;
    const initial = framesRef.current;
    const targets = selectedFrameIds.includes(id) && selectedFrameIds.length > 1
      ? selectedFrameIds.filter((fid) => !lockedIds.has(fid))
      : lockedIds.has(id) ? [] : [id];
    if (!targets.length) {
      onToast?.("Locked frame cannot resize.");
      return;
    }
    busy.current = true;
    document.body.classList.add("drag");
    const move = (m: PointerEvent) => {
      if (m.pointerId !== e.pointerId) return;
      const z = zoomRef.current;
      const dw = dx ? Math.round((m.clientX - x0) / z) : undefined;
      const dh = dy ? Math.round((m.clientY - y0) / z) : undefined;
      const res = resizeGroup(initial, targets, { dw, dh });
      setBlocked(res.ok ? null : id);
      setBlockedMsg(res.ok ? null : "reason" in res ? res.reason : "Resize blocked by a nearby frame.");
      if (res.ok) setFrames(res.frames);
    };
    const up = (end: PointerEvent) => {
      if (end.pointerId !== e.pointerId) return;
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", up);
      document.body.classList.remove("drag");
      busy.current = false;
      setBlocked(null);
      setBlockedMsg(null);
      save(framesRef.current, initial);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
  };

  /** One size for every frame of the tab; positions scale with it so a row of frames keeps its gaps. */
  const applySize = ([w, h]: [number, number]) => {
    const list = framesRef.current;
    const next = list.map((f) => ({
      ...f,
      x: Math.round(f.x * (w + GAP) / (f.w + GAP)),
      y: Math.round(f.y * (h + GAP) / (f.h + GAP)),
      w,
      h,
    }));
    if (!legalPlacement(list, next)) { onToast?.("Frame size blocked by a nearby frame."); return; }
    setFrames(next);
    save(next, list);
    requestAnimationFrame(() => fit());
  };

  const addFrame = (page: string, title?: string, size?: { w: number; h: number }) => {
    const list = framesRef.current;
    const last = list.at(-1);
    const f: FlowFrame = {
      id: uniqueId(list, (title || page.split("/").pop()!.replace(/\.(tsx|html)(#.*)?$/, ""))),
      page,
      ...(title ? { title } : {}),
      ...nextSlot(list),
      w: size?.w ?? last?.w ?? DEFAULT_SIZE[0],
      h: size?.h ?? last?.h ?? DEFAULT_SIZE[1],
    };
    const next = [...list, f];
    setFrames(next);
    save(next, list);
    setAdding(false);
    return f;
  };

  const selectedFrameIds = useMemo(() => [...new Set(picks.filter((p) => !p.elementId).map((p) => p.frameId))], [picks]);

  useEffect(() => {
    const first = frames.find((f) => f.id === selectedFrameIds[0]);
    setDimW(first ? String(first.w) : "");
    setDimH(first ? String(first.h) : "");
  }, [selectedFrameIds, frames]);

  const sharedFiles = useMemo(() => {
    const counts = new Map<string, number>();
    for (const f of frames) {
      const file = splitState(f.page)[0];
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([file]) => file));
  }, [frames]);

  const canUndo = !!flowId && historyRef.current.canUndo(flowId);
  const canRedo = !!flowId && historyRef.current.canRedo(flowId);

  const undoLayout = () => {
    if (!flowId) return;
    const current = framesRef.current;
    const prev = historyRef.current.undo(flowId, current);
    if (!prev) return;
    setHistTick((t) => t + 1);
    setFrames(prev);
    save(prev, current, false);
  };

  const redoLayout = () => {
    if (!flowId) return;
    const current = framesRef.current;
    const next = historyRef.current.redo(flowId, current);
    if (!next) return;
    setHistTick((t) => t + 1);
    setFrames(next);
    save(next, current, false);
  };

  const nudgeSelected = (dx: number, dy: number) => {
    const movable = selectedFrameIds.filter((id) => !lockedIds.has(id));
    if (!movable.length) { onToast?.("Selected frame is locked."); return; }
    const initial = framesRef.current;
    const res = moveGroup(initial, movable, dx, dy);
    if (!res.ok) { onToast?.("reason" in res ? res.reason : "Blocked by a nearby frame."); return; }
    setFrames(res.frames);
    save(res.frames, initial);
  };

  const alignSelected = (alignMode: AlignMode) => {
    const movable = selectedFrameIds.filter((id) => !lockedIds.has(id));
    if (movable.length < 2) { onToast?.("Select at least two unlocked frames to align."); return; }
    const initial = framesRef.current;
    const res = alignFrames(initial, movable, alignMode);
    if (!res.ok) { onToast?.("reason" in res ? res.reason : "Alignment blocked."); return; }
    setFrames(res.frames);
    save(res.frames, initial);
  };

  const distributeSelected = (axis: DistributeAxis) => {
    const movable = selectedFrameIds.filter((id) => !lockedIds.has(id));
    if (movable.length < 3) { onToast?.("Select at least three unlocked frames to distribute."); return; }
    const initial = framesRef.current;
    const res = distributeFrames(initial, movable, axis);
    if (!res.ok) { onToast?.("reason" in res ? res.reason : "Distribution blocked."); return; }
    setFrames(res.frames);
    save(res.frames, initial);
  };

  const applyCustomSize = () => {
    const w = Number(dimW), h = Number(dimH);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 200 || h < 200 || w > 4000 || h > 4000) {
      onToast?.("Dimensions must be between 200 and 4000 px.");
      return;
    }
    const movable = selectedFrameIds.filter((id) => !lockedIds.has(id));
    if (!movable.length) { onToast?.("Selected frame is locked."); return; }
    const initial = framesRef.current;
    const res = resizeGroup(initial, movable, { w, h });
    if (!res.ok) { onToast?.("reason" in res ? res.reason : "Resize blocked."); return; }
    setFrames(res.frames);
    save(res.frames, initial);
  };

  /** Duplicates selected frames into new flow entries referencing the same source page; never touches source files. */
  const duplicateSelected = () => {
    const list = framesRef.current;
    const chosen = list.filter((f) => selectedFrameIds.includes(f.id));
    if (!chosen.length) return;
    const created: FlowFrame[] = [];
    let all = [...list];
    const minX = Math.min(...chosen.map((f) => f.x));
    const minY = Math.min(...chosen.map((f) => f.y));
    const slot = nextSlot(list);
    for (const f of chosen) {
      const copy: FlowFrame = {
        ...f,
        id: uniqueId(all, f.title || f.id),
        x: slot.x + (f.x - minX),
        y: slot.y + (f.y - minY),
        ...(f.stack ? { stack: f.stack.map((s) => ({ ...s })) } : {}),
      };
      created.push(copy);
      all = [...all, copy];
    }
    setFrames(all);
    save(all, list);
    onPicks(created.map((f) => ({ frameId: f.id, label: frameTitle(f) })));
    onToast?.(`Duplicated ${created.length} frame${created.length === 1 ? "" : "s"} — references the same source file.`);
  };

  const removeFrames = (ids: string[]) => {
    if (ids.length === 1) { removeFrame(ids[0]); return; }
    const idSet = new Set(ids);
    const list = framesRef.current;
    const takes = list.filter((f) => idSet.has(f.id) && isTake(f));
    const normalIds = new Set(ids.filter((id) => !takes.some((t) => t.id === id)));
    if (normalIds.size) {
      const next = list.filter((f) => !normalIds.has(f.id));
      setFrames(next);
      save(next, list);
    }
    for (const take of takes) removeFrame(take.id);
    onPicks(picks.filter((p) => !idSet.has(p.frameId)));
  };

  const stackSelected = () => {
    const list = framesRef.current;
    const chosen = list.filter((f) => selectedFrameIds.includes(f.id));
    if (chosen.length < 2) return;
    const first = chosen[0];
    const stack: StackItem[] = chosen.flatMap((f) =>
      f.stack && f.stack.length > 1
        ? f.stack
        : [{ page: f.page, title: frameTitle(f) }]
    );
    const merged: FlowFrame = {
      id: first.id,
      page: stack[0].page,
      title: frameTitle(first),
      x: first.x,
      y: first.y,
      w: first.w,
      h: first.h,
      stack,
      ...(first.originalPage ? { originalPage: first.originalPage } : {}),
    };
    const drop = new Set(chosen.slice(1).map((f) => f.id));
    const next = list.filter((f) => !drop.has(f.id)).map((f) => (f.id === first.id ? merged : f));
    setFrames(next);
    save(next, list);
    onPicks([{ frameId: merged.id, label: frameTitle(merged) }]);
    onToast?.(`Stacked ${stack.length} pages.`);
  };

  const unstackFrame = (id: string) => {
    const list = framesRef.current;
    const target = list.find((f) => f.id === id);
    if (!target?.stack || target.stack.length < 2) return;
    const others = list.filter((f) => f.id !== id);
    const expanded: FlowFrame[] = [];
    for (let i = 0; i < target.stack.length; i++) {
      const item = target.stack[i];
      const slot = i === 0 ? { x: target.x, y: target.y } : nextSlot([...others, ...expanded]);
      const nextId = i === 0 ? target.id : uniqueId([...others, ...expanded], item.title || item.page.split("/").pop()!.replace(/\.(tsx|html)$/, ""));
      const title = item.page === target.originalPage ? target.title : item.title;
      expanded.push({ id: nextId, page: item.page, ...(title ? { title } : {}), x: slot.x, y: slot.y, w: target.w, h: target.h });
    }
    const next = [...others, ...expanded];
    setFrames(next);
    save(next, list);
    onPicks(expanded.map((f) => ({ frameId: f.id, label: frameTitle(f) })));
    onToast?.(`Unstacked ${expanded.length} pages.`);
  };

  const removeFrame = (id: string) => {
    const list = framesRef.current;
    const next = list.filter((f) => f.id !== id);
    const take = list.find((f) => f.id === id);
    if (take && isTake(take) && flowId) {
      // A rejected take also loses its copied sources, so the server removes the frame and the files together.
      reviewAPI(`/${flowId}/discard`, { frameId: id }).then(({ frames }) => {
        setFrames(frames);
        onToast?.(`Discarded alternatives for ${frameTitle(take)}.`);
      }).catch((e: Error) => onToast?.(e.message));
    } else {
      setFrames(next);
      save(next, list);
    }
    onPicks(picks.filter((p) => p.frameId !== id));
  };

  const renameFrame = (id: string, title: string) => {
    setRenaming(null);
    const t = title.trim();
    const list = framesRef.current;
    const next = list.map((f) => f.id !== id ? f : { ...f, ...(t ? { title: t } : { title: undefined }) });
    setFrames(next);
    save(next, list);
  };

  const openSelected = () => {
    const f = framesRef.current.find((x) => x.id === (selected ?? picked?.frame));
    if (!f) return;
    if (f.originalPage || (f.stack && f.stack.length > 1)) setOpenStackId(f.id);
    else onOpen(f.page);
  };

  const iframeFor = (id: string) => viewportRef.current?.querySelector<HTMLIFrameElement>(
    `[data-frame="${CSS.escape(id)}"] iframe`
  );

  /** Remounts the frame's iframe at its saved page + #state, clearing any in-preview navigation, inputs, and scroll. */
  const resetFrame = (id: string) => {
    setResetCounts((counts) => ({ ...counts, [id]: (counts[id] ?? 0) + 1 }));
  };
  const resetAllFrames = () => {
    setResetCounts((counts) => {
      const next = { ...counts };
      for (const f of framesRef.current) next[f.id] = (next[f.id] ?? 0) + 1;
      return next;
    });
  };
  const reloadFrame = (id: string) => {
    const iframe = iframeFor(id);
    try { iframe?.contentWindow?.location.reload(); } catch {}
  };

  /** Picks a specific stamped element inside a frame, keeping overlay.js, chat selection, and review picks in sync. */
  const selectElement = (frameId: string, element: Element, additive = false): boolean => {
    const iframe = iframeFor(frameId);
    const preview = iframe?.contentDocument;
    if (!iframe || !preview) return false;
    let found = false;
    element.dispatchEvent(new CustomEvent("cd-board-pick", {
      bubbles: true,
      detail: (value: BoardElement) => {
        if (pickedFrame.current !== iframe) pickedFrame.current?.contentDocument?.dispatchEvent(new Event("cd-board-clear"));
        pickedFrame.current = iframe;
        const node = reviewNodes(preview).find((entry) => entry.element === element)?.node;
        if (node && mode !== "comment") onPicks(changeSelection(picks, {
          frameId, elementId: node.id, label: node.text || node.tag,
        }, additive));
        onElementSelect(value);
        setInvalidatedSelection(false);
        if (mode === "comment") setComment({ ...value, page: value.page + preview.location.hash, box: boxOf(frameId, element) });
        found = true;
      },
    }));
    return found;
  };

  /** Steps the current element selection up to its nearest stamped parent or down to a stamped child. */
  const stepSelection = (dir: "parent" | "child") => {
    const current = [...picks].reverse().find((p) => p.elementId);
    if (!current) return;
    const doc = iframeFor(current.frameId)?.contentDocument;
    if (!doc) return;
    const el = reviewNodes(doc).find(({ node }) => node.id === current.elementId)?.element;
    if (!el) return;
    if (dir === "parent") {
      const parent = el.parentElement?.closest("[data-cd-id]");
      if (!parent) return;
      childTrail.current.push(el);
      selectElement(current.frameId, parent, false);
    } else {
      let next: Element | null = null;
      while (childTrail.current.length) {
        const candidate = childTrail.current.pop()!;
        if (candidate.isConnected && el.contains(candidate) && candidate !== el) { next = candidate; break; }
      }
      next ??= el.querySelector("[data-cd-id]");
      if (next) selectElement(current.frameId, next, false);
    }
  };

  useActions("canvas", () => {
    if (!visible || !flow) return [];
    const none = frames.length ? undefined : "This tab has no frames";
    const unselected = selected || picked ? undefined : "Select a frame first";
    const run: Record<string, [() => void, string?]> = {
      "canvas.select": [() => chooseTool("select")],
      "canvas.hand": [() => setHand(true)],
      "canvas.comment": [() => { onInteract(false); chooseTool("comment"); }],
      "canvas.design": [() => onInteract(false)],
      "canvas.preview": [() => onInteract(true)],
      "canvas.parent": [() => stepSelection("parent"), pickNav.canParent ? undefined : "Select an element with a parent first"],
      "canvas.child": [() => stepSelection("child"), pickNav.canChild ? undefined : "Select an element with a child first"],
      "canvas.resetFrame": [() => { const id = selected ?? picked?.frame; if (id) resetFrame(id); else resetAllFrames(); }, none],
      "canvas.undo": [undoLayout, canUndo ? undefined : "Nothing to undo"],
      "canvas.redo": [redoLayout, canRedo ? undefined : "Nothing to redo"],
      "canvas.duplicate": [duplicateSelected, selectedFrameIds.length ? undefined : "Select a frame first"],
      "canvas.open": [openSelected, unselected],
      "canvas.remove": [() => { if (selectedFrameIds.length) removeFrames(selectedFrameIds); }, selectedFrameIds.length ? undefined : "Select a frame first"],
      "canvas.fitAll": [() => fit(), none],
      "canvas.fitFrame": [() => { const id = selected ?? picked?.frame; if (id) focusFrame(id); }, unselected],
      "canvas.zoom100": [() => setZoomAt(1)],
      "canvas.zoomIn": [() => stepZoom(1)],
      "canvas.zoomOut": [() => stepZoom(-1)],
    };
    return [
      ...SHORTCUTS.filter((s) => run[s.id]).map((s) => ({ id: s.id, label: s.label, group: "Canvas", run: run[s.id][0], disabled: run[s.id][1] })),
      { id: "canvas.add", label: "Add page to this tab", group: "Canvas", run: () => setAdding(true) },
    ];
  });

  /** A search result asked for this frame: show it once its tab is on screen. */
  useEffect(() => {
    if (!visible || !focusRequest || focusRequest.flow !== flowId) return;
    const raf = requestAnimationFrame(() => { focusFrame(focusRequest.frame); onFocused(); });
    return () => cancelAnimationFrame(raf);
  }, [visible, flowId, focusRequest]);

  useEffect(() => { setOpenStackId(null); }, [flowId, visible]);

  const chooseTool = useCallback((tool: "select" | "comment") => {
    setHand(false);
    onToolChange(tool);
  }, [onToolChange]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!visible || !viewport) return;
    const wheel = (e: WheelEvent) => {
      if ((e.target as Element).closest?.(".cv-add,.cv-more,.board-comment")) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewport.clientHeight : 1;
      // Like Figma: two-finger scroll pans in any direction; a trackpad pinch (which browsers send as ctrl+wheel)
      // or Ctrl/⌘ + wheel zooms around the pointer. Each event's step is capped so a mouse notch is not a huge jump.
      if (e.ctrlKey || e.metaKey) {
        const r = viewport.getBoundingClientRect();
        const d = Math.max(-40, Math.min(40, e.deltaY * unit));
        setZoomAt(zoomRef.current * Math.exp(-d / 100), e.clientX - r.left, e.clientY - r.top);
      } else {
        const sideways = e.shiftKey && !e.deltaX;
        panTo(position.current.x - (sideways ? e.deltaY : e.deltaX) * unit,
          position.current.y - (sideways ? 0 : e.deltaY) * unit);
      }
    };
    let previousScale = 1;
    const gestureStart = (e: Event) => {
      e.preventDefault();
      previousScale = 1;
    };
    const gestureChange = (e: Event) => {
      e.preventDefault();
      // iOS Safari also sends pointer events for a touch pinch; those drive the camera, so only a trackpad zooms here.
      if (pointers.current.size) return;
      const { scale, clientX, clientY } = e as MouseEvent & { scale: number };
      const r = viewport.getBoundingClientRect();
      setZoomAt(zoomRef.current * scale / previousScale, clientX - r.left, clientY - r.top);
      previousScale = scale;
    };
    /** Pressing or releasing Ctrl/⌘ moves the hover outline without a pointer move. */
    const reHover = (e: KeyboardEvent) => {
      if ((e.key === "Control" || e.key === "Meta") && lastHover.current) trackHover(lastHover.current, e.ctrlKey || e.metaKey);
    };
    const keyDown = (e: KeyboardEvent) => {
      reHover(e);
      const target = e.target;
      if (e.defaultPrevented || openStackId || (reviewActive && ["enter", "d", "r", "s", "o", "arrowleft", "arrowright", "escape"].includes(e.key.toLowerCase())) || e.isComposing || e.altKey || document.querySelector("dialog[open], [popover]:popover-open, .tab-menu") ||
        (target instanceof HTMLElement && (target.isContentEditable || target.closest("input,textarea,select,.board-comment,.cv-add,.cv-more,.viewer-bar,[role=tab],[role=menu]")))) return;
      const id = shortcutId(e, "canvas");
      const key = e.key.toLowerCase();
      if (id === "canvas.escape" && (picks.length || comment || adding || more || menu || zoomMenu)) {
        if (zoomMenu) { closeSurface(".cv-zoom-btn"); return; }
        else if (menu || more || adding) { closeSurface(); return; }
        else if (comment) closeComment();
        else {
          setSelected(null);
          clearPick();
        }
      } else if (id === "canvas.spacePan") {
        if (target instanceof Element && target.closest("button,a,[role=button]")) return;
        space.current = true;
        setSpaceHeld(true);
      } else if (id === "canvas.hand") setHand(true);
      else if (id === "canvas.select") chooseTool("select");
      else if (id === "canvas.comment") { onInteract(false); chooseTool("comment"); }
      else if (id === "canvas.design") onInteract(false);
      else if (id === "canvas.preview") onInteract(true);
      else if (id === "canvas.parent" && pickNav.canParent) stepSelection("parent");
      else if (id === "canvas.child" && pickNav.canChild) stepSelection("child");
      else if (id === "canvas.resetFrame" && framesRef.current.length) { const frame = selected ?? picked?.frame; if (frame) resetFrame(frame); else resetAllFrames(); }
      else if (id === "canvas.undo" && canUndo) undoLayout();
      else if (id === "canvas.redo" && canRedo) redoLayout();
      else if (id === "canvas.duplicate" && selectedFrameIds.length) duplicateSelected();
      else if (id === "canvas.remove" && selectedFrameIds.length) removeFrames(selectedFrameIds);
      else if (id === "canvas.open" && (selected || picked)) {
        if (target instanceof Element && target.closest("button,a,[role=button]")) return;
        openSelected();
      }
      else if (id === "canvas.fitAll") fit();
      else if (id === "canvas.fitFrame") { const frame = selected ?? picked?.frame; if (frame) focusFrame(frame); }
      else if (id === "canvas.zoom100") setZoomAt(1);
      else if (id === "canvas.zoomIn") stepZoom(1);
      else if (id === "canvas.zoomOut") stepZoom(-1);
      else if (id === "canvas.pan") {
        if (!interact && selectedFrameIds.length > 0) {
          const step = e.shiftKey ? 10 : 1;
          nudgeSelected(key === "arrowleft" ? -step : key === "arrowright" ? step : 0,
            key === "arrowup" ? -step : key === "arrowdown" ? step : 0);
        } else {
          const step = e.shiftKey ? 100 : 20;
          panTo(position.current.x + (key === "arrowleft" ? step : key === "arrowright" ? -step : 0),
            position.current.y + (key === "arrowup" ? step : key === "arrowdown" ? -step : 0));
        }
      } else return;
      e.preventDefault();
    };
    const releaseSpace = () => {
      space.current = false;
      setSpaceHeld(false);
    };
    const keyUp = (e: KeyboardEvent) => { reHover(e); if (e.code === "Space") releaseSpace(); };
    viewport.addEventListener("wheel", wheel, { passive: false });
    viewport.addEventListener("gesturestart", gestureStart);
    viewport.addEventListener("gesturechange", gestureChange);
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", releaseSpace);
    return () => {
      viewport.removeEventListener("wheel", wheel);
      viewport.removeEventListener("gesturestart", gestureStart);
      viewport.removeEventListener("gesturechange", gestureChange);
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", releaseSpace);
    };
  });

  const pickAt = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.detail > 0 && (dragged.current || hand || space.current)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const target = event.target as Element;
    if (target.closest(".cv-toolbar,.cv-add,.cv-more,.cv-menu-wrap,.cv-head,.cv-sel-bar,.cv-layout-bar,.board-comment")) return;
    const card = target.closest<HTMLElement>("[data-frame]");
    if (!card) {
      closeComment();
      setSelected(null);
      clearPick();
      onEmptyClick?.();
      return;
    }
    if (target.closest(".frame-label,.rz")) return;
    const frameObj = framesRef.current.find((f) => f.id === card.dataset.frame);
    if (frameObj?.stack && frameObj.stack.length > 1 && mode !== "comment" && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      setOpenStackId(frameObj.id);
      return;
    }
    if (interact || (mode === "comment" && comment)) return;
    // A click inside a frame picks the element under it; the frame itself is selected from its label.
    const up = event.ctrlKey || event.metaKey;
    const additive = event.shiftKey;
    viewportRef.current?.focus({ preventScroll: true });

    const frame = card.querySelector("iframe");
    const preview = frame?.contentDocument;
    if (preview && frame && event.detail > 0) {
      const element = elementAt(card, event.clientX, event.clientY, up)
        ?? (mode === "comment" ? preview.querySelector("[data-cd-id]") : null);
      if (element) {
        childTrail.current = [];
        if (selectElement(card.dataset.frame!, element, additive)) return;
      }
    }
    if (mode === "comment" && card.dataset.screen) {
      const page = card.dataset.screen;
      const el: BoardElement = {
        page, file: splitState(page)[0], cdId: "1:1", uses: [], selector: "body", tag: "screen",
        text: card.querySelector(".frame-name")?.textContent || page, size: "",
      };
      onElementSelect(el);
      setComment({ ...el, box: null });
      return;
    }
    clearPick();
    const frameEntry = framesRef.current.find((f) => f.id === card.dataset.frame);
    if (frameEntry) onPicks(changeSelection(picks, { frameId: frameEntry.id, label: frameTitle(frameEntry) }, additive || up));
  };

  useLayoutEffect(() => {
    const elements = picks.filter((p) => p.elementId);
    if (!visible || !picks.length) {
      setPickedBoxes([]);
      setInvalidatedSelection(false);
      setPickNav({ canParent: false, canChild: false });
      return;
    }
    const update = () => {
      const groups = new Map<string, ReturnType<typeof reviewNodes>>();
      let stale = picks.some((p) => !framesRef.current.some((f) => f.id === p.frameId));
      let lastEl: Element | null = null;
      const boxes = elements.flatMap((p) => {
        const iframe = iframeFor(p.frameId);
        const doc = iframe?.contentDocument;
        const win = iframe?.contentWindow as (Window & { __cdReady?: boolean }) | null;
        if (!doc) return [];
        if (!groups.has(p.frameId)) groups.set(p.frameId, reviewNodes(doc));
        const el = groups.get(p.frameId)?.find(({ node }) => node.id === p.elementId)?.element;
        if (el) {
          lastEl = el;
          return [boxOf(p.frameId, el)];
        }
        if (doc.readyState === "complete" && win?.__cdReady !== false) stale = true;
        return [];
      });
      setPickedBoxes((old) => old.length === boxes.length && old.every((b, i) => sameBox(b, boxes[i])) ? old : boxes);
      setInvalidatedSelection(stale);
      const canParent = !!lastEl?.parentElement?.closest("[data-cd-id]");
      const canChild = !!lastEl && (childTrail.current.some((c) => c.isConnected && lastEl!.contains(c) && c !== lastEl) || !!lastEl.querySelector("[data-cd-id]"));
      setPickNav((old) => old.canParent === canParent && old.canChild === canChild ? old : { canParent, canChild });
    };
    update();
    const timer = setInterval(update, 160);
    return () => clearInterval(timer);
  }, [visible, picks, frames]);

  useEffect(() => {
    if (!visible || !reviewFocus) {
      setReviewBoxes([]);
      reviewCamera.current = null;
      return;
    }
    const frame = framesRef.current.find((f) => f.id === reviewFocus.frameId);
    if (!frame) { setReviewBoxes([]); return; }
    const iframe = iframeFor(frame.id);
    if (!iframe) { setReviewBoxes([]); return; }
    const wanted = new URL(previewPath(reviewFocus.page ?? frame.page), location.href);
    try {
      if (!iframe.getAttribute("src")) iframe.src = wanted.href;
      else if (iframe.contentWindow?.location.href !== wanted.href) iframe.contentWindow?.location.replace(wanted.href);
    } catch { iframe.src = wanted.href; }
    let center = reviewCamera.current !== reviewFocus.turn;
    if (center) setReviewBoxes([]);
    const simulated = !reviewFocus.original && !!(reviewFocus.changes?.length || reviewFocus.preview);
    const ids = reviewTargetIds(reviewFocus);
    let preview: (() => void) | undefined;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout>;
    /** The frame shows the reviewed page and it has finished rendering (React pages set __cdReady). */
    const rendered = () => {
      try {
        return iframe.contentWindow?.location.href === wanted.href && iframe.contentDocument?.readyState === "complete" &&
          (iframe.contentWindow as Window & { __cdReady?: boolean }).__cdReady !== false;
      } catch { return false; }
    };
    let waited = 0;
    const focus = () => {
      const doc = iframe.contentDocument;
      const matched = doc ? matchReviewElements(doc, reviewFocus, true) : [];
      // A large or slow page is not missing the element: wait for it to render (up to 30s), then retry briefly.
      if (!matched.length && (ids.length || reviewFocus.componentSource) && (rendered() ? ++attempts < 20 : ++waited < 300)) {
        timer = setTimeout(focus, 100);
        return;
      }
      const restores: (() => void)[] = [];
      const boxes: Box[] = [];
      if (matched.length) {
        const r = showProposals(matched, reviewFocus);
        if (r) restores.push(r);
        if (simulated) reviewFocus.onInline?.(!!r);
        if (center) matched[0].scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const primaryBoxes = matched.map((el) => boxOf(frame.id, el));
        boxes.push(...primaryBoxes);
        if (reviewFocus.componentSource) {
          for (const other of framesRef.current) {
            if (other.id === frame.id) continue;
            const otherDoc = iframeFor(other.id)?.contentDocument;
            if (!otherDoc) continue;
            const otherMatched = matchReviewElements(otherDoc, reviewFocus, false);
            if (!otherMatched.length) continue;
            const or = showProposals(otherMatched, reviewFocus);
            if (or) restores.push(or);
            boxes.push(...otherMatched.map((el) => boxOf(other.id, el)));
          }
        }
        if (center) {
          setReviewBoxes(boxes);
          const minX = Math.min(...primaryBoxes.map((b) => b.x));
          const minY = Math.min(...primaryBoxes.map((b) => b.y));
          const maxX = Math.max(...primaryBoxes.map((b) => b.x + b.w));
          const maxY = Math.max(...primaryBoxes.map((b) => b.y + b.h));
          fitRect(frame.x + minX, frame.y + minY, Math.max(1, maxX - minX), Math.max(1, maxY - minY), 1.7, false, true);
        }
      } else {
        if (center) {
          setReviewBoxes([{ frame: frame.id, x: 0, y: 0, w: frame.w, h: frame.h, tag: "" }]);
          fitRect(frame.x, frame.y, frame.w, frame.h, 1.25, false, true);
        }
        if (reportMissingElement(reviewFocus, ids, rendered())) onToast?.("The reviewed element is no longer visible in this frame.");
        if (simulated && (ids.length || reviewFocus.componentSource)) reviewFocus.onInline?.(false);
      }
      if (restores.length) preview = () => { for (const fn of restores) fn(); };
      reviewCamera.current = reviewFocus.turn;
      center = false;
    };
    // A reload (live edit or navigation) replaces the document: show the proposal again on the new one.
    const reloaded = () => {
      preview = undefined;
      attempts = 0;
      waited = 0;
      clearTimeout(timer);
      timer = setTimeout(focus, 35);
    };
    iframe.addEventListener("load", reloaded);
    timer = setTimeout(focus, 35);
    return () => { clearTimeout(timer); iframe.removeEventListener("load", reloaded); preview?.(); };
  }, [visible, flowId, reviewFocus]);

  const boxStyle = (b: Box, f: FlowFrame) => {
    const x = Math.max(0, b.x), y = Math.max(0, b.y);
    return { left: x, top: y, width: Math.max(0, Math.min(f.w, b.x + b.w) - x), height: Math.max(0, Math.min(f.h, b.y + b.h) - y) };
  };

  const sizes = new Set(frames.map((f) => `${f.w}x${f.h}`));
  const shared = sizes.size === 1 ? [...sizes][0] : null;
  const preset = shared ? Object.keys(FRAME_PRESETS).find((k) => FRAME_PRESETS[k].join("x") === shared) ?? "custom" : frames.length ? "mixed" : "";

  return (
    <div id="map" className={`cv ${interact ? "preview" : "design"}`} aria-label="Canvas" hidden={!visible}>
      {visible && (
        <>
          <div
            ref={viewportRef}
            className={`cv-viewport${hand || spaceHeld ? " hand" : ""}${mode === "comment" && !interact ? " commenting" : ""}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerLeave={() => setHover(null)}
            onPointerUp={endPointer}
            onPointerCancel={endPointer}
            onLostPointerCapture={endPointer}
            onAuxClick={(e) => { if (e.button === 1) e.preventDefault(); }}
            onDoubleClickCapture={(e) => { if (dragged.current || hand || space.current) e.stopPropagation(); }}
            onClickCapture={pickAt}
            tabIndex={-1}
            role="region"
            aria-label="Canvas frames"
          >
            <div className="cv-position">
              <div className="cv-canvas" ref={canvasRef}>
                {frames.map((f) => {
                  const sel = picks.some((p) => p.frameId === f.id && !p.elementId);
                  const stacked = !!(f.stack && f.stack.length > 1);
                  return (
                    <div
                      key={f.id}
                      data-frame={f.id}
                      data-screen={f.page}
                      className={`frame${blocked === f.id ? " blocked" : ""}${sel ? " sel" : ""}${stacked ? " stacked" : ""}${!interact && picked?.frame === f.id ? " pick" : ""}`}
                      style={{ left: f.x, top: f.y, width: f.w, height: f.h }}
                    >
                      {stacked && <><i className="frame-deck d2" aria-hidden="true" /><i className="frame-deck d1" aria-hidden="true" /></>}
                      <div
                        className="frame-label"
                        onPointerDown={startMove(f.id, false)}
                        onDoubleClick={(e) => {
                          if (!(e.target as Element).closest("button")) setRenaming(f.id);
                        }}
                      >
                        {renaming === f.id ? (
                          <input
                            autoFocus
                            className="frame-rename"
                            aria-label="Frame name"
                            defaultValue={frameTitle(f)}
                            onFocus={(e) => e.currentTarget.select()}
                            onBlur={(e) => renameFrame(f.id, e.currentTarget.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") e.currentTarget.blur();
                              if (e.key === "Escape") { e.stopPropagation(); setRenaming(null); }
                            }}
                          />
                        ) : (
                          <>
                            {(runningPages?.has(splitState(f.page)[0]) || f.stack?.some((s) => runningPages?.has(splitState(s.page)[0]))) && (
                              <span className="frame-live" title="Agent is working on this page" aria-label="Agent working" />
                            )}
                            {stacked && (
                              <span className="frame-stack-badge" title={`${f.stack!.length} designs in stack`}>
                                <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M8 2.2 14 5.5 8 8.8 2 5.5 8 2.2Z" />
                                  <path d="M2 8.5 8 11.8 14 8.5" />
                                  <path d="M2 11.2 8 14.5 14 11.2" />
                                </svg>
                                <span>{f.stack!.length}</span>
                              </span>
                            )}
                            <span className="frame-name" title={sharedFiles.has(splitState(f.page)[0]) ? `${f.page} (shared source: edits affect all frames using this file)` : f.page} role="button" tabIndex={0} aria-pressed={sel}
                              onKeyDown={(e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); onPicks(changeSelection(picks, { frameId: f.id, label: frameTitle(f) }, e.shiftKey)); } }}
                            >{frameTitle(f)}</span>
                            {lockedIds.has(f.id) && <span className="frame-badge" title="Frame is locked">Locked</span>}
                            {sharedFiles.has(splitState(f.page)[0]) && <span className="frame-badge" title="Shares the same source file with another frame">Shared</span>}
                          </>
                        )}
                        <span className="frame-acts">
                          <button type="button" title={stacked ? "Open stack viewer" : f.originalPage ? "Compare with original" : "Open full page (Enter)"} aria-label={`Open ${frameTitle(f)}`} onClick={() => stacked || f.originalPage ? setOpenStackId(f.id) : onOpen(f.page)}>
                            <Icon d="M9.5 2.5h4v4m0-4L8.5 7.5M6.5 13.5h-4v-4m0 4 5-5" />
                          </button>
                          <button type="button" title="Reset to saved state" aria-label="Reset frame to saved state" onClick={() => resetFrame(f.id)}>
                            <Icon d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5V5h-2.5" />
                          </button>
                          {isTake(f) ? (
                            <button type="button" title={stacked && f.originalPage ? "Discard generated alternatives and keep the original (Delete)" : "Discard this take and delete its files (Delete)"} aria-label={`Discard ${frameTitle(f)}`} onClick={() => removeFrame(f.id)}>
                              <Icon d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5M7 7v3.5M9 7v3.5" />
                            </button>
                          ) : (
                            <button type="button" title="Remove from this tab (Delete)" aria-label="Remove frame" onClick={() => removeFrame(f.id)}>
                              <Icon d="M4 4l8 8M12 4l-8 8" />
                            </button>
                          )}
                        </span>
                      </div>
                      <div
                        className="frame-body"
                        onPointerDown={!interact && mode !== "comment" ? startMove(f.id, true) : undefined}
                      >
                        <iframe
                          key={`${f.page}:${resetCounts[f.id] ?? 0}`}
                          ref={registerFrame}
                          title={frameTitle(f)}
                          tabIndex={interact ? 0 : -1}
                          src={resetCounts[f.id] ? previewPath(f.page) : undefined}
                          data-src={previewPath(f.page)}
                          data-file={splitState(f.page)[0]}
                          onLoad={(e) => frameLoaded(e.currentTarget)}
                        />
                        {/* The generated copy covers the original frame, which stays loaded and unchanged underneath. */}
                        {reviewFocus && showsVariant(reviewFocus, f.id, f.page) && (
                          <ReviewVariant focus={reviewFocus} className="cv-review-variant" title={`${frameTitle(f)} with the suggested change`} />
                        )}
                      </div>
                      {!interact && hover?.frame === f.id && !sameBox(hover, picked) && <i className="cv-hover" style={boxStyle(hover, f)} />}
                      {!interact && !reviewFocus && pickedBoxes.filter((box) => box.frame === f.id).map((box, i) => (
                        <i key={i} className="cv-pick" style={boxStyle(box, f)}>
                          <span className="cv-pick-tag">{box.tag} · {Math.round(box.w)} × {Math.round(box.h)}</span>
                        </i>
                      ))}
                      {reviewFocus && !(!reviewFocus.original && showsVariant(reviewFocus, f.id, f.page)) && reviewBoxes.filter((box) => box.frame === f.id).map((box, i) => (
                        <i key={`${reviewFocus.turn}-${i}`} className="cv-pick cv-review-target" style={boxStyle(box, f)} />
                      ))}
                      {comment && (comment.box?.frame ?? comment.page) === (comment.box ? f.id : f.page) && (
                        <BoardComment
                          key={comment.file + comment.cdId}
                          element={comment}
                          style={comment.box
                            ? { left: Math.max(0, comment.box.x), top: Math.min(f.h, comment.box.y + comment.box.h) }
                            : { left: 0, top: 0 }}
                          onClose={closeComment}
                        />
                      )}
                      {sel && (
                        <>
                          <i className="rz e" title="Drag to resize" onPointerDown={startResize(f.id, 1, 0)} />
                          <i className="rz s" title="Drag to resize" onPointerDown={startResize(f.id, 0, 1)} />
                          <i className="rz se" title="Drag to resize" onPointerDown={startResize(f.id, 1, 1)} />
                          <span className="frame-size">{f.w} × {f.h}</span>
                        </>
                      )}
                    </div>
                  );
                })}
                {guides.map((g, i) => (
                  <i
                    key={i}
                    className={`cv-guide ${g.axis}`}
                    style={g.axis === "x"
                      ? { left: g.pos, top: g.from, height: Math.max(1, g.to - g.from) }
                      : { top: g.pos, left: g.from, width: Math.max(1, g.to - g.from) }}
                  />
                ))}
                {marquee && (
                  <div
                    className="cv-marquee"
                    style={{
                      left: Math.min(marquee.x, marquee.x + marquee.w),
                      top: Math.min(marquee.y, marquee.y + marquee.h),
                      width: Math.abs(marquee.w),
                      height: Math.abs(marquee.h),
                    }}
                  />
                )}
              </div>
            </div>

            {!files.length ? (
              <FirstPage />
            ) : !flow ? (
              <div className="cv-empty">
                <p>No tabs yet. Each tab is a flow: a set of pages you arrange on the canvas.</p>
                <button type="button" onClick={onNewTab}>New tab</button>
              </div>
            ) : !frames.length && (
              <div className="cv-empty">
                <p>This tab has no pages yet.</p>
                <button type="button" onClick={() => setAdding(true)}>Add a page</button>
              </div>
            )}
            {flow && flow.errors.length > 0 && <div className="cv-errors" role="alert">{flow.errors.join("\n")}</div>}
          </div>

          <div className="cv-head">
            <div className="cv-modes" role="group" aria-label="Canvas mode">
              <button type="button" aria-pressed={!interact} aria-label="Design" title="Design: select, comment and arrange frames without triggering links (D)" onClick={() => onInteract(false)}>
                <Icon d="M2.5 13.5 4 9l7-7 3 3-7 7zM9.5 3.5l3 3" />
                <span>Design</span>
              </button>
              <button type="button" aria-pressed={interact} aria-label="Preview" title="Preview: scroll, type and click links like the real app (P)" onClick={() => onInteract(true)}>
                <Icon d="M5 3.5v9l7.5-4.5z" />
                <span>Preview</span>
              </button>
            </div>
            {interact && frames.length > 0 && (
              <button type="button" className="cv-reset-btn" aria-label="Reset preview state" title="Reset frames to their saved page and #state (R)" onClick={resetAllFrames}>
                <Icon d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5V5h-2.5" />
                <span>Reset</span>
              </button>
            )}
            {selectedFrameIds.length >= 2 && (
              <button type="button" className="cv-stack-btn" title="Join selected frames into one stack" onClick={stackSelected}>
                <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 2.2 14 5.5 8 8.8 2 5.5 8 2.2Z" />
                  <path d="M2 8.5 8 11.8 14 8.5" />
                  <path d="M2 11.2 8 14.5 14 11.2" />
                </svg>
                <span>Stack {selectedFrameIds.length} pages</span>
              </button>
            )}
          </div>

          {!interact && (picked || invalidatedSelection) && (
            <div className={`cv-sel-bar${invalidatedSelection ? " stale" : ""}`} role={invalidatedSelection ? "status" : "group"} aria-label="Element selection">
              {invalidatedSelection ? (
                <>
                  <span>Selection no longer in frame</span>
                  <button type="button" aria-label="Clear invalidated selection" onClick={() => { setSelected(null); clearPick(); }}>Clear</button>
                </>
              ) : picked && (
                <>
                  <span className="cv-sel-meta">&lt;{picked.tag}&gt; · {Math.round(picked.w)} × {Math.round(picked.h)}</span>
                  <button type="button" aria-label="Select parent element" title="Select parent element ([)" disabled={!pickNav.canParent} onClick={() => stepSelection("parent")}>Parent</button>
                  <button type="button" aria-label="Select child element" title="Select child element (])" disabled={!pickNav.canChild} onClick={() => stepSelection("child")}>Child</button>
                  <button type="button" aria-label="Clear selection" title="Clear selection (Esc)" onClick={() => { setSelected(null); clearPick(); }}>Clear</button>
                </>
              )}
            </div>
          )}

          {!interact && !picked && !invalidatedSelection && selectedFrameIds.length > 0 && (
            <div className="cv-layout-bar" role="toolbar" aria-label="Frame layout tools" onPointerDown={(e) => e.stopPropagation()}>
              <span className="cv-sel-meta">{selectedFrameIds.length} frame{selectedFrameIds.length === 1 ? "" : "s"}</span>
              <form className="cv-dims" onSubmit={(e) => { e.preventDefault(); applyCustomSize(); }}>
                <input type="number" min={200} max={4000} aria-label="Frame width" value={dimW} onChange={(e) => setDimW(e.target.value)} />
                <span aria-hidden="true">×</span>
                <input type="number" min={200} max={4000} aria-label="Frame height" value={dimH} onChange={(e) => setDimH(e.target.value)} />
                <button type="submit" aria-label="Apply custom dimensions">Set</button>
              </form>
              {selectedFrameIds.length >= 2 && (
                <div className="cv-align-grp" role="group" aria-label="Align frames">
                  {(["left", "center", "right", "top", "middle", "bottom"] as const).map((m) => (
                    <button key={m} type="button" aria-label={`Align ${m}`} title={`Align ${m}`} onClick={() => alignSelected(m)}>
                      {m[0].toUpperCase()}
                    </button>
                  ))}
                </div>
              )}
              {selectedFrameIds.length >= 3 && (
                <div className="cv-align-grp" role="group" aria-label="Distribute frames">
                  <button type="button" aria-label="Distribute horizontally" title="Distribute horizontally" onClick={() => distributeSelected("horizontal")}>Dist H</button>
                  <button type="button" aria-label="Distribute vertically" title="Distribute vertically" onClick={() => distributeSelected("vertical")}>Dist V</button>
                </div>
              )}
              <button type="button" aria-pressed={selectedFrameIds.every((id) => lockedIds.has(id))} onClick={toggleLockSelected}>
                {selectedFrameIds.every((id) => lockedIds.has(id)) ? "Unlock" : "Lock"}
              </button>
              <button type="button" aria-label="Duplicate frames" title="Duplicate frame(s) — references the same source file (Ctrl+D)" onClick={duplicateSelected}>
                Duplicate
              </button>
              {flowId && otherFlows && otherFlows.length > 0 && onMoveToFlow && (
                <select
                  aria-label="Move selected frames to another flow"
                  defaultValue=""
                  onChange={(e) => {
                    const targetId = e.target.value;
                    e.target.value = "";
                    if (!targetId) return;
                    void onMoveToFlow(flowId, targetId, selectedFrameIds).then((ok) => {
                      if (ok) onPicks([]);
                    });
                  }}
                >
                  <option value="">Move to…</option>
                  {otherFlows.map((f) => <option key={f.id} value={f.id}>{f.title}</option>)}
                </select>
              )}
              <button type="button" aria-label="Remove selected frames" title="Remove from this tab (source files stay untouched)" onClick={() => removeFrames(selectedFrameIds)}>
                Remove
              </button>
              <button type="button" aria-label="Undo layout" title="Undo (Ctrl+Z)" disabled={!canUndo} onClick={undoLayout}>Undo</button>
              <button type="button" aria-label="Redo layout" title="Redo (Ctrl+Shift+Z)" disabled={!canRedo} onClick={redoLayout}>Redo</button>
            </div>
          )}

          {(blocked || blockedMsg) && <div className="cv-blocked" role="status">{blockedMsg || "Blocked by a nearby frame"}</div>}
          {adding && flow && <AddPage files={files} onAdd={(page) => { const f = addFrame(page); requestAnimationFrame(() => focusFrame(f.id)); }} onClose={closeSurface} />}
          {openStackId && (() => {
            const sf = frames.find((f) => f.id === openStackId);
            return sf ? (
              <StackViewer
                frame={sf}
                onIterate={async (page, reference, intent) => {
                  const result = await reviewAPI(`/${flowId}/action`, {
                    ...generationSettings, actionId: "duplicate", generate: true, targetId: sf.id, intent,
                    picks: [{ frameId: sf.id, label: frameTitle(sf) }], iterate: { page, reference },
                  });
                  setOpenStackId(null);
                  dispatchEvent(new CustomEvent("cd-open-chat", { detail: result.conversationId }));
                }}
                onClose={() => setOpenStackId(null)}
                onFrameLoad={onFrameLoad}
                onAddToBoard={(item) => {
                  const created = addFrame(item.page, item.title, { w: sf.w, h: sf.h });
                  onToast?.(`Added "${frameTitle(created)}" to the board.`);
                }}
                onReplaceOriginal={flowId && sf.originalPage ? async (item) => {
                  const { frames: next } = await reviewAPI(`/${flowId}/replace`, { frameId: sf.id, page: item.page });
                  setFrames(next);
                  setOpenStackId(null);
                  requestAnimationFrame(() => reloadFrame(sf.id));
                  onToast?.(`Replaced original with "${item.title || frameTitle(sf)}".`);
                } : undefined}
                onDiscardStack={flowId && isTake(sf) ? async () => {
                  const { frames: next } = await reviewAPI(`/${flowId}/discard`, { frameId: sf.id });
                  setFrames(next);
                  setOpenStackId(null);
                  onPicks(picks.filter((p) => p.frameId !== sf.id));
                  onToast?.(`Discarded alternatives for ${frameTitle(sf)}.`);
                } : undefined}
                onUnstack={sf.stack && sf.stack.length > 1 ? () => {
                  unstackFrame(sf.id);
                  setOpenStackId(null);
                } : undefined}
              />
            ) : null;
          })()}

          {flow && frames.length > 0 && (
            <div className="cv-toolbar" role="toolbar" aria-label="Canvas tools">
              <button type="button" className={!hand && mode !== "comment" ? "on" : undefined} aria-pressed={!hand && mode !== "comment"} title="Select (V)" aria-label="Select" onClick={() => chooseTool("select")}>
                <Icon d="M3.5 2.5l9 4.2-3.9 1.3-1.3 3.9z" />
              </button>
              <button type="button" className={hand ? "on" : undefined} aria-pressed={hand} title="Hand (H, or hold Space)" aria-label="Hand" onClick={() => setHand(!hand)}>
                <Icon d="M5.5 8V3.5a1 1 0 0 1 2 0V7m0-4.5a1 1 0 0 1 2 0V7m0-3a1 1 0 0 1 2 0v4.5m0-2a1 1 0 0 1 2 0V10a4.5 4.5 0 0 1-4.5 4.5h-.5a4.5 4.5 0 0 1-3.6-1.8L2.6 10.2a1 1 0 0 1 1.6-1.2L5.5 10.5" />
              </button>
              <button type="button" className={!hand && mode === "comment" ? "on" : undefined} aria-pressed={!hand && mode === "comment"} title="Comment (C)" aria-label="Comment" onClick={() => { onInteract(false); chooseTool("comment"); }}>
                <Icon d="M14 3H2v8h3v3l4-3h5z" />
              </button>
              <span className="sep" />
              <div className="cv-sizes" role="group" aria-label="Frame size: applies to every frame in this tab">
                {SIZE_BUTTONS.map(([key, name, d]) => {
                  const [w, h] = FRAME_PRESETS[key];
                  const label = `${key} · ${w}×${h}`;
                  return (
                    <button key={key} type="button" data-size={name.toLowerCase()} className={preset === key ? "on" : undefined} aria-pressed={preset === key}
                      title={label} aria-label={`${name}: ${label}`} onClick={() => applySize([w, h])}>
                      <Icon d={d} />
                    </button>
                  );
                })}
              </div>
              <span className="sep" />
              <button type="button" aria-label="Fit selected frame" disabled={!selected}
                title={selected ? "Fit selected frame to screen (Shift+2)" : "Select a frame to fit it to the screen"}
                onClick={() => { if (selected) focusFrame(selected); }}>
                <Icon d="M2.5 6V2.5H6m4 0h3.5V6m0 4v3.5H10m-4 0H2.5V10" />
              </button>
            </div>
          )}

          {flow && frames.length > 0 && (
            <div className="cv-menu-wrap">
              <div className="cv-zoom-wrap">
                <button type="button" className="cv-zoom-btn" aria-label={`Zoom ${Math.round(zoom * 100)}%`} aria-haspopup="menu" aria-expanded={zoomMenu} title="Zoom options"
                  onClick={() => { setAdding(false); setMore(false); setMenu(false); setZoomMenu((z) => !z); }}>
                  <span>{Math.round(zoom * 100)}%</span>
                </button>
                {zoomMenu && (
                  <div className="cv-menu cv-zoom-menu" role="menu" aria-label="Zoom options" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); closeSurface(".cv-zoom-btn"); } }}>
                    <button type="button" role="menuitem" autoFocus onClick={() => { stepZoom(1); setZoomMenu(false); }}>
                      <span>Zoom in</span><kbd>+</kbd>
                    </button>
                    <button type="button" role="menuitem" onClick={() => { stepZoom(-1); setZoomMenu(false); }}>
                      <span>Zoom out</span><kbd>-</kbd>
                    </button>
                    <span className="cv-menu-sep" role="separator" />
                    {ZOOM_PRESETS.map((z) => (
                      <button key={z} type="button" role="menuitem" data-zoom={Math.round(z * 100)} onClick={() => { setZoomAt(z); setZoomMenu(false); }}>
                        <span>{Math.round(z * 100)}%</span>{z === 1 && <kbd>0</kbd>}
                      </button>
                    ))}
                    <span className="cv-menu-sep" role="separator" />
                    <button type="button" role="menuitem" onClick={() => { fit(); setZoomMenu(false); }}>
                      <span>Fit all</span><kbd>Shift+1</kbd>
                    </button>
                    <button type="button" role="menuitem" disabled={!(selected || picked)} onClick={() => { const id = selected ?? picked?.frame; if (id) focusFrame(id); setZoomMenu(false); }}>
                      <span>Fit selection</span><kbd>Shift+2</kbd>
                    </button>
                  </div>
                )}
              </div>
              <button type="button" className="cv-menu-btn" aria-label="Canvas menu" aria-haspopup="menu" aria-expanded={menu} title="Canvas menu"
                onClick={() => { setAdding(false); setMore(false); setZoomMenu(false); setMenu((m) => !m); }}>
                <Icon d="M2.5 4h11M2.5 8h11M2.5 12h11" />
              </button>
              {menu && (
                <div className="cv-menu" role="menu" aria-label="Canvas menu" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); closeSurface(); } }}>
                  <button type="button" role="menuitem" autoFocus onClick={() => { setMenu(false); setAdding(true); }}>
                    <Icon d="M8 3v10M3 8h10" />Add page
                  </button>
                  <span className="cv-menu-sep" role="separator" />
                  <button type="button" role="menuitem" aria-controls="cv-more" onClick={() => { setMenu(false); setMore(true); }}>
                    <Icon d="M3.5 8h.01M8 8h.01M12.5 8h.01" />More options
                  </button>
                </div>
              )}
            </div>
          )}

          {more && flow && (
            <div className="cv-more" id="cv-more" role="group" aria-label="More canvas actions" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); closeSurface(); } }}>
              <small>Go to frame</small>
              {frames.map((f) => (
                <button type="button" key={f.id} data-goto={f.id} title={f.page} onClick={() => { setMore(false); focusFrame(f.id); }}>
                  {frameTitle(f)}
                </button>
              ))}
              <button type="button" className="fit-all" title="Fit all frames (Shift+1)" onClick={() => { setMore(false); fit(); }}>
                <Icon d="M2.5 6V2.5H6m4 0h3.5V6m0 4v3.5H10m-4 0H2.5V10" />
                Fit all frames
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
