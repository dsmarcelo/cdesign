import { useEffect, useRef, useState } from "react";
import type { FlowFrame } from "./lib";
import { itemTitle, stackIndex, stackPages, swipeTarget } from "./stack";

const HOLD_MS = 300;
const SLOP = 10;

/**
 * Stack button of the phone bottom bar. Tap opens the sheet, hold shows the original, and a sideways drag picks
 * another design (left = next). The page changes on release, so dragging past a design does not load it.
 */
export function StackButton({ frame, route, peeking, onPeek, onPick, onTap }: {
  frame: FlowFrame;
  /** The open page, `file#state`. */
  route: string;
  peeking: boolean;
  onPeek: (on: boolean) => void;
  onPick: (page: string) => void;
  onTap: () => void;
}) {
  const items = stackPages(frame);
  const index = Math.max(0, stackIndex(items, route));
  const canPeek = !!frame.originalPage && items[index].page !== frame.originalPage;
  const press = useRef<{ x: number; mode: "tap" | "hold" | "swipe"; timer?: ReturnType<typeof setTimeout> } | null>(null);
  /** The click after a hold or a swipe must not open the sheet. */
  const handled = useRef(false);
  const [target, setTarget] = useState<number | null>(null);
  const [lingering, setLingering] = useState(false);

  useEffect(() => {
    if (!lingering) return;
    const timer = setTimeout(() => { setLingering(false); setTarget(null); }, 1200);
    return () => clearTimeout(timer);
  }, [lingering, target]);
  useEffect(() => () => clearTimeout(press.current?.timer), []);

  const end = (commit: boolean) => {
    const p = press.current;
    if (!p) return;
    press.current = null;
    clearTimeout(p.timer);
    handled.current = p.mode !== "tap";
    if (p.mode === "hold") onPeek(false);
    if (p.mode !== "swipe") return;
    if (commit && target !== null && target !== index) onPick(items[target].page);
    if (!commit) setTarget(null);
    setLingering(commit);
  };

  const shown = target ?? index;
  return (
    <>
      <button
        id="mdock-stack"
        type="button"
        className={`md-b${peeking ? " peek" : ""}`}
        popoverTarget="stack-sheet"
        aria-haspopup="dialog"
        aria-label={`Designs in this stack: ${items.length}`}
        title={`Designs in this stack. Swipe to switch${frame.originalPage ? ", hold to see the original" : ""}.`}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          handled.current = false;
          setLingering(false);
          setTarget(null);
          const p: NonNullable<typeof press.current> = { x: e.clientX, mode: "tap" };
          if (canPeek) p.timer = setTimeout(() => { p.mode = "hold"; onPeek(true); }, HOLD_MS);
          press.current = p;
        }}
        onPointerMove={(e) => {
          const p = press.current;
          if (!p || !e.isPrimary || p.mode === "hold") return;
          const dx = e.clientX - p.x;
          if (p.mode === "tap" && Math.abs(dx) > SLOP) { clearTimeout(p.timer); p.mode = "swipe"; }
          if (p.mode === "swipe") setTarget(swipeTarget(index, items.length, dx));
        }}
        onPointerUp={() => end(true)}
        onPointerCancel={() => end(false)}
        onContextMenu={(e) => e.preventDefault()}
        onClick={(e) => {
          if (handled.current) { handled.current = false; e.preventDefault(); return; }
          onTap();
        }}
      >
        {peeking ? (
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round"><path d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="1.8" /></svg>
        ) : (
          <>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round"><path d="M8 2l6 3.3-6 3.3-6-3.3zM2 8.7L8 12l6-3.3M2 11.2l6 3.3 6-3.3" /></svg>
            <span className="md-count" aria-hidden="true">{items.length}</span>
          </>
        )}
      </button>
      <div className={`md-hint${peeking || target !== null ? " on" : ""}`} role="status">
        {peeking ? <b>Original</b> : target !== null && (
          <>
            <b>{itemTitle(items[shown], shown)}</b>
            <span>{shown + 1} of {items.length}</span>
          </>
        )}
      </div>
    </>
  );
}
