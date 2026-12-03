import { useEffect } from "react";
import { TopBar } from "../../../components/layout/TopBar";
import { Sidebar } from "../../../components/layout/Sidebar";
import { Button } from "../../../components/ui/Button";
import { Segmented } from "../../../components/ui/Segmented";
import { MockScreen } from "../../../features/canvas/MockScreen";
import { useHashState } from "../../../components/shared/useHashState";

/**
 * Full-page view of one frame (Enter on a frame; Esc returns to the canvas).
 * Hash states: comments (sidebar tab), split (phone + desktop side by side), light.
 * Change from the shipped viewer: a breadcrumb back to the flow, labelled device segments and the page path as the title.
 */
export default function FullPage() {
  const [segs] = useHashState();
  const has = (s: string) => segs.includes(s);
  useEffect(() => { document.documentElement.dataset.theme = has("light") ? "light" : "dark"; }, [segs]);
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-app text-fg">
      <TopBar agent="connected" />
      <div className="flex min-h-0 flex-1">
        <Sidebar tab={has("comments") ? "comments" : "chat"} context={{ title: "Vendas", sub: "pages/vendas/lista.tsx" }} />
        <section className="flex min-w-0 flex-1 flex-col bg-board">
          <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line bg-surface px-2">
            <Button icon="chevronLeft" kbd="Esc">Nova venda</Button>
            <span className="text-faint">/</span><span className="truncate type-label">Vendas</span>
            <div className="ml-auto flex items-center gap-1">
              <Segmented size="sm" label="Device" value={has("split") ? "split" : "phone"} options={[
                { value: "phone", label: "Phone", icon: "phone" }, { value: "tablet", label: "Tablet", icon: "tablet" },
                { value: "desktop", label: "Desktop", icon: "desktop" }, { value: "split", label: "Split", icon: "split" }]} />
              <span className="mx-1 h-4 w-px bg-line" />
              <Button icon="target" label="Select element for the agent" kbd="S" />
              <Button icon="comment" label="Comment" kbd="C" />
              <Button icon="reload" label="Reload" />
            </div>
          </div>
          <div className="flex min-h-0 flex-1 items-start justify-center gap-6 overflow-auto p-6">
            <div className="h-[760px] w-[350px] shrink-0 overflow-hidden rounded-[28px] ring-1 ring-line-strong"><MockScreen kind="list" /></div>
            {has("split") && (
              <div className="h-[760px] min-w-[480px] flex-1 overflow-hidden rounded-card bg-white ring-1 ring-line-strong">
                <div className="flex h-full"><div className="w-56 border-r border-neutral-100 bg-neutral-50" /><div className="flex-1"><MockScreen kind="list" /></div></div>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
