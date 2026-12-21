import { useCallback, useEffect, useRef, useState } from "react";
import { elementAt } from "./Canvas";
import { lsGet, lsSet, postSelection, previewPath, ssGet, ssSet } from "./lib";
import { reloadStale, RELOAD_EVENT, type Keep } from "./reload";

export type PropField = {
  name: string;
  type: string;
  optional: boolean;
  kind: "boolean" | "enum" | "text" | "unsupported";
  options?: string[];
  defaultValue?: string | boolean;
  reason?: string;
};
export type CatalogUsage = { page: string; direct: boolean };
export type CatalogComponent = {
  name: string;
  file: string;
  folder: string;
  preview: "inline" | "sidecar" | "none";
  previewFile: string | null;
  suggestedSidecar: string;
  header: string;
  props: string[];
  hasDefaultExport: boolean;
  propFields: PropField[];
  saveTarget: { file: string; kind: "create" | "update" } | null;
  saveBlockedReason: string | null;
  usedIn: string[];
  usages: CatalogUsage[];
};
type Catalog = { mode: "react" | "html"; groups: { folder: string; components: CatalogComponent[] }[] };
/** One pick on the sheet; the server keeps the same shape per viewer tab (`/__cd/selection` with `selections`). */
export type SheetPick =
  | { kind: "component"; file: string; name: string }
  | { kind: "element"; file: string; cdId: string; selector: string; tag: string; text: string };
type Size = { w: number; h: number; manual: boolean };
type TempValues = Record<string, string | boolean>;

export const MAX_PICKS = 20;
export const SHEET_PICKS_EVENT = "cd-sheet-picks";
export const CHAT_PREFILL_EVENT = "cd-chat-prefill";
const MIN_W = 160, MAX_W = 1200, MIN_H = 80, MAX_H = 900, FALLBACK = { w: 320, h: 180 };
const clampW = (w: number) => Math.round(Math.min(MAX_W, Math.max(MIN_W, w)));
const clampH = (h: number) => Math.round(Math.min(MAX_H, Math.max(MIN_H, h)));
/** Each project is its own `<id>.localhost` origin, so localStorage is already per project; the key adds the component. */
const sizeKey = (file: string) => "cd-cmp-size:" + file;
const keyOf = (p: SheetPick) => (p.kind === "component" ? "component:" + p.file : `element:${p.file}:${p.cdId}`);
const contractText = (header: string) =>
  header.replace(/^\/\*\*\s*|\s*\*\/$/g, "").split("\n").map((l) => l.replace(/^\s*\*\s?/, "")).join("\n").trim();

function initialPropValues(fields: PropField[]): TempValues {
  const out: TempValues = {};
  for (const f of fields) {
    if (f.kind === "boolean") out[f.name] = typeof f.defaultValue === "boolean" ? f.defaultValue : false;
    else if (f.kind === "enum") out[f.name] = typeof f.defaultValue === "string" ? f.defaultValue : (f.options?.[0] ?? "");
    else if (f.kind === "text") out[f.name] = typeof f.defaultValue === "string" ? f.defaultValue : "";
  }
  return out;
}

function previewUrlWithProps(file: string, props: TempValues | null): string {
  const base = previewPath(file);
  if (!props) return base;
  return `${base}?__cdProps=${encodeURIComponent(JSON.stringify(props))}`;
}

function storedSize(file: string): Size | null {
  const [w, h] = (lsGet(sizeKey(file)) || "").split("x").map(Number);
  return w > 0 && h > 0 ? { w: clampW(w), h: clampH(h), manual: true } : null;
}

function selectorOf(el: Element | null): string {
  const parts: string[] = [];
  for (; el && el.nodeType === 1 && el.tagName !== "BODY"; el = el.parentElement) {
    let s = el.tagName.toLowerCase();
    if (el.id) { parts.unshift(`${s}#${el.id}`); break; }
    const cls = [...el.classList].filter((c) => !c.startsWith("__cd")).slice(0, 2).join(".");
    if (cls) s += "." + cls;
    parts.unshift(s);
  }
  return parts.join(" > ");
}

/** The natural size of a preview: its content's max-content width, then its height at that width. Falls back when nothing measurable rendered. */
function measure(frame: HTMLIFrameElement): { w: number; h: number } {
  try {
    const doc = frame.contentDocument!, body = doc.body;
    if (!body || !body.querySelector("*:not(script,style,link)")) return FALLBACK;
    const saved = body.getAttribute("style");
    body.style.setProperty("width", "max-content", "important");
    body.style.setProperty("max-width", MAX_W + "px", "important");
    const cs = doc.defaultView!.getComputedStyle(body);
    const w = body.getBoundingClientRect().width + parseFloat(cs.marginLeft) + parseFloat(cs.marginRight);
    if (saved === null) body.removeAttribute("style"); else body.setAttribute("style", saved);
    frame.style.width = clampW(w) + "px";
    frame.style.height = "1px"; // `min-h-screen` and friends must not inflate the measured height
    const h = Math.max(doc.documentElement.scrollHeight, body.scrollHeight);
    return w > 1 && h > 1 ? { w: clampW(w), h: clampH(h) } : FALLBACK;
  } catch {
    return FALLBACK;
  }
}

