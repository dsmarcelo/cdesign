import { useEffect, useRef, useState } from "react";
import { thumbPath, type FlowFrame, type StackItem } from "./lib";
import { isTake, isVariant, itemTitle, stackIndex, stackPages } from "./stack";

const Icon = ({ d }: { d: string }) => (
  <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>
);

/** Phone thumbnails: portrait pages are cropped at the bottom, wide ones keep their whole width. */
const thumbBox = (w: number, h: number) => {
  const width = w > h ? 148 : 84;
  return { width, height: Math.min(148, Math.round(h * width / w)), scale: width / w };
};

/**
 * Phone version of the stack viewer: a bottom sheet over the open page. Picking a design navigates the page
 * behind it, so chat, selection and comments keep following what is on screen.
 */
export function StackSheet({ frame, route, open, onOpenChange, onPick, onPeek, onAdd, onIterate, onReplace, onDiscard, onUnstack, onThumbLoad }: {
  frame: FlowFrame;
  /** The open page, `file#state`. */
  route: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (page: string) => void;
  /** Held down: show the original over the page. */
  onPeek: (on: boolean) => void;
  onAdd: (item: StackItem) => void;
  onIterate: (page: string, reference: string, intent: string) => Promise<void>;
  onReplace: (item: StackItem) => Promise<void>;
  onDiscard: () => Promise<void>;
  onUnstack: () => void;
  onThumbLoad: (iframe: HTMLIFrameElement) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const [intent, setIntent] = useState("");
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [peeking, setPeeking] = useState(false);

  const items = stackPages(frame);
  const index = Math.max(0, stackIndex(items, route));
  const active = items[index];
  const label = itemTitle(active, index);
  const onOriginal = active.page === frame.originalPage;
  const combine = reference !== active.page && items.some((item) => item.page === reference) ? reference : "";
  const box = thumbBox(frame.w, frame.h);

  const peek = (on: boolean) => { setPeeking(on); onPeek(on); };
  const close = () => ref.current?.hidePopover();
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); close(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    if (open) ref.current?.querySelector('[aria-checked="true"]')?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [open, index]);
  useEffect(() => { setError(""); }, [index]);
  /** Discard and Unstack remove this sheet with its stack, before the popover can report that it closed. */
  const gone = useRef(() => {});
  gone.current = () => { onOpenChange(false); onPeek(false); };
  useEffect(() => () => gone.current(), []);

  return (
    <div
      id="stack-sheet"
      ref={ref}
      popover="auto"
      role="dialog"
      aria-label={`${frame.title || label}: designs in this stack`}
      className={peeking ? "peek" : undefined}
      onToggle={(e) => {
        const now = e.newState === "open";
        onOpenChange(now);
        if (!now) { peek(false); setEditing(false); setError(""); }
      }}
    >
      <header className="ss-head">
        <h2>{frame.title || label}</h2>
        <span>{index + 1} of {items.length}</span>
        <button type="button" className="ss-close" aria-label="Close" onClick={close}><Icon d="M4 4l8 8M12 4l-8 8" /></button>
      </header>

      <div className="ss-items" role="radiogroup" aria-label="Designs">
        {items.map((item, i) => (
          <button key={item.page + i} type="button" role="radio" aria-checked={i === index} disabled={busy} style={{ width: box.width }} onClick={() => { if (i !== index) onPick(item.page); }}>
            <span className="ss-thumb" style={{ width: box.width, height: box.height }}>
              {open && (
                <iframe src={thumbPath(item.page)} data-thumb="1" title={itemTitle(item, i)} tabIndex={-1} aria-hidden="true"
                  style={{ width: frame.w, height: frame.h, transform: `scale(${box.scale})` }} onLoad={(e) => onThumbLoad(e.currentTarget)} />
              )}
            </span>
            <span className="ss-name">{itemTitle(item, i)}</span>
          </button>
        ))}
      </div>

      {error && <p className="ss-error" role="alert">{error}</p>}
      {editing ? (
        <form className="ss-iterate" onSubmit={(e) => { e.preventDefault(); void run(() => onIterate(active.page, combine, intent)); }}>
          <label htmlFor="ss-intent">What should change in {label}?</label>
          <textarea id="ss-intent" rows={2} maxLength={4000} value={intent} onChange={(e) => setIntent(e.target.value)} />
          <select aria-label="Combine with" value={combine} onChange={(e) => setReference(e.target.value)}>
            <option value="">Use this design alone</option>
            {items.map((item, i) => i !== index && <option key={item.page + i} value={item.page}>Combine with {itemTitle(item, i)}</option>)}
          </select>
          <div className="ss-grid">
            <button type="button" className="ss-b" disabled={busy} onClick={() => { setEditing(false); setError(""); }}>Cancel</button>
            <button type="submit" className="ss-b main" disabled={busy}>{busy ? "Starting…" : "Create copy"}</button>
          </div>
        </form>
      ) : (
        <>
          {active.rationale && <p className="ss-why">{active.rationale}</p>}
          <div className="ss-grid">
            {frame.originalPage && (
              <button type="button" className="ss-b ss-hold" disabled={onOriginal} aria-pressed={peeking}
                onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); peek(true); }}
                onPointerUp={() => peek(false)}
                onPointerCancel={() => peek(false)}
                onKeyDown={(e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); peek(true); } }}
                onKeyUp={() => peek(false)}
                onBlur={() => peek(false)}
                onContextMenu={(e) => e.preventDefault()}
              >
                <Icon d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8ZM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6Z" />Hold for original
              </button>
            )}
            <button type="button" className="ss-b" disabled={busy} onClick={() => { setEditing(true); setError(""); }}><Icon d="M8 2l1.3 3.7L13 7 9.3 8.3 8 12 6.7 8.3 3 7l3.7-1.3Z" />Iterate</button>
            {frame.originalPage && (
              <button type="button" className="ss-b" disabled={busy || onOriginal || !isVariant(active.page)} onClick={() => void run(() => onReplace(active))}><Icon d="M2.5 5.5h10M10 3l2.5 2.5L10 8M13.5 10.5h-10M6 8l-2.5 2.5L6 13" />Replace original</button>
            )}
            <button type="button" className="ss-b main" disabled={busy} onClick={() => onAdd(active)}><Icon d="M8 3.5v9M3.5 8h9" />Add to board</button>
          </div>
          {((frame.stack?.length ?? 0) > 1 || isTake(frame)) && (
            <div className="ss-grid ss-foot">
              {(frame.stack?.length ?? 0) > 1 && <button type="button" className="ss-b quiet" disabled={busy} onClick={() => { onUnstack(); close(); }}><Icon d="M2.5 2.5h5v5h-5zM8.5 8.5h5v5h-5zM10.5 3h2.5v2.5M5.5 13H3v-2.5" />Unstack</button>}
              {isTake(frame) && <button type="button" className="ss-b quiet bad" disabled={busy} onClick={() => void run(onDiscard)}><Icon d="M2.5 4.5h11M6 4.5v-2h4v2M4 4.5l.7 9h6.6l.7-9" />Discard stack</button>}
            </div>
          )}
        </>
      )}
    </div>
  );
}
