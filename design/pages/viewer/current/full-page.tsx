import { useEffect } from "react";
import { useHashState } from "../../../components/shared/useHashState";
import { CurrentPageBar, CurrentPanel, CurrentTopBar } from "../../../features/current/CurrentViewer";
import { MockScreen } from "../../../features/canvas/MockScreen";

/**
 * Current (shipped) full-page view: frame opened from the canvas (Enter). The sidebar is docked on the left here, not a corner panel.
 * Hash states: phone (device = Phone), files, comments (sidebar tab).
 */
export default function CurrentFullPage() {
  const [segs] = useHashState();
  const has = (s: string) => segs.includes(s);
  useEffect(() => { document.documentElement.dataset.theme = "dark"; }, []);
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-black">
      <CurrentTopBar sidebarOn tabs={["cdesign viewer"]} active={-1} />
      <div className="flex min-h-0 flex-1">
        <aside className="w-[340px] shrink-0 border-r border-[#262626] bg-black max-[700px]:hidden">
          <CurrentPanel tab={has("files") ? "files" : has("comments") ? "comments" : "chat"} scope="lista.tsx" frames={1} comments={has("comments") ? 2 : 0} />
        </aside>
        <main className="flex min-w-0 flex-1 flex-col">
          <CurrentPageBar device={has("phone") ? "Phone" : "Full width"} />
          <div className="flex min-h-0 flex-1 justify-center overflow-auto bg-black">
            <div className={has("phone") ? "my-4 h-[874px] w-[402px] shrink-0" : "h-full w-full"}><MockScreen kind="list" /></div>
          </div>
        </main>
      </div>
    </div>
  );
}
