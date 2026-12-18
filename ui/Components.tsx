import { useCallback, useEffect, useRef, useState } from "react";
import { elementAt } from "./Canvas";
import { lsGet, lsSet, postSelection, previewPath, ssGet, ssSet } from "./lib";
import { reloadStale, RELOAD_EVENT, type Keep } from "./reload";

export type CatalogComponent = {
  name: string;
  file: string;
  folder: string;
  preview: "inline" | "sidecar" | "none";
  previewFile: string | null;
  header: string;
  props: string[];
  usedIn: string[];
};
type Catalog = { mode: "react" | "html"; groups: { folder: string; components: CatalogComponent[] }[] };
/** One pick on the sheet; the server keeps the same shape per viewer tab (`/__cd/selection` with `selections`). */
export type SheetPick =
  | { kind: "component"; file: string; name: string }
  | { kind: "element"; file: string; cdId: string; selector: string; tag: string; text: string };
type Size = { w: number; h: number; manual: boolean };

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
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    if (!visible || !catalog || !focusRequest) return;
    setFolder("");
    setUnusedOnly(false);
    setFocus(focusRequest);
    requestAnimationFrame(() => sheetRef.current?.querySelector(`[data-file="${CSS.escape(focusRequest)}"]`)?.scrollIntoView({ block: "center" }));
    onFocused();
  }, [visible, catalog, focusRequest]);
  const [sizes, setSizes] = useState<Record<string, Size>>({});
  const [resizing, setResizing] = useState<string | null>(null);
  /** Sheet filters, per browser tab: a folder ("" = all; a folder includes its subfolders) and "unused only". */
  const [folder, setFolder] = useState(() => ssGet("cd-cmp-folder") ?? "");
  const [unusedOnly, setUnusedOnly] = useState(() => ssGet("cd-cmp-unused") === "1");
  const sheetRef = useRef<HTMLDivElement>(null);
  const picksRef = useRef(picks);
  picksRef.current = picks;
  const sizesRef = useRef(sizes);
  sizesRef.current = sizes;
  const hoverRef = useRef<{ card: HTMLElement; x: number; y: number } | null>(null);
  const hoveredRef = useRef<Element | null>(null);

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
    if (visible) void fetchCatalog();
    else setPicksState([]);
  }, [visible, fetchCatalog]);

  /** File edits: refresh metadata; frames are not remounted, so sizes and scroll stay. */
  const firstSeq = useRef(reloadSeq);
  useEffect(() => {
    if (reloadSeq === firstSeq.current) return;
    void fetchCatalog();
  }, [reloadSeq, fetchCatalog]);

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
  const unusedCount = all.filter((c) => inFolder(c.folder) && !c.usedIn.length).length;
  const groups = (catalog?.groups ?? [])
    .filter((g) => inFolder(g.folder))
    .map((g) => ({ ...g, components: unusedOnly ? g.components.filter((c) => !c.usedIn.length) : g.components }))
    .filter((g) => g.components.length);
  useEffect(() => { ssSet("cd-cmp-folder", folder); }, [folder]);
  useEffect(() => { ssSet("cd-cmp-unused", unusedOnly ? "1" : ""); }, [unusedOnly]);
  const allRef = useRef(all);
  allRef.current = all;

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
    onFrameLoad(frame);
    applyTool(frame);
    decorate(frame);
    // React mounts the preview right after load; measure once it has painted.
    if (!manual(c.file)) setTimeout(() => requestAnimationFrame(() => fit(c.file, frame)), 120);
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
      if (e.type === "keydown" && e.key === "Escape" && picksRef.current.length && !/input|textarea/i.test((e.target as HTMLElement)?.tagName || "")) void setPicks([]);
    };
    addEventListener("keydown", onKey);
    addEventListener("keyup", onKey);
    return () => { removeEventListener("keydown", onKey); removeEventListener("keyup", onKey); };
  }, [visible, tool, setPicks]);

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

  const focused = all.find((c) => c.file === focus) ?? null;
  const focusedSize = focused ? sizeOf(focused.file) : null;
  const pickedComponents = new Set(picks.filter((p) => p.kind === "component").map((p) => p.file));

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
        <div className={`cmp-sheet ${tool}`} ref={sheetRef}
          onPointerLeave={clearHover}
          onClick={(e) => { if (e.target === e.currentTarget && tool === "select" && picks.length) void setPicks([]); }}>
          {error && <p className="cmp-note">{error}</p>}
          {catalog && !all.length && <p className="cmp-note">No components yet. Add one under design/components/ or design/features/.</p>}
          {catalog && all.length > 0 && !groups.length && (
            <p className="cmp-note">{unusedOnly ? "Every component here is used by a page." : "No components in this folder."}</p>
          )}
          {groups.map((g) => (
            <section key={g.folder} className="cmp-group" aria-label={g.folder}>
              <h2>{g.folder}</h2>
              <div className="cmp-grid">
                {g.components.map((c) => {
                  const size = sizeOf(c.file);
                  const on = pickedComponents.has(c.file);
                  return (
                    <article key={c.file} className={`cmp-card${on ? " on" : ""}${focus === c.file ? " focus" : ""}`} data-file={c.file}>
                      <header className="cmp-name" onClick={(e) => {
                        setFocus(c.file);
                        if (tool === "select") toggle({ kind: "component", file: c.file, name: c.name }, e.shiftKey);
                      }}>
                        <button type="button" aria-pressed={on} title={c.file}>{c.name}</button>
                        {c.preview !== "none" && <small>{size.w} × {size.h}</small>}
                      </header>
                      {c.preview === "none" ? (
                        <div className="cmp-empty" onClick={() => setFocus(c.file)}>
                          <span>No preview</span>
                          <button type="button" onClick={(e) => { e.stopPropagation(); askForPreview(c); }}>Add one with Chat</button>
                        </div>
                      ) : (
                        <div className="cmp-frame" style={{ width: size.w, height: size.h }}
                          onPointerMove={(e) => { if (tool === "select" && e.pointerType === "mouse" && !e.buttons) hoverAt(e.currentTarget, e.clientX, e.clientY, e.ctrlKey || e.metaKey); }}
                          onClick={(e) => pickInside(c, e)}>
                          <iframe src={previewPath(c.file)} title={`${c.name} preview`} loading="lazy"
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
              <button type="button" className="cmp-open" onClick={() => onOpen(focused.file)}>Open in viewer</button>
              <h4>Contract</h4>
              <p className="cmp-pre">{contractText(focused.header) || "No JSDoc contract."}</p>
              <h4>Props</h4>
              <pre className="cmp-pre">{focused.props.join("\n\n") || "No Props type."}</pre>
              <h4>Frame</h4>
              {focused.preview === "none" || !focusedSize ? (
                <p className="cmp-note">No preview yet.</p>
              ) : (
                <div className="cmp-size">
                  <span>{focusedSize.w} × {focusedSize.h}{focusedSize.manual ? "" : " (auto)"}</span>
                  <button type="button" disabled={!focusedSize.manual} onClick={() => reset(focused.file)}>Reset</button>
                </div>
              )}
              <h4>Used in</h4>
              {focused.usedIn.length ? (
                <ul className="cmp-used">
                  {focused.usedIn.map((p) => (
                    <li key={p}><button type="button" onClick={() => onOpen(p)}>{p.replace(/^design\//, "")}</button></li>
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
