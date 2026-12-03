import { useEffect } from "react";
import { TopBar } from "../../../components/layout/TopBar";
import { Sidebar } from "../../../components/layout/Sidebar";
import { CanvasBoard } from "../../../features/canvas/CanvasBoard";
import { ShareDialog } from "../../../features/canvas/ShareDialog";
import { useHashState } from "../../../components/shared/useHashState";

/**
 * The viewer on a flow tab. Hash states (combine with /):
 *   files | comments    sidebar tab (default chat)
 *   pick                element selected in the first frame, comment popover open
 *   preview             Preview mode
 *   empty               flow with no frames
 *   collapsed           sidebar hidden
 *   share               share dialog
 *   light               light theme
 */
export default function ViewerCanvas() {
  const [segs, setHash] = useHashState();
  const has = (s: string) => segs.includes(s);
  const tab = has("files") ? "files" : has("comments") ? "comments" : "chat";
  const toggle = (s: string, on: boolean) => setHash([...segs.filter((x) => x !== s), ...(on ? [s] : [])].join("/") || null);
  useEffect(() => { document.documentElement.dataset.theme = has("light") ? "light" : "dark"; }, [segs]);
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-app text-fg">
      <TopBar sidebarOpen={!has("collapsed")} theme={has("light") ? "light" : "dark"} agent={has("pick") ? "connected" : "working"}
        onToggleSidebar={() => toggle("collapsed", !has("collapsed"))} onShare={() => toggle("share", true)} />
      <div className="flex min-h-0 flex-1">
        {!has("collapsed") && <button type="button" aria-label="Close sidebar" onClick={() => toggle("collapsed", true)} className="fixed inset-0 top-10 z-10 bg-black/50 min-[701px]:hidden" />}
        {!has("collapsed") && <Sidebar tab={tab} onTab={(t) => setHash([...segs.filter((x) => x !== "files" && x !== "comments"), ...(t === "chat" ? [] : [t])].join("/") || null)}
          context={{ title: "Nova venda", sub: has("empty") ? "empty flow" : `4 frames · ${has("preview") ? "Preview" : "Design"} mode` }} />}
        <CanvasBoard mode={has("preview") ? "preview" : "design"} empty={has("empty")} picked={has("pick")} commenting={has("pick")}
          tool={has("pick") ? "comment" : "select"} selectedFrame={has("pick") || has("preview") ? null : "nova"} />
      </div>
      {has("share") && <ShareDialog state="created" onClose={() => toggle("share", false)} />}
    </div>
  );
}
