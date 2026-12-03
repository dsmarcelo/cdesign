import { useEffect } from "react";
import { useHashState } from "../../../components/shared/useHashState";
import { CurrentCanvas, CurrentTopBar } from "../../../features/current/CurrentViewer";

/**
 * Current (shipped) viewer on a flow tab, copied from ui/. Hash states, combine with /:
 *   selected   a frame selected (label actions, resize handle, size badge)
 *   chat       corner panel open on Chat ("Hide panel")
 *   comments   corner panel open on Comments
 *   pick       element picked with the comment box open
 *   preview    Preview mode
 *   empty      tab with no pages
 */
export default function CurrentCanvasPage() {
  const [segs] = useHashState();
  const has = (s: string) => segs.includes(s);
  useEffect(() => { document.documentElement.dataset.theme = "dark"; }, []);
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-black">
      <CurrentTopBar agent={has("chat") ? "on" : "off"} />
      <CurrentCanvas mode={has("preview") ? "preview" : "design"} selected={has("selected") ? 1 : null} empty={has("empty")} picked={has("pick")}
        corner={has("chat") || has("comments")} cornerTab={has("comments") ? "comments" : "chat"} />
    </div>
  );
}
