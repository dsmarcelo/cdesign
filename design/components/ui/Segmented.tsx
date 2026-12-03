/**
 * Purpose: mutually exclusive choice shown inline (sidebar tabs, Design/Preview mode, device size).
 * Props: options [{value, label, icon?, count?, kbd?}], value, onChange, size "sm" | "md" (default), stretch (fill width, for the sidebar).
 * Accessibility: role="tablist"/"tab" with aria-selected; counts are part of the accessible name.
 */
import { Icon, type IconName } from "./Icon";

export type SegmentedOption = { value: string; label: string; icon?: IconName; count?: number; kbd?: string };
export type SegmentedProps = { options: SegmentedOption[]; value: string; onChange?: (v: string) => void; size?: "sm" | "md"; stretch?: boolean; label?: string };

export function Segmented({ options, value, onChange, size = "md", stretch, label }: SegmentedProps) {
  return (
    <div role="tablist" aria-label={label} className={`inline-flex gap-0.5 rounded-[8px] bg-app p-0.5 ring-1 ring-line ${stretch ? "flex w-full" : ""}`}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button key={o.value} type="button" role="tab" aria-selected={on} onClick={() => onChange?.(o.value)}
            title={o.kbd ? `${o.label} (${o.kbd})` : undefined}
            className={`inline-flex items-center justify-center gap-1.5 rounded-control type-label transition-colors ${size === "sm" ? "h-6 px-2" : "h-7 px-3"} ${stretch ? "flex-1" : ""} ${on ? "bg-subtle text-fg shadow-sm" : "text-muted hover:text-fg"}`}>
            {o.icon && <Icon name={o.icon} size={14} />}
            {o.label}
            {o.count != null && o.count > 0 && (
              <span className={`min-w-4 rounded-full px-1 type-caption tabular-nums ${on ? "bg-accent text-accent-fg" : "bg-line text-muted"}`}>{o.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function Preview() {
  return (
    <div className="flex flex-col items-start gap-4 p-6 bg-surface">
      <Segmented value="design" options={[{ value: "design", label: "Design", icon: "pencil", kbd: "D" }, { value: "preview", label: "Preview", icon: "play", kbd: "P" }]} />
      <div className="w-80"><Segmented stretch value="chat" options={[{ value: "chat", label: "Chat" }, { value: "files", label: "Files" }, { value: "comments", label: "Comments", count: 3 }]} /></div>
      <Segmented size="sm" value="phone" options={[{ value: "phone", label: "Phone", icon: "phone" }, { value: "tablet", label: "Tablet", icon: "tablet" }, { value: "desktop", label: "Desktop", icon: "desktop" }]} />
    </div>
  );
}
