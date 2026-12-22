/**
 * Purpose: phone version of the stack viewer. A bottom sheet that switches the page behind it and carries the desktop stack actions.
 * Props: title, items (StackSheetItem[]; the one with `original` is the source screen), index, onIndex, peeking / onPeek (hold to see the original),
 *   iterating / onIterating (swaps the actions for the iterate form), onAction (add | replace | unstack | discard | create), onClose.
 * States: the original selected disables Original and Replace; peeking hides the sheet body so the whole page shows.
 * Accessibility: non-blocking dialog, designs are a radio group, 44px targets. No backdrop tint: the page's colours must stay true while comparing.
 */
import { useEffect, useRef } from "react";
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";
import { StackTakeMock, type StackTakeMockProps } from "./StackTakeMock";

export type StackSheetItem = { take: StackTakeMockProps["take"]; title: string; rationale: string; original?: boolean };
export type StackAction = "add" | "replace" | "unstack" | "discard" | "create";
export type StackSheetProps = {
  title: string; items: StackSheetItem[]; index: number; onIndex: (i: number) => void;
  peeking?: boolean; onPeek?: (on: boolean) => void;
  iterating?: boolean; onIterating?: (on: boolean) => void;
  onAction?: (a: StackAction) => void; onClose?: () => void;
};

export function StackSheet({ title, items, index, onIndex, peeking, onPeek, iterating, onIterating, onAction, onClose }: StackSheetProps) {
  const active = items[index];
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => { strip.current?.querySelector("[aria-checked=true]")?.scrollIntoView({ inline: "center", block: "nearest" }); }, [index]);
  return (
    <section role="dialog" aria-label={`${title}: designs in this stack`}
      className={`flex max-h-[80dvh] flex-col overflow-y-auto overscroll-contain rounded-t-2xl border-t border-line-strong bg-raised pb-4 text-fg shadow-float transition-opacity duration-150 motion-reduce:transition-none ${peeking ? "opacity-0" : ""}`}>
      <span aria-hidden="true" className="mx-auto mt-2 h-1 w-8 shrink-0 rounded-full bg-line-strong" />
      <header className="flex shrink-0 items-center gap-2 pl-4 pr-2">
        <h2 className="min-w-0 truncate type-title">{title}</h2>
        <span className="flex-1 type-label tabular-nums text-muted">{index + 1} of {items.length}</span>
        <Button size="touch" icon="x" label="Close" onClick={onClose} />
      </header>

      <div ref={strip} role="radiogroup" aria-label="Designs" className="flex shrink-0 snap-x gap-3 overflow-x-auto px-4 pb-1 pt-1 [scrollbar-width:none]">
        {items.map((it, i) => (
          <button key={it.take} type="button" role="radio" aria-checked={i === index} onClick={() => onIndex(i)} className="w-[84px] shrink-0 snap-center text-left">
            <span className={`relative block h-[148px] w-[84px] overflow-hidden rounded-lg outline-2 -outline-offset-1 ${i === index ? "outline-accent" : "outline-transparent opacity-60"}`}>
              <span inert className="absolute left-0 top-0 block h-[708px] w-[402px] origin-top-left scale-[0.209]"><StackTakeMock take={it.take} /></span>
            </span>
            <span className={`mt-1.5 block truncate type-label ${i === index ? "text-fg" : "text-muted"}`}>{it.title}</span>
          </button>
        ))}
      </div>

      {iterating ? (
        <form className="flex shrink-0 flex-col gap-2 px-4 pt-3" onSubmit={(e) => { e.preventDefault(); onAction?.("create"); }}>
          <label className="type-label text-muted" htmlFor="iterate-intent">What should change in {active.title}?</label>
          <textarea id="iterate-intent" rows={2} placeholder="Make the total smaller and move payment up" className="w-full resize-none rounded-lg border border-line-strong bg-app px-3 py-2 text-[16px] leading-6 placeholder:text-faint" />
          <span className="relative">
            <select aria-label="Combine with" className="h-11 w-full appearance-none rounded-lg border border-line-strong bg-app px-3 text-[16px]">
              <option>Use this design alone</option>
              {items.map((it, i) => i !== index && <option key={it.take}>Combine with {it.title}</option>)}
            </select>
            <Icon name="chevronDown" className="pointer-events-none absolute right-3 top-3.5 text-muted" />
          </span>
          <div className="grid grid-cols-2 gap-2">
            <Button size="touch" variant="secondary" onClick={() => onIterating?.(false)}>Cancel</Button>
            <button type="submit" className="h-11 rounded-control bg-accent type-body font-medium text-accent-fg">Create copy</button>
          </div>
        </form>
      ) : (
        <div className="shrink-0 px-4 pt-2">
          <p className="min-h-10 type-body text-muted">{active.rationale}</p>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button type="button" disabled={active.original} aria-pressed={!!peeking}
              onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); onPeek?.(true); }} onPointerUp={() => onPeek?.(false)} onPointerCancel={() => onPeek?.(false)}
              onKeyDown={(e) => { if (e.key === " " || e.key === "Enter") onPeek?.(true); }} onKeyUp={() => onPeek?.(false)} onContextMenu={(e) => e.preventDefault()}
              className="inline-flex h-11 touch-none select-none items-center justify-center gap-2 rounded-control border border-line-strong bg-surface type-body font-medium text-fg disabled:opacity-40">
              <Icon name="eye" />Hold for original
            </button>
            <Button size="touch" variant="secondary" icon="sparkle" onClick={() => onIterating?.(true)}>Iterate</Button>
            <Button size="touch" variant="secondary" icon="replace" disabled={active.original} onClick={() => onAction?.("replace")}>Replace original</Button>
            <Button size="touch" variant="primary" icon="plus" onClick={() => onAction?.("add")}>Add to board</Button>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 border-t border-line pt-2">
            <Button size="touch" icon="unstack" onClick={() => onAction?.("unstack")}>Unstack</Button>
            <Button size="touch" icon="trash" className="!text-bad" onClick={() => onAction?.("discard")}>Discard stack</Button>
          </div>
        </div>
      )}
    </section>
  );
}

export const SAMPLE_STACK: StackSheetItem[] = [
  { take: "original", title: "Original", rationale: "The current screen on the board.", original: true },
  { take: "summary", title: "Total first", rationale: "Leads with the total and arrival date, so the cost is clear before any form field." },
  { take: "steps", title: "One step at a time", rationale: "Splits checkout into three short steps with one decision on each screen." },
  { take: "express", title: "Express pay", rationale: "Puts saved payment methods on top. The form becomes the fallback." },
];

export function Preview() {
  return (
    <div className="flex items-end gap-6 bg-board p-6">
      {[0, 1].map((i) => <div key={i} className="w-[402px]"><StackSheet title="Checkout" items={SAMPLE_STACK} index={i} onIndex={() => {}} /></div>)}
      <div className="w-[402px]"><StackSheet title="Checkout" items={SAMPLE_STACK} index={1} onIndex={() => {}} iterating /></div>
    </div>
  );
}
