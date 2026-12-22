/**
 * Purpose: the phone bottom bar (`#mdock` in ui/): menu, play/select, stack, chat pill.
 * Props: stackCount (designs in the open page's stack; the stack button only exists above 1), stackOpen, onStack.
 * Accessibility: the stack button names the count and exposes aria-expanded; every control is at least 36px with a larger hit area.
 */
import { Icon, type IconName } from "../../components/ui/Icon";

export type MobileDockProps = { stackCount?: number; stackOpen?: boolean; onStack?: () => void };

const DOCK = "relative grid size-9 shrink-0 place-items-center rounded-lg bg-line text-fg after:absolute after:-inset-x-0.5 after:-inset-y-1 active:bg-line-strong";
const Plain = ({ icon, label, className = "" }: { icon: IconName; label: string; className?: string }) => (
  <button type="button" aria-label={label} className={`${DOCK} ${className}`}><Icon name={icon} /></button>
);

export function MobileDock({ stackCount = 0, stackOpen, onStack }: MobileDockProps) {
  return (
    <nav aria-label="Viewer controls" className="flex shrink-0 items-center gap-1.5 border-t border-line bg-app px-3.5 pb-3 pt-2">
      <Plain icon="menu" label="Menu" />
      <Plain icon="play" label="Play mode: tap to select elements" className="text-frame" />
      {stackCount > 1 && (
        <button type="button" aria-haspopup="dialog" aria-expanded={!!stackOpen} aria-label={`Designs in this stack: ${stackCount}`} onClick={onStack} className={DOCK}>
          <Icon name="layers" />
          <span aria-hidden="true" className="absolute -right-1 -top-1 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 type-caption font-semibold tabular-nums text-accent-fg">{stackCount}</span>
        </button>
      )}
      <button type="button" className="flex h-9 min-w-0 flex-1 items-center rounded-lg bg-line pl-3 pr-1 text-left type-body text-muted">
        <span className="flex-1 truncate">Ask for a change</span>
        <span className="grid size-7 place-items-center rounded-control bg-line-strong"><Icon name="send" size={14} /></span>
      </button>
    </nav>
  );
}

export function Preview() {
  return <div className="flex w-[402px] flex-col gap-6 bg-board py-6"><MobileDock /><MobileDock stackCount={4} /></div>;
}
