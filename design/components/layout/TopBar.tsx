/**
 * Purpose: the viewer's 40px top bar: sidebar toggle, project switcher, one tab per flow, agent status and global actions.
 * Props: activeFlow (flow id, default first), agent "connected" | "working" | "offline" (default "connected"), theme "dark" | "light",
 *   sidebarOpen (default true), onToggleSidebar, onShare.
 * Change from the shipped viewer: agent status is a labelled pill (was an 8px dot on an icon), Share is a visible button, tunnel lives in More.
 * Responsive: below 700px flow tabs collapse into the project button's menu; only sidebar, agent and More remain.
 */
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { StatusDot } from "../ui/Badge";
import { flows, project } from "../shared/sample";

export type TopBarProps = {
  activeFlow?: string;
  agent?: "connected" | "working" | "offline";
  theme?: "dark" | "light";
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  onShare?: () => void;
};

const AGENT = {
  connected: { tone: "ok" as const, label: "Claude connected" },
  working: { tone: "warn" as const, label: "Claude working…" },
  offline: { tone: "neutral" as const, label: "No agent" },
};

export function TopBar({ activeFlow = flows[0].id, agent = "connected", theme = "dark", sidebarOpen = true, onToggleSidebar, onShare }: TopBarProps) {
  const a = AGENT[agent];
  return (
    <header className="flex h-10 shrink-0 items-center gap-1 border-b border-line bg-app px-1.5">
      <Button icon="sidebar" label={sidebarOpen ? "Hide sidebar" : "Show sidebar"} kbd="Ctrl+B" pressed={sidebarOpen} onClick={onToggleSidebar} />
      <button type="button" title="Switch project" className="flex h-7 max-w-44 items-center gap-1.5 rounded-control px-2 hover:bg-subtle">
        <span className="grid size-5 place-items-center rounded-[5px] bg-accent text-[10px] font-bold text-accent-fg">{project.name[0].toUpperCase()}</span>
        <span className="truncate type-title">{project.name}</span>
        <Icon name="chevronDown" size={14} className="text-muted" />
      </button>
      <span className="mx-1 h-4 w-px bg-line max-[700px]:hidden" />
      <nav aria-label="Flows" className="flex h-full min-w-0 flex-1 items-end gap-px overflow-x-auto pt-1.5 max-[700px]:hidden">
        {flows.map((f) => {
          const on = f.id === activeFlow;
          return (
            <a key={f.id} href={`#flow:${f.id}`} aria-current={on ? "page" : undefined}
              className={`group flex h-full min-w-24 max-w-52 items-center gap-2 rounded-t-[8px] pl-3 pr-1 type-label ${on ? "bg-board text-fg" : "text-muted hover:bg-surface hover:text-fg"}`}>
              <span className="truncate">{f.title}</span>
              <span className="type-caption text-faint tabular-nums">{f.frames}</span>
              <span className={`grid size-5 place-items-center rounded-[4px] hover:bg-subtle ${on ? "" : "opacity-0 group-hover:opacity-100"}`} aria-label={`Close ${f.title}`}><Icon name="x" size={12} /></span>
            </a>
          );
        })}
        <Button icon="plus" label="New flow tab" size="sm" className="mb-1 ml-1 self-center" />
      </nav>
      <div className="ml-auto flex items-center gap-1">
        <span className="flex h-7 items-center gap-2 rounded-full px-2.5 type-label text-muted ring-1 ring-line" title={a.label}>
          <StatusDot tone={a.tone} pulse={agent === "working"} /><span className="max-[900px]:hidden">{a.label}</span>
        </span>
        <Button variant="secondary" icon="share" onClick={onShare} className="max-[700px]:hidden">Share</Button>
        <Button icon={theme === "dark" ? "sun" : "moon"} label="Toggle light/dark preview" />
        <Button icon="more" label="Project tools: tunnel, export website, desktop app" />
      </div>
    </header>
  );
}

export function Preview() {
  return (
    <div className="flex flex-col gap-6 bg-app pb-6">
      <TopBar />
      <TopBar agent="working" activeFlow="estoque" />
      <TopBar agent="offline" sidebarOpen={false} theme="light" />
    </div>
  );
}
