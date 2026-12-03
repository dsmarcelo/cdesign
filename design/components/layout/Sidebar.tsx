/**
 * Purpose: the left sidebar (320px): Chat / Files / Comments, with what you are looking at on top.
 * Props: tab "chat" (default) | "files" | "comments"; onTab; context (title + subtitle of the open flow or page).
 * Change from the shipped viewer: the Comments tab shows the draft count; the context line names the flow and frame count
 *   instead of the generic "Canvas / Add a page…".
 */
import { Segmented } from "../ui/Segmented";
import { ChatPanel } from "../../features/chat/ChatPanel";
import { CommentsPanel } from "../../features/comments/CommentsPanel";
import { FileTree } from "../../features/files/FileTree";
import { comments } from "../shared/sample";

export type SidebarProps = { tab?: "chat" | "files" | "comments"; onTab?: (t: string) => void; context?: { title: string; sub: string } };

export function Sidebar({ tab = "chat", onTab, context = { title: "Nova venda", sub: "4 frames · Design mode" } }: SidebarProps) {
  const drafts = comments.filter((c) => c.status === "draft").length;
  return (
    <aside aria-label="Chat, files and comments" className="flex w-80 shrink-0 flex-col border-r border-line bg-surface max-[700px]:fixed max-[700px]:inset-y-10 max-[700px]:left-0 max-[700px]:z-20 max-[700px]:w-[88vw] max-[700px]:max-w-80">
      <div className="p-3">
        <Segmented stretch label="Sidebar" value={tab} onChange={onTab}
          options={[{ value: "chat", label: "Chat" }, { value: "files", label: "Files" }, { value: "comments", label: "Comments", count: drafts }]} />
        <div className="mt-3 flex items-baseline gap-2 px-1">
          <span className="truncate type-label">{context.title}</span><span className="truncate type-caption text-muted">{context.sub}</span>
        </div>
      </div>
      {tab === "chat" && <ChatPanel />}
      {tab === "files" && <FileTree />}
      {tab === "comments" && <CommentsPanel />}
    </aside>
  );
}

export function Preview() {
  return (
    <div className="flex h-[760px] gap-4 bg-app p-4">
      <Sidebar /><Sidebar tab="files" /><Sidebar tab="comments" />
    </div>
  );
}