export function Components({
  visible,
  tabId,
  inspectorOpen,
  reloadSeq,
  onFrameLoad,
  onOpen,
  onToast,
  focusRequest,
  onFocused,
}: {
  visible: boolean;
  tabId: string;
  inspectorOpen: boolean;
  /** Bumped when a project file changes: the catalog is fetched again and previews reload in place. */
  reloadSeq: number;
  onFrameLoad: (f: HTMLIFrameElement) => void;
  onOpen: (file: string) => void;
  onToast: (msg: string) => void;
  /** A component a search result asked for. */
  focusRequest: string | null;
  onFocused: () => void;
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState("");
  const [tool, setTool] = useState<"select" | "preview">(() => (ssGet("cd-cmp-tool") === "preview" ? "preview" : "select"));
  const [picks, setPicksState] = useState<SheetPick[]>([]);
  const [focus, setFocus] = useState<string | null>(() => ssGet("cd-cmp-focus") || null);
  /** Sheet filters & layout, per browser tab: preserved across page round-trips and reloads. */
  const [folder, setFolder] = useState(() => ssGet("cd-cmp-folder") ?? "");
  const [unusedOnly, setUnusedOnly] = useState(() => ssGet("cd-cmp-unused") === "1");
  const [query, setQuery] = useState(() => ssGet("cd-cmp-query") ?? "");
  const [previewFilter, setPreviewFilter] = useState<"" | "with" | "none">(() => {
    const v = ssGet("cd-cmp-preview");
    return v === "with" || v === "none" ? v : "";
  });
  const [density, setDensity] = useState<"comfortable" | "compact">(() => (ssGet("cd-cmp-density") === "compact" ? "compact" : "comfortable"));
  /** Full-size focused preview modal (file path) and optional side-by-side comparison mode. */
  const [stageFile, setStageFile] = useState<string | null>(null);
  const [compare, setCompare] = useState(false);
  /** Temporary prop overrides (viewer memory only — never written to source until explicit save). */
  const [tempProps, setTempProps] = useState<Record<string, TempValues>>({});
  const [saving, setSaving] = useState<string | null>(null);

  useEffect(() => {
    if (!visible || !catalog || !focusRequest) return;
    setFolder("");
    setUnusedOnly(false);
    setQuery("");
    setPreviewFilter("");
    setStageFile(null);
    setFocus(focusRequest);
    requestAnimationFrame(() => sheetRef.current?.querySelector(`[data-file="${CSS.escape(focusRequest)}"]`)?.scrollIntoView({ block: "center" }));
    onFocused();
  }, [visible, catalog, focusRequest, onFocused]);

  const [sizes, setSizes] = useState<Record<string, Size>>({});
  const [resizing, setResizing] = useState<string | null>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const obsRef = useRef<IntersectionObserver | null>(null);
  const framesRef = useRef(new Set<HTMLIFrameElement>());
  const stageVariantRef = useRef<HTMLIFrameElement>(null);
  const picksRef = useRef(picks);
  picksRef.current = picks;
  const sizesRef = useRef(sizes);
  sizesRef.current = sizes;
  const tempPropsRef = useRef(tempProps);
  tempPropsRef.current = tempProps;
  const hoverRef = useRef<{ card: HTMLElement; x: number; y: number } | null>(null);
  const hoveredRef = useRef<Element | null>(null);
  const restoredScrollRef = useRef(false);

  const fetchCatalog = useCallback(async () => {
    try {
      const r = await fetch("/__cd/components");
      if (!r.ok) throw new Error();
      setCatalog(await r.json());
      setError("");
    } catch {
      setError("Could not load the components.");
    }
  }, []);

  /** Opening a page clears this tab's picks on the server (a selection belongs to one page), so the sheet forgets them too. */
  useEffect(() => {
    if (visible) {
      restoredScrollRef.current = false;
      void fetchCatalog();
    } else {
      if (sheetRef.current) ssSet("cd-cmp-scroll", String(Math.round(sheetRef.current.scrollTop)));
      setPicksState([]);
    }
  }, [visible, fetchCatalog]);

  /** Restore sheet scroll position when returning to #components (unless a palette focusRequest took over). */
  useEffect(() => {
    if (!visible || !catalog || focusRequest || restoredScrollRef.current) return;
    restoredScrollRef.current = true;
    const saved = Number(ssGet("cd-cmp-scroll") || "0");
    if (saved > 0) requestAnimationFrame(() => { if (sheetRef.current) sheetRef.current.scrollTop = saved; });
  }, [visible, catalog, focusRequest]);

  /** File edits: refresh metadata; frames are not remounted, so sizes and scroll stay. */
  const firstSeq = useRef(reloadSeq);
  useEffect(() => {
    if (reloadSeq === firstSeq.current) return;
    void fetchCatalog();
  }, [reloadSeq, fetchCatalog]);

  // Previews load as they come near the viewport, matching Canvas.tsx.
  useEffect(() => {
    if (!visible || !sheetRef.current) return;
    const obs = new IntersectionObserver(
      (es) => es.forEach((e) => {
        const el = e.target as HTMLIFrameElement;
        if (e.isIntersecting && !el.src && el.dataset.src) {
          el.src = el.dataset.src;
          obs.unobserve(el);
        }
      }),
      { root: sheetRef.current, rootMargin: "300px" }
    );
    obsRef.current = obs;
    for (const el of framesRef.current) if (!el.src && el.dataset.src) obs.observe(el);
    return () => {
      obs.disconnect();
      obsRef.current = null;
    };
  }, [visible]);

  const registerFrame = useCallback<React.RefCallback<HTMLIFrameElement>>((el) => {
    if (!el) return;
    framesRef.current.add(el);
    if (obsRef.current && !el.src && el.dataset.src) obsRef.current.observe(el);
    return () => {
      obsRef.current?.unobserve(el);
      framesRef.current.delete(el);
    };
  }, []);

  /** An event, not a prop: two changes batched into one render must not lose either list. */
  useEffect(() => {
    const reload = (e: Event) => reloadStale(sheetRef.current?.querySelectorAll<HTMLIFrameElement>("iframe[src]") ?? [], (e as CustomEvent<Keep>).detail);
    addEventListener(RELOAD_EVENT, reload);
    return () => removeEventListener(RELOAD_EVENT, reload);
  }, []);

  const all = catalog?.groups.flatMap((g) => g.components) ?? [];
  /** Every folder that holds components, plus its parents (components/ui also lists components), sorted so children follow parents. */
  const folders = [...new Set((catalog?.groups ?? []).flatMap((g) => g.folder.split("/").map((_, i, a) => a.slice(0, i + 1).join("/"))))].sort();
  const activeFolder = folders.includes(folder) ? folder : "";
  const inFolder = (f: string) => !activeFolder || f === activeFolder || f.startsWith(activeFolder + "/");
  const q = query.trim().toLowerCase();
  const matchesQuery = (c: CatalogComponent) => {
    if (!q) return true;
    if (c.name.toLowerCase().includes(q) || c.file.toLowerCase().includes(q) || c.folder.toLowerCase().includes(q)) return true;
    if (c.header.toLowerCase().includes(q)) return true;
    if (c.props.some((p) => p.toLowerCase().includes(q))) return true;
    if (c.propFields.some((p) => p.name.toLowerCase().includes(q) || p.type.toLowerCase().includes(q))) return true;
    return false;
  };
  const matchesPreview = (c: CatalogComponent) =>
    !previewFilter || (previewFilter === "none" ? c.preview === "none" : c.preview !== "none");
  const unusedCount = all.filter((c) => inFolder(c.folder) && !c.usedIn.length).length;
  const missingCount = all.filter((c) => inFolder(c.folder) && c.preview === "none").length;
  const groups = (catalog?.groups ?? [])
    .filter((g) => inFolder(g.folder))
    .map((g) => ({
      ...g,
      components: g.components.filter((c) => (!unusedOnly || !c.usedIn.length) && matchesPreview(c) && matchesQuery(c)),
    }))
    .filter((g) => g.components.length);
  const hasFilters = Boolean(activeFolder || unusedOnly || q || previewFilter);

  useEffect(() => { ssSet("cd-cmp-folder", folder); }, [folder]);
  useEffect(() => { ssSet("cd-cmp-unused", unusedOnly ? "1" : ""); }, [unusedOnly]);
  useEffect(() => { ssSet("cd-cmp-query", query); }, [query]);
  useEffect(() => { ssSet("cd-cmp-preview", previewFilter); }, [previewFilter]);
  useEffect(() => { ssSet("cd-cmp-density", density); }, [density]);
  useEffect(() => { ssSet("cd-cmp-focus", focus ?? ""); }, [focus]);
  const allRef = useRef(all);
  allRef.current = all;

  const postTempProps = useCallback((file: string, next: TempValues | null) => {
    const cardFrame = sheetRef.current?.querySelector<HTMLIFrameElement>(`[data-file="${CSS.escape(file)}"] iframe`);
    try { cardFrame?.contentWindow?.postMessage({ cd: "cd-props", props: next }, "*"); } catch {}
    if (stageVariantRef.current && stageVariantRef.current.dataset.file === file) {
      try { stageVariantRef.current.contentWindow?.postMessage({ cd: "cd-props", props: next }, "*"); } catch {}
    }
  }, []);

  const updateTempProp = (c: CatalogComponent, name: string, value: string | boolean) => {
    const base = tempPropsRef.current[c.file] ?? initialPropValues(c.propFields);
    const next = { ...base, [name]: value };
    setTempProps((prev) => ({ ...prev, [c.file]: next }));
    postTempProps(c.file, next);
  };

  const resetTempProps = (file: string) => {
    setTempProps((prev) => {
      if (!(file in prev)) return prev;
      const next = { ...prev };
      delete next[file];
      return next;
    });
    postTempProps(file, null);
  };

  const savePreview = async (c: CatalogComponent) => {
    if (!c.saveTarget || saving) return;
    setSaving(c.file);
    try {
      const props = tempPropsRef.current[c.file] ?? initialPropValues(c.propFields);
      const r = await fetch("/__cd/components/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: c.file, props }),
      });
      const body = (await r.json().catch(() => ({}))) as { previewFile?: string; error?: string };
      if (!r.ok) {
        onToast(body.error || "Could not save preview.");
        return;
      }
      onToast(`Saved preview to ${body.previewFile}`);
      await fetchCatalog();
    } finally {
      setSaving(null);
    }
  };

  /** Every change is the full list: the server validates it and the composer's chips follow. */
  const setPicks = useCallback(
    async (next: SheetPick[]) => {
      const list = next.slice(-MAX_PICKS);
      if (next.length > MAX_PICKS) onToast(`At most ${MAX_PICKS} picks; the oldest were dropped.`);
      setPicksState(list);
      const r = await postSelection({ tabId, selections: list });
      if (r && !r.ok) {
        onToast(((await r.json().catch(() => ({}))) as { error?: string }).error || "Could not select that");
        // the server kept its list: show that one, so outlines and composer chips agree
        const kept = await fetch("/__cd/page?tab=" + encodeURIComponent(tabId)).then((x) => x.json()).catch(() => null);
        if (kept && Array.isArray(kept.selections)) setPicksState(kept.selections);
      }
    },
    [tabId, onToast]
  );

  /** The composer removes chips and Clear empties the selection through this event. */
  useEffect(() => {
    const on = (e: Event) => {
      const next = (e as CustomEvent<SheetPick[]>).detail ?? [];
      if (JSON.stringify(next.map(keyOf)) !== JSON.stringify(picksRef.current.map(keyOf))) void setPicks(next);
    };
    const restore = (e: Event) => void setPicks((e as CustomEvent<SheetPick[]>).detail ?? []);
    addEventListener(SHEET_PICKS_EVENT, on);
    addEventListener("cd-sheet-restore", restore);
    return () => { removeEventListener(SHEET_PICKS_EVENT, on); removeEventListener("cd-sheet-restore", restore); };
  }, [setPicks]);

  const toggle = (pick: SheetPick, additive: boolean) => {
    const cur = picksRef.current, k = keyOf(pick);
    if (!additive) return void setPicks(cur.length === 1 && keyOf(cur[0]) === k ? [] : [pick]);
    void setPicks(cur.some((p) => keyOf(p) === k) ? cur.filter((p) => keyOf(p) !== k) : [...cur, pick]);
  };

  /** Picked elements are outlined inside the previews (board frames hide the overlay's own outlines). */
  const decorate = useCallback((frame: HTMLIFrameElement) => {
    try {
      const doc = frame.contentDocument;
      if (!doc?.head) return;
      if (!doc.getElementById("__cd-sheet-css")) {
        const css = doc.createElement("style");
        css.id = "__cd-sheet-css";
        // a pick outranks the hover outline; negative offsets keep outlines on edge-to-edge elements inside the frame
        css.textContent = ".__cd-hv{outline:1px solid #0d99ff!important;outline-offset:-1px}.__cd-pk,.__cd-pk.__cd-hv{outline:2px solid #4ade80!important;outline-offset:-2px}html.__cd-sheet-select *{cursor:default!important}";
        doc.head.appendChild(css);
      }
      for (const el of doc.querySelectorAll(".__cd-pk")) el.classList.remove("__cd-pk");
      for (const p of picksRef.current) {
        if (p.kind !== "element") continue;
        for (const el of doc.querySelectorAll(`[data-cd-id="${CSS.escape(p.cdId)}"]`))
          if (el.getAttribute("data-cd-file") === p.file) el.classList.add("__cd-pk");
      }
    } catch {}
  }, []);

  useEffect(() => {
    for (const f of sheetRef.current?.querySelectorAll<HTMLIFrameElement>("iframe[src]") ?? []) decorate(f);
  }, [picks, decorate]);

  /** Select: the sheet owns the pointer (outlines, picks). Preview: the previews are live and scroll themselves. */
  const applyTool = useCallback((frame: HTMLIFrameElement) => {
    try {
      const html = frame.contentDocument?.documentElement;
      html?.classList.toggle("__cd-live", tool === "preview");
      html?.classList.toggle("__cd-sheet-select", tool === "select");
    } catch {}
  }, [tool]);
  useEffect(() => {
    ssSet("cd-cmp-tool", tool);
    clearHover();
    for (const f of sheetRef.current?.querySelectorAll<HTMLIFrameElement>("iframe[src]") ?? []) applyTool(f);
  }, [tool, applyTool]);

  /** A size the user dragged (this session or stored) is never replaced by auto-fit. */
  const manual = (file: string) => Boolean((sizesRef.current[file] ?? storedSize(file))?.manual);
  const fit = useCallback((file: string, frame: HTMLIFrameElement) => {
    if (manual(file)) return;
    const { w, h } = measure(frame);
    frame.style.width = w + "px";
    frame.style.height = h + "px";
    setSizes((s) => ({ ...s, [file]: { w, h, manual: false } }));
  }, []);

  const loaded = (c: CatalogComponent, frame: HTMLIFrameElement) => {
    if (!frame.getAttribute("src")) return;
    onFrameLoad(frame);
    applyTool(frame);
    decorate(frame);
    const active = tempPropsRef.current[c.file];
    if (active) {
      try { frame.contentWindow?.postMessage({ cd: "cd-props", props: active }, "*"); } catch {}
    }
    // React mounts the preview right after load; poll __cdReady and measure once it has painted.
    if (!manual(c.file)) {
      let tries = 0;
      const checkReady = () => {
        if (!frame.isConnected || manual(c.file)) return;
        let ready = true;
        try { ready = (frame.contentWindow as (Window & { __cdReady?: boolean }) | null)?.__cdReady !== false; } catch {}
        if (ready || ++tries >= 50) {
          requestAnimationFrame(() => { if (frame.isConnected && !manual(c.file)) fit(c.file, frame); });
        } else {
          setTimeout(checkReady, 20);
        }
      };
      checkReady();
    }
  };

  const sizeOf = (file: string): Size => sizes[file] ?? storedSize(file) ?? { ...FALLBACK, manual: false };

  const startResize = (file: string, dx: number, dy: number) => (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add("drag");
    setResizing(file);
    const x0 = e.clientX, y0 = e.clientY, start = sizeOf(file);
    let last = start;
    const move = (m: PointerEvent) => {
      last = { w: dx ? clampW(start.w + m.clientX - x0) : start.w, h: dy ? clampH(start.h + m.clientY - y0) : start.h, manual: true };
      setSizes((s) => ({ ...s, [file]: last }));
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      document.body.classList.remove("drag");
      setResizing(null);
      if (last.manual) lsSet(sizeKey(file), `${last.w}x${last.h}`);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };

  const reset = (file: string) => {
    try { localStorage.removeItem(sizeKey(file)); } catch {}
    setSizes((s) => {
      const next = { ...s };
      delete next[file];
      return next;
    });
    const frame = sheetRef.current?.querySelector<HTMLIFrameElement>(`[data-file="${CSS.escape(file)}"] iframe`);
    if (frame) setTimeout(() => fit(file, frame), 0);
  };

  /** Hover outline follows the pointer and Ctrl/⌘ (the parent), exactly like flow frames. */
  function clearHover() {
    hoveredRef.current?.classList.remove("__cd-hv");
    hoveredRef.current = null;
  }
  const hoverAt = (card: HTMLElement, x: number, y: number, up: boolean) => {
    hoverRef.current = { card, x, y };
    const el = elementAt(card, x, y, up);
    if (el === hoveredRef.current) return;
    clearHover();
    if (el) { el.classList.add("__cd-hv"); hoveredRef.current = el; }
  };
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === "Control" || e.key === "Meta") && hoverRef.current && tool === "select") {
        const h = hoverRef.current;
        hoverAt(h.card, h.x, h.y, e.type === "keydown");
      }
      if (e.type === "keydown" && e.key === "Escape" && !/input|textarea|select/i.test((e.target as HTMLElement)?.tagName || "")) {
        if (stageFile) { setStageFile(null); return; }
        if (picksRef.current.length) void setPicks([]);
      }
    };
    addEventListener("keydown", onKey);
    addEventListener("keyup", onKey);
    return () => { removeEventListener("keydown", onKey); removeEventListener("keyup", onKey); };
  }, [visible, tool, setPicks, stageFile]);

  const pickInside = (c: CatalogComponent, e: React.MouseEvent<HTMLElement>) => {
    if (tool !== "select") return;
    setFocus(c.file);
    const el = elementAt(e.currentTarget, e.clientX, e.clientY, e.ctrlKey || e.metaKey);
    const file = el?.getAttribute("data-cd-file"), cdId = el?.getAttribute("data-cd-id");
    if (!el || !file || !cdId) return toggle({ kind: "component", file: c.file, name: c.name }, e.shiftKey);
    toggle({
      kind: "element", file, cdId, selector: selectorOf(el), tag: el.tagName.toLowerCase(),
      text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 200),
    }, e.shiftKey);
  };

  const askForPreview = (c: CatalogComponent) => {
    void setPicks([{ kind: "component", file: c.file, name: c.name }]);
    dispatchEvent(new CustomEvent(CHAT_PREFILL_EVENT, {
      detail: { text: `Add a named Preview export to ${c.file} that shows ${c.name} in its main states and variants, then run cdesign check.` },
    }));
  };

  const openPage = (file: string) => {
    if (sheetRef.current) ssSet("cd-cmp-scroll", String(Math.round(sheetRef.current.scrollTop)));
    onOpen(file);
  };

  const openStage = (c: CatalogComponent, withCompare = false) => {
    setFocus(c.file);
    setCompare(withCompare);
    setStageFile(c.file);
  };

  const focused = all.find((c) => c.file === focus) ?? null;
  const stage = stageFile ? all.find((c) => c.file === stageFile) ?? null : null;
  const focusedSize = focused ? sizeOf(focused.file) : null;
  const pickedComponents = new Set(picks.filter((p) => p.kind === "component").map((p) => p.file));
  const focusedEditable = focused?.propFields.filter((f) => f.kind !== "unsupported") ?? [];
  const focusedUnsupported = focused?.propFields.filter((f) => f.kind === "unsupported") ?? [];
  const focusedTemp = focused ? tempProps[focused.file] ?? null : null;
  const focusedValues = focused ? (focusedTemp ?? initialPropValues(focused.propFields)) : {};
  const focusedContract = focused ? contractText(focused.header) : "";
  const [contractSummary, ...contractRest] = focusedContract ? focusedContract.split("\n") : [""];

  return (
    <section id="cmp" hidden={!visible} aria-label="Components">
      <div className="cmp-main">
        <div className="cmp-head">
          {all.length > 0 && (
            <div className="cmp-filter" role="group" aria-label="Filter components">
              <select aria-label="Folder" value={activeFolder} onChange={(e) => setFolder(e.target.value)}>
                <option value="">All folders</option>
                {folders.map((f) => <option key={f} value={f}>{"\u00a0\u00a0".repeat(f.split("/").length - 1) + f}</option>)}
              </select>
              <button type="button" aria-pressed={unusedOnly} title="Show only components that no page uses" onClick={() => setUnusedOnly((v) => !v)}>
                Unused <small>{unusedCount}</small>
              </button>
            </div>
          )}
          {all.length > 0 && (
            <div className="cmp-discover" role="group" aria-label="Search and preview status">
              <select className="cmp-status" aria-label="Preview status" value={previewFilter} onChange={(e) => setPreviewFilter(e.target.value as "" | "with" | "none")}>
                <option value="">All previews</option>
                <option value="with">With preview</option>
                <option value="none">Missing preview ({missingCount})</option>
              </select>
              <input
                type="search"
                className="cmp-search"
                aria-label="Search components"
                placeholder="Search name, prop…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}
          {all.length > 0 && (
            <div className="cmp-density" role="group" aria-label="Layout">
              <button type="button" aria-pressed={density === "comfortable"} title="Comfortable layout" onClick={() => setDensity("comfortable")}>Comfortable</button>
              <button type="button" aria-pressed={density === "compact"} title="Compact layout" onClick={() => setDensity("compact")}>Compact</button>
            </div>
          )}
          {picks.length > 0 && (
            <span className="cmp-count" role="status">
              {picks.length} selected
              <button type="button" onClick={() => void setPicks([])}>Clear</button>
            </span>
          )}
          <div className="cv-modes" role="group" aria-label="Tool">
            <button type="button" aria-pressed={tool === "select"} aria-label="Select" title="Select components and elements (Shift adds, Ctrl/⌘ picks the parent)" onClick={() => setTool("select")}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"><path d="M3.5 2.5l9 4.2-3.9 1.3-1.3 3.9z" /></svg>
            </button>
            <button type="button" aria-pressed={tool === "preview"} aria-label="Preview" title="Use the previews live" onClick={() => setTool("preview")}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M5 3.5v9l7-4.5z" /></svg>
            </button>
          </div>
        </div>
        {stage && (
          <div className="cmp-stage" role="region" aria-label={`Focused preview: ${stage.name}`}>
            <header className="cmp-stage-head">
              <div className="cmp-stage-title">
                <strong>{stage.name}</strong>
                <code>{stage.file}</code>
              </div>
              <div className="cmp-stage-actions">
                {stage.preview !== "none" && stage.hasDefaultExport && (
                  <button type="button" aria-pressed={compare} onClick={() => setCompare((v) => !v)}>Compare</button>
                )}
                {tempProps[stage.file] && (
                  <button type="button" onClick={() => resetTempProps(stage.file)}>Reset props</button>
                )}
                <button type="button" onClick={() => openPage(stage.file)}>Open in viewer</button>
                <button type="button" onClick={() => setStageFile(null)}>Back to sheet</button>
              </div>
            </header>
            {stage.preview === "none" ? (
              <div className="cmp-stage-empty">
                <p>No preview yet for <strong>{stage.name}</strong>.</p>
                <p>Add <code>export function Preview()</code> or create <code>{stage.suggestedSidecar}</code>.</p>
                <div className="cmp-stage-empty-actions">
                  <button type="button" onClick={() => askForPreview(stage)}>Add one with Chat</button>
                  {stage.saveTarget && stage.hasDefaultExport && (
                    <button type="button" disabled={saving === stage.file} onClick={() => void savePreview(stage)}>Create sidecar</button>
                  )}
                </div>
              </div>
            ) : compare ? (
              <div className="cmp-stage-compare">
                <div className="cmp-stage-pane">
                  <span className="cmp-stage-label">Default preview</span>
                  <iframe src={previewPath(stage.file)} title={`${stage.name} default preview`} onLoad={(e) => { onFrameLoad(e.currentTarget); try { e.currentTarget.contentDocument?.documentElement.classList.add("__cd-live"); } catch {} }} />
                </div>
                <div className="cmp-stage-pane">
                  <span className="cmp-stage-label">Variant {tempProps[stage.file] ? "(modified)" : "(defaults)"}</span>
                  <iframe
                    ref={stageVariantRef}
                    data-file={stage.file}
                    src={previewUrlWithProps(stage.file, tempProps[stage.file] ?? initialPropValues(stage.propFields))}
                    title={`${stage.name} variant preview`}
                    onLoad={(e) => {
                      onFrameLoad(e.currentTarget);
                      try { e.currentTarget.contentDocument?.documentElement.classList.add("__cd-live"); } catch {}
                      const active = tempPropsRef.current[stage.file];
                      if (active) try { e.currentTarget.contentWindow?.postMessage({ cd: "cd-props", props: active }, "*"); } catch {}
                    }}
                  />
                </div>
              </div>
            ) : (
              <div className="cmp-stage-single">
                <iframe
                  ref={stageVariantRef}
                  data-file={stage.file}
                  src={previewUrlWithProps(stage.file, tempProps[stage.file] ?? null)}
                  title={`${stage.name} full preview`}
                  onLoad={(e) => {
                    onFrameLoad(e.currentTarget);
                    try { e.currentTarget.contentDocument?.documentElement.classList.add("__cd-live"); } catch {}
                    const active = tempPropsRef.current[stage.file];
                    if (active) try { e.currentTarget.contentWindow?.postMessage({ cd: "cd-props", props: active }, "*"); } catch {}
                  }}
                />
              </div>
            )}
          </div>
        )}
        <div className={`cmp-sheet ${tool} ${density}`} ref={sheetRef}
          onScroll={(e) => ssSet("cd-cmp-scroll", String(Math.round(e.currentTarget.scrollTop)))}
          onPointerLeave={clearHover}
          onClick={(e) => { if (e.target === e.currentTarget && tool === "select" && picks.length) void setPicks([]); }}>
          {error && <p className="cmp-note">{error}</p>}
          {catalog && !all.length && <p className="cmp-note">No components yet. Add one under design/components/ or design/features/.</p>}
          {catalog && all.length > 0 && !groups.length && (
            <div className="cmp-empty-filter">
              <p className="cmp-note">
                {q ? `No components match "${query.trim()}".`
                  : previewFilter === "none" ? "Every component here already has a preview."
                  : previewFilter === "with" ? "No components here have a preview yet."
                  : unusedOnly ? "Every component here is used by a page."
                  : "No components in this folder."}
              </p>
              {hasFilters && (
                <button type="button" onClick={() => { setFolder(""); setUnusedOnly(false); setQuery(""); setPreviewFilter(""); }}>Clear filters</button>
              )}
            </div>
          )}
          {groups.map((g) => (
            <section key={g.folder} className="cmp-group" aria-label={g.folder}>
              <h2>{g.folder}</h2>
              <div className="cmp-grid">
                {g.components.map((c) => {
                  const size = sizeOf(c.file);
                  const on = pickedComponents.has(c.file);
                  const modified = Boolean(tempProps[c.file]);
                  return (
                    <article key={c.file} className={`cmp-card${on ? " on" : ""}${focus === c.file ? " focus" : ""}`} data-file={c.file}>
                      <header className="cmp-name" onClick={(e) => {
                        setFocus(c.file);
                        if (tool === "select") toggle({ kind: "component", file: c.file, name: c.name }, e.shiftKey);
                      }}>
                        <button type="button" aria-pressed={on} title={c.file}>{c.name}</button>
                        {c.preview !== "none" && <small>{size.w} × {size.h}</small>}
                        {modified && <span className="cmp-badge">modified</span>}
                        {c.preview !== "none" && (
                          <button
                            type="button"
                            className="cmp-expand"
                            aria-label={`Focus ${c.name}`}
                            title="Full-size preview"
                            onClick={(e) => { e.stopPropagation(); openStage(c, false); }}
                          >⤢</button>
                        )}
                      </header>
                      {c.preview === "none" ? (
                        <div className="cmp-empty" onClick={() => setFocus(c.file)}>
                          <span>No preview</span>
                          <code className="cmp-sidecar" title="Supported sidecar path">{c.suggestedSidecar}</code>
                          <div className="cmp-empty-actions">
                            <button type="button" onClick={(e) => { e.stopPropagation(); askForPreview(c); }}>Add one with Chat</button>
                            {c.saveTarget && c.hasDefaultExport && (
                              <button type="button" className="cmp-create-sidecar" disabled={saving === c.file} onClick={(e) => { e.stopPropagation(); void savePreview(c); }}>
                                Create sidecar
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="cmp-frame" style={{ width: size.w, height: size.h }}
                          onPointerMove={(e) => { if (tool === "select" && e.pointerType === "mouse" && !e.buttons) hoverAt(e.currentTarget, e.clientX, e.clientY, e.ctrlKey || e.metaKey); }}
                          onClick={(e) => pickInside(c, e)}>
                          <iframe ref={registerFrame} data-src={previewPath(c.file)} title={`${c.name} preview`}
                            style={{ width: size.w, height: size.h }} onLoad={(e) => loaded(c, e.currentTarget)} />
                          <i className="cmp-rz e" onPointerDown={startResize(c.file, 1, 0)} onClick={(e) => e.stopPropagation()} />
                          <i className="cmp-rz s" onPointerDown={startResize(c.file, 0, 1)} onClick={(e) => e.stopPropagation()} />
                          <i className="cmp-rz se" onPointerDown={startResize(c.file, 1, 1)} onClick={(e) => e.stopPropagation()} />
                          {resizing === c.file && <span className="cmp-dim">{size.w} × {size.h}</span>}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </div>
      {inspectorOpen && (
        <aside className="cmp-insp" aria-label="Inspector">
          {!focused ? (
            <p className="cmp-note">Select a component to inspect it.</p>
          ) : (
            <>
              <h3>{focused.name}</h3>
              <code className="cmp-path">{focused.file}</code>
              <div className="cmp-insp-actions">
                <button type="button" className="cmp-open" onClick={() => openPage(focused.file)}>Open in viewer</button>
                {focused.preview !== "none" && (
                  <button type="button" onClick={() => openStage(focused, false)}>Full-size</button>
                )}
                {focused.preview !== "none" && focused.hasDefaultExport && (
                  <button type="button" onClick={() => openStage(focused, true)}>Compare</button>
                )}
              </div>
              <h4>Contract</h4>
              {focusedContract ? (
                <div className="cmp-contract">
                  <p className="cmp-contract-lead">{contractSummary}</p>
                  {contractRest.length > 0 && <p className="cmp-pre">{contractRest.join("\n")}</p>}
                </div>
              ) : (
                <p className="cmp-note">No JSDoc contract.</p>
              )}
              <h4>Try props</h4>
              {focusedEditable.length > 0 && focused.hasDefaultExport ? (
                <div className="cmp-props-form">
                  {focusedEditable.map((f) => (
                    <label key={f.name} className="cmp-prop-row">
                      <span>{f.name}{!f.optional && <em title="Required">*</em>}</span>
                      {f.kind === "boolean" ? (
                        <input
                          type="checkbox"
                          checked={Boolean(focusedValues[f.name])}
                          onChange={(e) => updateTempProp(focused, f.name, e.target.checked)}
                        />
                      ) : f.kind === "enum" ? (
                        <select
                          value={String(focusedValues[f.name] ?? "")}
                          onChange={(e) => updateTempProp(focused, f.name, e.target.value)}
                        >
                          {(f.options ?? []).map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                        </select>
                      ) : (
                        <input
                          type="text"
                          value={String(focusedValues[f.name] ?? "")}
                          onChange={(e) => updateTempProp(focused, f.name, e.target.value)}
                        />
                      )}
                    </label>
                  ))}
                  <div className="cmp-prop-actions">
                    <button type="button" disabled={!focusedTemp} onClick={() => resetTempProps(focused.file)}>Reset props</button>
                    {focused.saveTarget && (
                      <button type="button" disabled={saving === focused.file} onClick={() => void savePreview(focused)}>
                        {focused.saveTarget.kind === "create" ? "Save as sidecar" : "Update sidecar"}
                      </button>
                    )}
                  </div>
                  {focused.saveBlockedReason && <p className="cmp-note cmp-save-blocked">{focused.saveBlockedReason}</p>}
                </div>
              ) : (
                <p className="cmp-note">No editable boolean, enum, or text props.</p>
              )}
              {focusedUnsupported.length > 0 && (
                <ul className="cmp-unsupported" aria-label="Unsupported props">
                  {focusedUnsupported.map((f) => (
                    <li key={f.name}>
                      <code>{f.name}: {f.type}</code>
                      <span>{f.reason}</span>
                    </li>
                  ))}
                </ul>
              )}
              <h4>Props</h4>
              <pre className="cmp-pre">{focused.props.join("\n\n") || "No Props type."}</pre>
              <h4>Frame</h4>
              {focused.preview === "none" || !focusedSize ? (
                <div className="cmp-missing-info">
                  <p className="cmp-note">No preview yet. Add <code>export function Preview()</code> or create <code>{focused.suggestedSidecar}</code>.</p>
                  {focused.saveTarget && focused.hasDefaultExport && (
                    <button type="button" disabled={saving === focused.file} onClick={() => void savePreview(focused)}>Create sidecar</button>
                  )}
                </div>
              ) : (
                <div className="cmp-size">
                  <span>{focusedSize.w} × {focusedSize.h}{focusedSize.manual ? "" : " (auto)"}</span>
                  <button type="button" disabled={!focusedSize.manual} onClick={() => reset(focused.file)}>Reset</button>
                </div>
              )}
              <h4>Used in</h4>
              {focused.usages.length ? (
                <ul className="cmp-used">
                  {focused.usages.map((u) => (
                    <li key={u.page}>
                      <button type="button" onClick={() => openPage(u.page)}>{u.page.replace(/^design\//, "")}</button>
                      <small className="cmp-usage-kind">{u.direct ? "direct" : "via"}</small>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="cmp-note">Not used on any page.</p>
              )}
            </>
          )}
        </aside>
      )}
    </section>
  );
}
