/**
 * Purpose: the canvas: mode header, a board of device frames, the floating toolbar and the element comment popover.
 * Props: mode "design" (default) | "preview"; tool "select" (default) | "hand" | "comment"; selectedFrame (frame id or null);
 *   picked (show an element selected in the first frame); commenting (open the comment popover on it); empty (no frames yet); zoom (default 0.5).
 * Rules: frame chrome (labels, handles, size badge) is counter-scaled so it stays legible at any zoom; frame green = frame selection, pick blue = element selection.
 * Change from the shipped viewer: the toolbar groups tools | zoom | frame actions with dividers and shows the zoom %, the selected frame
 *   gets a labelled action row (Open, Reload, Remove), and the empty state offers the two real ways to start (add a page, ask the agent).
 */
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";
import { Segmented } from "../../components/ui/Segmented";
import { frames as all } from "../../components/shared/sample";
import { MockScreen } from "./MockScreen";

export type CanvasBoardProps = {
  mode?: "design" | "preview";
  tool?: "select" | "hand" | "comment";
  selectedFrame?: string | null;
  picked?: boolean;
  commenting?: boolean;
  empty?: boolean;
  zoom?: number;
};

const W = 402, H = 874;

export function CanvasBoard({ mode = "design", tool = "select", selectedFrame = "nova", picked = false, commenting = false, empty = false, zoom = 0.5 }: CanvasBoardProps) {
  const frames = empty ? [] : all;
  return (
    <section aria-label="Canvas" className="relative flex min-w-0 flex-1 flex-col bg-board">
      <div className="flex h-11 shrink-0 items-center justify-center gap-2 border-b min-[1025px]:justify-between border-line bg-surface px-3">
        <span className="type-caption text-muted max-[1024px]:hidden">{frames.length} frames · iPhone 402×874</span>
        <Segmented label="Canvas mode" value={mode}
          options={[{ value: "design", label: "Design", icon: "pencil", kbd: "D" }, { value: "preview", label: "Preview", icon: "play", kbd: "P" }]} />
        <span className="type-caption text-muted max-[1024px]:hidden">{mode === "design" ? "Click to select · C to comment" : "Pages are interactive"}</span>
      </div>

      <div className={`relative flex-1 overflow-hidden ${tool === "hand" ? "cursor-grab" : tool === "comment" ? "cursor-crosshair" : ""}`}>
        {empty ? (
          <div className="absolute inset-0 grid place-content-center justify-items-center gap-3 p-6 text-center">
            <span className="grid size-12 place-items-center rounded-full bg-subtle text-muted"><Icon name="layers" size={20} /></span>
            <p className="type-heading">This flow is empty</p>
            <p className="max-w-sm type-body text-muted">Each tab is a flow: pages placed side by side in reading order. Add an existing page, or ask the agent to design one.</p>
            <div className="mt-2 flex gap-2"><Button variant="primary" size="lg" icon="plus">Add a page</Button><Button variant="secondary" size="lg" icon="sparkle">Ask the agent</Button></div>
          </div>
        ) : (
          <div className="absolute left-12 top-14 origin-top-left" style={{ transform: `scale(${zoom})` }}>
            {frames.map((f, i) => {
              const sel = f.id === selectedFrame;
              return (
                <div key={f.id} className="absolute" style={{ left: f.x, top: f.y, width: W, height: H }}>
                  <div className={`absolute inset-x-0 bottom-full flex items-center gap-2 pb-3 text-[24px] ${sel ? "text-frame" : "text-muted"}`}>
                    <span className="truncate font-medium">{f.title}</span>
                    {f.page.includes("#") && <span className="rounded-[6px] bg-subtle px-2 text-[20px] text-muted">#{f.page.split("#")[1]}</span>}
                    {sel && mode === "design" && (
                      <span className="ml-auto flex gap-1 text-fg">
                        {(["expand", "reload", "trash"] as const).map((n) => <span key={n} className="grid size-10 place-items-center rounded-[8px] hover:bg-white/10"><Icon name={n} size={22} /></span>)}
                      </span>
                    )}
                  </div>
                  <div className={`absolute inset-0 overflow-hidden ${sel ? "outline-4 outline-frame" : "outline-2 outline-white/10"}`}>
                    <MockScreen kind={f.kind} picked={picked && i === 0} />
                  </div>
                  {sel && mode === "design" && <>
                    <span className="absolute -bottom-3 -right-3 size-6 rounded-[6px] border-4 border-frame bg-white" />
                    <span className="absolute left-1/2 top-full mt-4 -translate-x-1/2 rounded-[8px] bg-frame px-3 py-0.5 text-[22px] font-medium tabular-nums text-frame-fg">{W} × {H}</span>
                  </>}
                </div>
              );
            })}
          </div>
        )}

        {commenting && (
          <div role="dialog" aria-label="Element comment" className="absolute left-[368px] top-[590px] w-72 rounded-card bg-raised p-3 shadow-float">
            <p className="flex items-center gap-1.5 type-caption text-muted"><Icon name="target" size={12} className="text-pick" /><span className="font-mono">lista.tsx › button · Nova venda</span></p>
            <textarea autoFocus rows={3} placeholder="What should change here?" defaultValue="Fixar no rodapé no mobile, com safe-area."
              className="mt-2 w-full resize-none rounded-control border border-line-strong bg-app px-2 py-1.5 type-body outline-none focus:border-muted" />
            <div className="mt-2 flex items-center gap-1"><span className="type-caption text-faint">⌘↵ save · ⇧⌘↵ save & send</span>
              <Button size="sm" className="ml-auto">Cancel</Button><Button size="sm" variant="primary">Save draft</Button></div>
          </div>
        )}

        {!empty && (
          <div role="toolbar" aria-label="Canvas tools" className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-0.5 max-w-[calc(100%-24px)] overflow-x-auto rounded-[12px] bg-raised p-1 shadow-float">
            <Button size="lg" icon="cursor" label="Select" kbd="V" pressed={tool === "select"} />
            <Button size="lg" icon="hand" label="Hand" kbd="H or Space" pressed={tool === "hand"} />
            <Button size="lg" icon="comment" label="Comment" kbd="C" pressed={tool === "comment"} />
            <span className="mx-1 h-5 w-px bg-line-strong" />
            <Button size="lg" icon="zoomOut" label="Zoom out" kbd="−" />
            <button type="button" title="Zoom to 100% (0)" className="h-8 w-12 rounded-control type-label tabular-nums text-muted hover:bg-subtle hover:text-fg">{Math.round(zoom * 100)}%</button>
            <Button size="lg" icon="zoomIn" label="Zoom in" kbd="+" />
            <Button size="lg" icon="fit" label="Fit all" kbd="Shift+1" />
            <span className="mx-1 h-5 w-px bg-line-strong" />
            <Button size="lg" icon="phone">iPhone<Icon name="chevronDown" size={12} /></Button>
            <Button size="lg" icon="plus" label="Add a page to this flow" />
          </div>
        )}
      </div>
    </section>
  );
}

export function Preview() {
  return (
    <div className="grid gap-4 bg-app p-4">
      <div className="flex h-[620px] overflow-hidden rounded-card border border-line"><CanvasBoard /></div>
      <div className="flex h-[620px] overflow-hidden rounded-card border border-line"><CanvasBoard selectedFrame={null} picked commenting tool="comment" /></div>
      <div className="flex h-[620px] overflow-hidden rounded-card border border-line"><CanvasBoard mode="preview" selectedFrame={null} /></div>
      <div className="flex h-[480px] overflow-hidden rounded-card border border-line"><CanvasBoard empty /></div>
    </div>
  );
}
