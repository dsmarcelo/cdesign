import { useEffect, useState } from "react";
import { Button } from "../../../components/ui/Button";
import { useHashState } from "../../../components/shared/useHashState";
import { MobileDock } from "../../../features/stack/MobileDock";
import { SAMPLE_STACK, StackSheet, type StackAction } from "../../../features/stack/StackSheet";
import { StackTakeMock } from "../../../features/stack/StackTakeMock";

const TOAST: Record<StackAction, string> = {
  add: "Added to the board.", replace: "Replaced the original.", unstack: "Unstacked 4 pages.",
  discard: "Discarded the alternatives.", create: "Creating a copy. Follow it in chat.",
};

/**
 * Phone full-page view with a stack switcher in the bottom bar.
 * States: "" (closed), #stack, #stack/iterate, #stack/original (while holding), #single (page without a stack: no button).
 */
export default function MobileStack() {
  const [segs, set] = useHashState();
  const [index, setIndex] = useState(1);
  const [peek, setPeek] = useState(false);
  const [gone, setGone] = useState(false);
  const [toast, setToast] = useState<StackAction | null>(null);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 5000); return () => clearTimeout(t); }, [toast]);

  const single = gone || segs[0] === "single";
  const open = !single && segs[0] === "stack";
  const peeking = peek || (open && segs[1] === "original");
  const shown = SAMPLE_STACK[single || peeking ? 0 : index];
  const act = (a: StackAction) => {
    setToast(a);
    if (a === "add") return; // same as desktop: adding keeps the stack open
    if (a !== "create") setGone(true);
    set(null);
  };

  return (
    <div data-theme="dark" className="flex h-dvh flex-col bg-app text-fg">
      <main className="relative min-h-0 flex-1" onClick={() => open && set(null)}>
        <StackTakeMock take={shown.take} />
        {peeking && <span className="absolute left-3 top-3 rounded-full bg-raised px-3 py-1 type-label">Original</span>}
      </main>
      {toast && (
        <div role="status" className="fixed inset-x-4 top-4 z-20 flex items-center gap-2 rounded-lg bg-raised py-1 pl-4 pr-1 type-body shadow-float">
          <span className="flex-1">{TOAST[toast]}</span>
          {toast !== "create" && toast !== "add" && <Button size="touch" className="!text-fg" onClick={() => { setGone(false); setToast(null); }}>Undo</Button>}
        </div>
      )}
      {open && (
        <div className="fixed inset-x-0 bottom-0 z-10">
          <StackSheet title="Checkout" items={SAMPLE_STACK} index={index} onIndex={setIndex} peeking={peeking} onPeek={setPeek}
            iterating={segs[1] === "iterate"} onIterating={(on) => set(on ? "stack/iterate" : "stack")} onAction={act} onClose={() => set(null)} />
        </div>
      )}
      <MobileDock stackCount={single ? 1 : SAMPLE_STACK.length} stackOpen={open} onStack={() => set("stack")} />
    </div>
  );
}
