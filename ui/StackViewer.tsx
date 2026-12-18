import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { previewPath, type FlowFrame, type StackItem } from "./lib";

const itemTitle = (item: StackItem, idx: number) =>
  item.title || item.page.split("#")[0].split("/").pop()?.replace(/\.(tsx|html)$/, "") || `Take ${idx + 1}`;

export function StackViewer({
  frame,
  onClose,
  onAddToBoard,
  onIterate,
  onReplaceOriginal,
  onDiscardStack,
  onUnstack,
  onFrameLoad,
}: {
  frame: FlowFrame;
  onClose: () => void;
  onAddToBoard: (item: StackItem) => void;
  onIterate: (page: string, reference: string, intent: string) => Promise<void>;
  onReplaceOriginal?: (item: StackItem) => Promise<void> | void;
  onDiscardStack?: () => Promise<void> | void;
  onUnstack?: () => void;
  onFrameLoad?: (iframe: HTMLIFrameElement) => void;
}) {
  const items = frame.stack && frame.stack.length > 0 ? frame.stack : [{ page: frame.page, title: frame.title }];
  const [editing, setEditing] = useState(false);
  const [reference, setReference] = useState("");
  const [intent, setIntent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [index, setIndex] = useState(frame.originalPage ? items.length - 1 : 0);
  const [view, setView] = useState<"single" | "grid">("single");
  const [holdingOriginal, setHoldingOriginal] = useState(false);
  const overlayRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const [stageSize, setStageSize] = useState({ w: 1200, h: 720 });

  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    backRef.current?.focus({ preventScroll: true });
    return () => { prev?.focus?.({ preventScroll: true }); };
  }, []);

  const handleMainFrameLoad = (iframe: HTMLIFrameElement) => {
    onFrameLoad?.(iframe);
    try { iframe.contentDocument?.documentElement.classList.add("__cd-live"); } catch {}
  };

  const safeIdx = Math.min(index, items.length - 1);
  const active = items[safeIdx];
  const stackTitle = frame.title || frame.page.split("#")[0].split("/").pop()?.replace(/\.(tsx|html)$/, "") || frame.id;
  const activeLabel = itemTitle(active, safeIdx);
  const canCompareOriginal = !!frame.originalPage && active.page !== frame.originalPage;
  const canReplaceOriginal = canCompareOriginal && !!onReplaceOriginal && active.page.startsWith("design/prototype/variants/");

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStageSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [view]);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === "Tab" && overlayRef.current) {
        const focusable = [...overlayRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])'
        )].filter((el) => el.offsetParent !== null);
        if (focusable.length) {
          const first = focusable[0], last = focusable[focusable.length - 1];
          if (e.shiftKey && (document.activeElement === first || !overlayRef.current.contains(document.activeElement))) {
            e.preventDefault(); last.focus(); return;
          }
          if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault(); first.focus(); return;
          }
        }
      }
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
      const t = e.target;
      if (t instanceof HTMLElement && (t.isContentEditable || t.closest("input,textarea,select"))) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft" && view === "single" && safeIdx > 0) {
        e.preventDefault();
        setIndex(safeIdx - 1);
      } else if (e.key === "ArrowRight" && view === "single" && safeIdx + 1 < items.length) {
        e.preventDefault();
        setIndex(safeIdx + 1);
      } else if (e.key.toLowerCase() === "o" && canCompareOriginal && view === "single") {
        e.preventDefault();
        setHoldingOriginal(true);
      } else if (e.key === "Enter" && view === "single" && !e.repeat && !(t instanceof Element && t.closest("button,a"))) {
        e.preventDefault();
        onAddToBoard(active);
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "o") setHoldingOriginal(false);
    };
    const blur = () => setHoldingOriginal(false);
    addEventListener("keydown", down);
    addEventListener("keyup", up);
    addEventListener("blur", blur);
    return () => {
      removeEventListener("keydown", down);
      removeEventListener("keyup", up);
      removeEventListener("blur", blur);
    };
  }, [active, canCompareOriginal, items.length, onAddToBoard, onClose, safeIdx, view]);

  const padX = 64;
  const padY = 48;
  const fitZoom = Math.min(1, Math.max(0.1, Math.min((stageSize.w - padX) / frame.w, (stageSize.h - padY) / frame.h)));
  const thumbW = 54;
  const thumbH = 38;
  const thumbScale = Math.min(thumbW / frame.w, thumbH / frame.h);

  return (
    <div ref={overlayRef} className="sv-overlay" role="dialog" aria-modal="true" aria-label={stackTitle}>
      <header className="sv-bar">
        <div className="sv-bar-left">
          <button ref={backRef} type="button" className="sv-back" onClick={onClose}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 3.5 5.5 8 10 12.5" />
            </svg>
            <span>Back</span>
          </button>
          <span className="sv-stack-title" title={stackTitle}>{stackTitle}</span>
        </div>

        <div className="sv-bar-center" title={activeLabel}>
          {activeLabel}
        </div>

        <div className="sv-bar-right">
          {onDiscardStack && (
            <button
              type="button"
              className="sv-unstack sv-discard"
              disabled={busy}
              title="Discard generated alternatives and delete their files, keeping only the original"
              onClick={async () => {
                if (busy) return;
                setBusy(true);
                setError("");
                try { await onDiscardStack(); }
                catch (e) { setError((e as Error).message); }
                finally { setBusy(false); }
              }}
            >
              Discard stack
            </button>
          )}
          {onUnstack && (
            <button type="button" className="sv-unstack" title="Split this stack back into individual frames on the board" onClick={onUnstack}>
              Unstack
            </button>
          )}
          <div className="sv-mode" role="group" aria-label="Layout">
            <button type="button" className={view === "single" ? "on" : undefined} aria-pressed={view === "single"} aria-label="Single view" title="Single view" onClick={() => setView("single")}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor">
                <rect x="3" y="3" width="10" height="10" rx="2" />
              </svg>
            </button>
            <button type="button" className={view === "grid" ? "on" : undefined} aria-pressed={view === "grid"} aria-label="Grid view" title="Grid view" onClick={() => setView("grid")}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor">
                <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
                <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
                <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
                <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
              </svg>
            </button>
          </div>
          <span className="sv-dims">{frame.w} × {frame.h}</span>
          <span className="sv-zoom">{Math.round(fitZoom * 100)}%</span>
          <div className="sv-step">
            <button type="button" className="sv-ic" disabled={safeIdx === 0} aria-label="Previous design" title="Previous (←)" onClick={() => setIndex(safeIdx - 1)}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10 3.5 5.5 8 10 12.5" />
              </svg>
            </button>
            <span className="sv-count">{safeIdx + 1} of {items.length}</span>
            <button type="button" className="sv-ic" disabled={safeIdx + 1 >= items.length} aria-label="Next design" title="Next (→)" onClick={() => setIndex(safeIdx + 1)}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6 3.5 10.5 8 6 12.5" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      <div className={`sv-stage${view === "grid" ? " is-grid" : ""}`} ref={stageRef}>
        {view === "single" ? (
          <div
            className="sv-frame-wrap"
            style={{ width: Math.round(frame.w * fitZoom), height: Math.round(frame.h * fitZoom) }}
          >
            {holdingOriginal && canCompareOriginal && <span className="sv-orig-badge">Original</span>}
            <iframe
              key={active.page}
              src={previewPath(active.page)}
              title={activeLabel}
              className="sv-iframe"
              style={{ width: frame.w, height: frame.h, transform: `scale(${fitZoom})`, display: holdingOriginal && canCompareOriginal ? "none" : "block" }}
              onLoad={(e) => handleMainFrameLoad(e.currentTarget)}
            />
            {canCompareOriginal && (
              <iframe
                src={previewPath(frame.originalPage!)}
                title="Original"
                className="sv-iframe"
                style={{ width: frame.w, height: frame.h, transform: `scale(${fitZoom})`, display: holdingOriginal ? "block" : "none" }}
                onLoad={(e) => handleMainFrameLoad(e.currentTarget)}
              />
            )}
          </div>
        ) : (
          <div className="sv-grid">
            {items.map((item, i) => {
              const gw = Math.min(300, Math.max(180, stageSize.w - 64));
              const gh = Math.min(360, Math.round(gw * (frame.h / frame.w)));
              const gs = Math.min(gw / frame.w, gh / frame.h);
              const label = itemTitle(item, i);
              return (
                <button
                  key={item.page + i}
                  type="button"
                  className={`sv-grid-card${i === safeIdx ? " on" : ""}`}
                  onClick={() => { setIndex(i); setView("single"); }}
                >
                  <span className="sv-grid-preview" style={{ width: Math.round(frame.w * gs), height: Math.round(frame.h * gs) }}>
                    <iframe
                      src={previewPath(item.page)}
                      title={label}
                      tabIndex={-1}
                      style={{ width: frame.w, height: frame.h, transform: `scale(${gs})` }}
                      onLoad={(e) => onFrameLoad?.(e.currentTarget)}
                    />
                  </span>
                  <span className="sv-grid-label">
                    <b>{i + 1}</b>
                    <span>{label}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <footer className="sv-dock">
        {active.rationale && <div className="sv-rationale">{active.rationale}</div>}
        {editing && <form className="sv-iterate" onSubmit={async e => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          setError("");
          try { await onIterate(active.page, reference === active.page ? "" : reference, intent); }
          catch (e) { setError((e as Error).message); }
          finally { setBusy(false); }
        }}>
          {items.length > 1 && <select aria-label="Combine with" value={reference === active.page ? "" : reference} onChange={e => setReference(e.target.value)}>
            <option value="">Use this design alone</option>
            {items.map((item, i) => item.page !== active.page && <option key={i} value={item.page}>Combine with {itemTitle(item, i)}</option>)}
          </select>}
          <input aria-label="Design direction" maxLength={4000} placeholder="What should change?" value={intent} onChange={e => setIntent(e.target.value)} />
          <button type="submit" disabled={busy} className="sv-add-btn">{busy ? "Starting…" : "Create copy"}</button>
          {error && <span role="alert">{error}</span>}
        </form>}
        {!editing && error && <div className="sv-error" role="alert">{error}</div>}
        <div className="sv-dock-row">
          <div className="sv-thumbs" role="tablist" aria-label="Designs in stack">
            {items.map((item, i) => {
              const label = itemTitle(item, i);
              return (
                <button
                  key={item.page + i}
                  type="button"
                  role="tab"
                  aria-selected={i === safeIdx}
                  className={`sv-thumb${i === safeIdx ? " on" : ""}`}
                  title={label}
                  onClick={() => { setIndex(i); setView("single"); }}
                >
                  <span className="sv-thumb-inner" style={{ width: Math.round(frame.w * thumbScale), height: Math.round(frame.h * thumbScale) }}>
                    <iframe
                      src={previewPath(item.page)}
                      title={label}
                      tabIndex={-1}
                      style={{ width: frame.w, height: frame.h, transform: `scale(${thumbScale})` }}
                      onLoad={(e) => onFrameLoad?.(e.currentTarget)}
                    />
                  </span>
                </button>
              );
            })}
          </div>
          {canCompareOriginal && (
            <button
              type="button"
              className={`sv-orig-btn${holdingOriginal ? " on" : ""}`}
              aria-pressed={holdingOriginal}
              title="Hold to compare with the original screen (O)"
              onPointerDown={(e) => { e.preventDefault(); setHoldingOriginal(true); }}
              onPointerUp={() => setHoldingOriginal(false)}
              onPointerLeave={() => setHoldingOriginal(false)}
              onPointerCancel={() => setHoldingOriginal(false)}
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z" />
                <circle cx="8" cy="8" r="1.8" />
              </svg>
              <span>Original</span>
            </button>
          )}
          <button type="button" className="sv-orig-btn" aria-expanded={editing} onClick={() => setEditing(!editing)}>Iterate</button>
          {canReplaceOriginal && (
            <button
              type="button"
              className="sv-orig-btn"
              disabled={busy}
              title="Overwrite the original design files with this variant and delete the rest of the stack"
              onClick={async () => {
                if (busy) return;
                setBusy(true);
                setError("");
                try { await onReplaceOriginal!(active); }
                catch (e) { setError((e as Error).message); }
                finally { setBusy(false); }
              }}
            >
              Replace original
            </button>
          )}
          <button type="button" className="sv-add-btn" disabled={busy} onClick={() => onAddToBoard(active)}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="M8 3.5v9M3.5 8h9" />
            </svg>
            <span>Add to board</span>
          </button>
        </div>
        <div className="sv-hints">
          {canCompareOriginal ? (
            <span>Hold <kbd>O</kbd> to see the original</span>
          ) : (
            <span><kbd>←</kbd> <kbd>→</kbd> to switch</span>
          )}
          <span><kbd>↵</kbd> to add to the board</span>
        </div>
      </footer>
    </div>
  );
}
