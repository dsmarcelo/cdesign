/**
 * Purpose: a faithful copy of the shipped viewer (ui/App.tsx, Canvas.tsx, Chat.tsx, Review.tsx and their CSS) as of 12e3eba,
 *   used as the "current" baseline next to the proposed redesign. Exceptions to the token rule: it copies the shipped CSS literals
 *   (#0b0b0b bar, #141414 heads, #1c1c1c board, #111 toolbar, #262626 lines, #a3a3a3 muted) so differences stay visible. Don't restyle it;
 *   change it only when ui/ changes.
 * Exports: CurrentTopBar, CurrentCanvas, CurrentPanel (sidebar / corner panel content), CurrentPageBar, plus Preview.
 * Props are documented per export below.
 */
import type { ReactNode } from "react";
import { MockScreen } from "../canvas/MockScreen";

/** Shipped icons are 16×16 viewBox paths with a 1.5 stroke; copied verbatim from ui/. */
function I({ d, fill }: { d: string; fill?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" className="shrink-0"
      fill={fill ? "currentColor" : "none"} stroke={fill ? "none" : "currentColor"} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}
const D = {
  sidebar: "M3.75 2.75h8.5a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2h-8.5a2 2 0 0 1-2-2v-6.5a2 2 0 0 1 2-2zM6 3v10",
  x: "M4.5 4.5l7 7m0-7-7 7",
  plus: "M8 3v10M3 8h10",
  agent: "M4.5 5h7a2 2 0 0 1 2 2v4.5a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM8 5V2m-2.5 7h.01m5 0h.01",
  sun: "M8 5.25a2.75 2.75 0 1 0 0 5.5 2.75 2.75 0 0 0 0-5.5zM8 1v2m0 10v2M1 8h2m10 0h2M3 3l1.5 1.5m7 7L13 13m0-10-1.5 1.5m-7 7L3 13",
  design: "M2.5 13.5 4 9l7-7 3 3-7 7zM9.5 3.5l3 3",
  play: "M5 3.5v9l7.5-4.5z",
  select: "M3.5 2.5l9 4.2-3.9 1.3-1.3 3.9z",
  hand: "M5.5 8V3.5a1 1 0 0 1 2 0V7m0-4.5a1 1 0 0 1 2 0V7m0-3a1 1 0 0 1 2 0v4.5m0-2a1 1 0 0 1 2 0V10a4.5 4.5 0 0 1-4.5 4.5h-.5a4.5 4.5 0 0 1-3.6-1.8L2.6 10.2a1 1 0 0 1 1.6-1.2L5.5 10.5",
  comment: "M14 3H2v8h3v3l4-3h5z",
  minus: "M3.5 8h9",
  fit: "M2.5 6V2.5H6m4 0h3.5V6m0 4v3.5H10m-4 0H2.5V10",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  menu: "M2.5 4h11M2.5 8h11M2.5 12h11",
  open: "M9.5 2.5h4v4m0-4L8.5 7.5M6.5 13.5h-4v-4m0 4 5-5",
  reload: "M13 8a5 5 0 1 1-1.5-3.5M13 2.5V5h-2.5",
  chevron: "m4.5 6 3.5 3.5L11.5 6",
  back: "M10 3.5 5.5 8l4.5 4.5",
  terminal: "M3 4.5 6.5 8 3 11.5M8 12h5",
  clip: "M13 7.5 8 12.5a3 3 0 0 1-4.2-4.2l5.3-5.3a2 2 0 0 1 2.8 2.8L6.6 11a1 1 0 0 1-1.4-1.4L10 4.8",
  send: "M8 13V3M3.5 7.5 8 3l4.5 4.5",
};

const btn = "inline-flex h-7 items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] px-2 text-[13px] text-[#fafafa] hover:bg-[#262626]";
const ic = "inline-grid size-7 shrink-0 place-items-center rounded-[6px] hover:bg-[#262626]";

export type CurrentTopBarProps = { project?: string; tabs?: string[]; active?: number; sidebarOn?: boolean; agent?: "on" | "working" | "off" };

/** Top bar (.viewer-bar, 40px, #0b0b0b): sidebar toggle, project <select>, flow tabs, then ··· / agent icon with status dot / theme. */
export function CurrentTopBar({ project = "cdesign", tabs = ["cdesign viewer"], active = 0, sidebarOn = false, agent = "off" }: CurrentTopBarProps) {
  const dot = agent === "on" ? "bg-[#22c55e]" : agent === "working" ? "bg-[#f59e0b]" : "bg-[#a3a3a3]";
  return (
    <header className="flex h-10 shrink-0 items-center gap-0.5 border-b border-[#262626] bg-[#0b0b0b] px-1.5 text-[13px] text-[#fafafa]">
      <button type="button" title="Hide/show sidebar (Ctrl+B)" className={`${ic} ${sidebarOn ? "bg-[#262626]" : ""}`}><I d={D.sidebar} /></button>
      <button type="button" title="Switch project" className="flex h-7 max-w-40 items-center gap-6 rounded-[8px] px-2 font-semibold hover:bg-[#262626]">
        <span className="truncate">{project}</span><I d={D.chevron} />
      </button>
      <nav role="tablist" aria-label="Flows" className="flex h-full min-w-0 flex-1 items-stretch gap-px px-1 pt-1.5">
        {tabs.map((t, i) => (
          <div key={t} role="tab" aria-selected={i === active}
            className={`flex min-w-24 max-w-[200px] flex-[0_1_200px] items-center gap-1 rounded-t-[8px] pl-3 pr-1 text-[12px] ${i === active ? "bg-[#1c1c1c] text-[#fafafa]" : "text-[#a3a3a3] hover:bg-[#161616]"}`}>
            <span className="min-w-0 flex-1 truncate">{t}</span>
            <span className={`grid size-5 place-items-center rounded-[4px] hover:bg-[#262626] ${i === active ? "" : "opacity-0"}`}><svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d={D.x} /></svg></span>
          </div>
        ))}
        <button type="button" title="New tab" className={`${ic} mb-1.5 ml-1 self-center`}><I d={D.plus} /></button>
      </nav>
      <div className="flex items-center gap-0.5">
        <button type="button" title="Project tools" className={ic}><svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor"><circle cx="3" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="13" cy="8" r="1.4" /></svg></button>
        <span role="img" aria-label="Agent status" className="relative inline-grid w-[22px] place-items-center text-[#a3a3a3]">
          <I d={D.agent} /><span className={`absolute -bottom-px right-0 size-[7px] rounded-full outline-2 outline-[#0b0b0b] ${dot}`} />
        </span>
        <button type="button" title="Toggle light/dark preview" className={`${ic} bg-[#262626]`}><I d={D.sun} /></button>
      </div>
    </header>
  );
}

export type CurrentPanelProps = { tab?: "chat" | "files" | "comments"; scope?: string; frames?: number; comments?: number };

/** Sidebar content (#lside): Chat / Files / Comments tabs, the review strip, then the chat pane (status, access mode, composer). */
export function CurrentPanel({ tab = "chat", scope = "cdesign viewer", frames = 4, comments = 0 }: CurrentPanelProps) {
  return (
    <div className="flex h-full min-h-0 flex-col text-[13px] text-[#fafafa]">
      <div role="tablist" className="flex shrink-0 gap-1 px-2 pt-2">
        {(["chat", "files", "comments"] as const).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t}
            className={`inline-flex flex-1 items-center justify-center gap-1 rounded-[6px] px-1.5 py-[5px] capitalize ${tab === t ? "bg-[#262626] text-[#fafafa]" : "text-[#a3a3a3]"}`}>
            {t}{t === "comments" && comments > 0 && <span className="rounded-full bg-[#262626] px-[5px] text-[10px] leading-[1.4] text-[#a3a3a3]">{comments}</span>}
          </button>
        ))}
      </div>
      {tab === "chat" && (
        <>
          <div className="shrink-0 border-b border-[#262626] p-2">
            <div className="mb-1.5 truncate text-[#a3a3a3]">{scope}</div>
            {frames > 0
              ? <button type="button" className="rounded-[8px] border border-[#262626] px-2.5 py-[5px] text-[12px] hover:bg-[#262626]">{scope.endsWith(".tsx") ? "Review this page" : "Review this flow"}</button>
              : <small className="text-[12px]">Add a page to a flow to start reviewing.</small>}
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
            <div className="flex items-center gap-1">
              <button type="button" className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-[8px] px-2 py-[5px] font-semibold hover:bg-[#262626]"><span className="truncate">New chat</span><span className="text-[#a3a3a3]"><I d={D.chevron} /></span></button>
              <button type="button" aria-label="New chat" className={ic}><I d={D.plus} /></button>
              <button type="button" aria-label="Copy resume command" disabled className={`${ic} opacity-40`}><I d={D.terminal} /></button>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-[#a3a3a3]"><span className="size-[7px] shrink-0 rounded-full bg-[#a3a3a3]" />New chat: nothing sent yet</span>
              <span className="whitespace-nowrap rounded-full border border-[#fbbf2466] px-[7px] py-0.5 text-[11px] text-[#fbbf24]">Full access ▾</span>
            </div>
            <p className="flex-1 px-1 py-3 text-[#a3a3a3]">Ask the agent to change this design. Your project's files are edited directly and the preview reloads.</p>
            <div className="flex flex-col gap-1 rounded-[14px] border border-[#262626] bg-black p-2">
              <textarea rows={3} placeholder="Ask the agent to change this design… (/ for commands and skills)" className="min-h-14 w-full resize-none bg-transparent p-0.5 outline-none placeholder:text-[#737373]" />
              <div className="flex items-center justify-end gap-1.5">
                <button type="button" aria-label="Attach images" className={`${ic} mr-auto text-[#a3a3a3]`}><I d={D.clip} /></button>
                <span className="rounded-[8px] px-1.5 py-1 text-[#a3a3a3]">Agent Default</span>
                <button type="button" aria-label="Send" className="grid size-[30px] place-items-center rounded-full bg-[#fafafa] text-black opacity-40"><I d={D.send} /></button>
              </div>
            </div>
          </div>
        </>
      )}
      {tab === "files" && (
        <div className="min-h-0 flex-1 overflow-auto p-2">
          <input type="search" placeholder="Filter files…" className="mb-2 w-full rounded-[6px] border border-[#262626] bg-black px-2 py-1.5" />
          {["pages", "components", "features"].map((d) => (
            <div key={d}><div className="flex items-center gap-1.5 rounded-[6px] px-2 py-1.5 text-[12px] font-semibold"><span className="mx-0.5 size-1.5 -rotate-45 border-b-[1.5px] border-r-[1.5px] border-[#a3a3a3]" />{d}</div></div>
          ))}
        </div>
      )}
      {tab === "comments" && (
        <div className="min-h-0 flex-1 overflow-auto p-2">
          {comments === 0 ? <small className="text-[#a3a3a3]">No comments yet. Toggle Comment and click an element.</small> : (
            [["lista.tsx", "Botão principal deveria ficar fixo no rodapé no mobile."], ["nova-venda.tsx", "Trocar 'Cliente' por 'Para quem é a venda?'"]].slice(0, comments).map(([f, t]) => (
              <div key={t} className="mb-2 rounded-[8px] border border-[#262626] p-2">
                <span className="mb-1 block break-all text-[11px] text-[#a3a3a3]">design/pages/vendas/{f} · button</span>
                <span className="text-[10px] uppercase text-[#fafafa]">draft</span>
                <p className="my-1">{t}</p>
                <button type="button" className="mr-1 mt-1.5 rounded-[8px] border border-[#262626] px-2 py-0.5 text-[11px]">Edit</button>
                <button type="button" className="mt-1.5 rounded-[8px] border border-[#262626] px-2 py-0.5 text-[11px]">Delete</button>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

export type CurrentCanvasProps = { mode?: "design" | "preview"; selected?: number | null; zoom?: number; device?: "phone" | "tablet" | "desktop"; empty?: boolean; picked?: boolean; corner?: boolean; menu?: boolean; cornerTab?: CurrentPanelProps["tab"] };

const TITLES = ["Vendas", "Nova venda", "Selecionar cliente", "Confirmação"];
/** Frame size presets, smallest to largest; desktop is the biggest. */
const DEVICES = [["phone", "iPhone 18 · 402×874", "M5 2h6v12H5zM7.5 12h1"], ["tablet", "iPad · 820×1180", "M3.5 2h9v12h-9zM7.5 12h1"], ["desktop", "Desktop · 1440×900", "M2 3h12v8H2zM6 13.5h4"]] as const;
const KINDS = ["list", "form", "sheet", "done"] as const;

/** Canvas (#map): mode head, frames with labels and actions, bottom toolbar, the corner Chat launcher and panel, and the element comment box. */
export function CurrentCanvas({ mode = "design", selected = null, zoom = 0.64, device = "phone", empty = false, picked = false, corner = false, menu = false, cornerTab = "chat" }: CurrentCanvasProps) {
  const z = zoom * 0.62;
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[#1c1c1c] text-[13px] text-[#fafafa]">
      <div className="pointer-events-none absolute inset-x-0 top-3 z-[4] flex justify-center">
        <div role="group" aria-label="Canvas mode" className="pointer-events-auto inline-flex gap-0.5 rounded-[12px] border border-[#2e2e2e] bg-[#111] p-1 shadow-[0_8px_24px_#0008]">
          {([["design", "Design", D.design], ["preview", "Preview", D.play]] as const).map(([v, l, d]) => (
            <button key={v} type="button" aria-pressed={mode === v}
              className={`inline-flex h-7 items-center gap-1.5 rounded-[6px] px-3 text-[12px] font-medium ${mode === v ? "bg-[#262626] text-[#fafafa]" : "text-[#a3a3a3]"}`}>
              <svg viewBox="0 0 16 16" width="14" height="14" fill={v === "preview" ? "none" : "none"} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>{l}
            </button>
          ))}
        </div>
      </div>
      <div className="relative flex-1 overflow-hidden">
        {empty ? (
          <div className="absolute inset-0 grid place-content-center justify-items-center gap-3 text-center text-[#a3a3a3]">
            <p className="m-0 max-w-[360px] leading-normal">This tab has no pages yet.</p>
            <button type="button" className="rounded-[8px] border border-[#262626] bg-black px-2.5 py-[5px] text-[#fafafa]">Add a page</button>
          </div>
        ) : (
          <div className="absolute left-[6%] top-[12%] origin-top-left" style={{ transform: `scale(${z})` }}>
            {TITLES.map((t, i) => {
              const sel = selected === i;
              return (
                <div key={t} className="absolute" style={{ left: i * 482, top: 0, width: 402, height: 874 }}>
                  <div className={`absolute inset-x-0 bottom-full flex items-center gap-[.4em] whitespace-nowrap pb-[10px] ${sel ? "text-[#4ade80]" : "text-[#a3a3a3]"}`} style={{ fontSize: 12 / z, height: 28 / z }}>
                    <span className="truncate font-medium">{t}</span>
                    {sel && <span className="ml-auto inline-flex gap-[.15em]">{[D.open, D.reload, D.x].map((d) => <span key={d} className="grid size-[1.9em] place-items-center"><svg viewBox="0 0 16 16" width="1.25em" height="1.25em" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d={d} /></svg></span>)}</span>}
                  </div>
                  <div className="absolute inset-0 overflow-hidden" style={{ outline: sel ? `${2 / z}px solid #4ade80` : `${1 / z}px solid #ffffff14` }}>
                    <MockScreen kind={KINDS[i]} picked={picked && i === 0} />
                  </div>
                  {sel && <>
                    <span className="absolute rounded-[3px] border-[#4ade80] bg-white" style={{ right: -7 / z, bottom: -7 / z, width: 14 / z, height: 14 / z, borderWidth: 2 / z }} />
                    <span className="absolute left-1/2 top-full -translate-x-1/2 whitespace-nowrap rounded-[.4em] bg-[#4ade80] px-[.6em] py-[.15em] tabular-nums text-[#052e16]" style={{ fontSize: 11 / z, marginTop: 8 / z }}>402 × 874</span>
                  </>}
                </div>
              );
            })}
          </div>
        )}
        {picked && (
          <div className="absolute bottom-[72px] right-4 z-10 grid w-[340px] gap-2 rounded-[12px] border border-[#404040] bg-[#111] p-3 shadow-[0_8px_24px_#0008]">
            <label className="text-[13px] font-semibold">Comment</label>
            <small className="truncate text-[#a3a3a3]">design/pages/vendas/lista.tsx · button</small>
            <textarea className="min-h-20 w-full rounded-[6px] border border-[#525252] bg-black p-2" defaultValue="Fixar no rodapé no mobile." />
            <div className="flex justify-end gap-1"><button type="button" className="rounded-[8px] border border-[#262626] px-2.5 py-[5px]">Cancel</button><button type="button" className="rounded-[8px] border border-[#fafafa] bg-[#fafafa] px-2.5 py-[5px] text-black">Save</button></div>
          </div>
        )}
      </div>
      {!empty && (
        <div role="toolbar" aria-label="Canvas tools" className="absolute bottom-4 left-1/2 z-[4] flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-[12px] border border-[#2e2e2e] bg-[#111] p-1 shadow-[0_8px_24px_#0008]">
          {[D.select, D.hand, D.comment].map((d, i) => (
            <button key={d} type="button" className={`inline-flex h-8 min-w-8 items-center justify-center rounded-[8px] px-2 ${(picked ? i === 2 : i === 0) ? "bg-[#262626] text-[#fafafa]" : "text-[#d4d4d4] hover:bg-[#1f1f1f]"}`}><I d={d} /></button>
          ))}
          <span className="mx-1 h-5 w-px bg-[#2e2e2e]" />
          <div role="group" aria-label="Frame size: applies to every frame in this tab" className="flex gap-0.5">
            {DEVICES.map(([v, l, d]) => (
              <button key={v} type="button" title={l} aria-label={l} aria-pressed={device === v} className={`inline-flex h-8 min-w-8 items-center justify-center rounded-[8px] px-2 ${device === v ? "bg-[#262626] text-[#fafafa]" : "text-[#d4d4d4] hover:bg-[#1f1f1f]"}`}><I d={d} /></button>
            ))}
          </div>
          <span className="mx-1 h-5 w-px bg-[#2e2e2e]" />
          <button type="button" title={selected === null ? "Select a frame to fit it to the screen" : "Fit selected frame to screen"} disabled={selected === null} className={`${btn} h-8 text-[#d4d4d4] disabled:cursor-not-allowed disabled:text-[#525252] disabled:hover:bg-transparent`}><I d={D.fit} /></button>
        </div>
      )}
      {!empty && (
        <div className="absolute right-3 top-3 z-[5]">
          <button type="button" aria-label="Canvas menu" aria-haspopup="menu" aria-expanded={menu} className={`inline-grid size-9 place-items-center rounded-[12px] border border-[#2e2e2e] bg-[#111] shadow-[0_8px_24px_#0008] ${menu ? "text-[#fafafa]" : "text-[#d4d4d4] hover:bg-[#1f1f1f]"}`}><I d={D.menu} /></button>
          {menu && (
            <div role="menu" className="absolute right-0 top-11 grid w-[240px] gap-0.5 rounded-[12px] border border-[#2e2e2e] bg-[#111] p-1 text-[12px] text-[#d4d4d4] shadow-[0_8px_24px_#0008]">
              <button type="button" role="menuitem" className="flex h-8 items-center gap-2 rounded-[8px] px-2 hover:bg-[#1f1f1f]"><I d={D.plus} />Add page</button>
              <span className="my-0.5 h-px bg-[#2e2e2e]" />
              <button type="button" role="menuitem" className="flex h-8 items-center gap-2 rounded-[8px] px-2 hover:bg-[#1f1f1f]"><I d={D.more} />More options</button>
            </div>
          )}
        </div>
      )}
      {corner && (
        <div className="absolute bottom-14 right-3 z-[18] h-[min(490px,calc(100%-82px))] w-[min(360px,calc(100%-24px))] overflow-hidden rounded-[12px] border border-[#262626] bg-black shadow-[0_10px_28px_#0007]">
          <CurrentPanel tab={cornerTab} frames={empty ? 0 : 4} comments={cornerTab === "comments" ? 2 : 0} />
        </div>
      )}
      <button type="button" className="absolute bottom-3 right-3 z-[18] min-h-[34px] rounded-[8px] border border-[#262626] bg-black px-2.5 py-[5px] shadow-[0_2px_12px_#0006]">{corner ? "Hide panel" : "Chat"}</button>
    </div>
  );
}

export type CurrentPageBarProps = { page?: string; device?: string };

/** Full-page bar (.page-bar, #141414): back to canvas, page name, device select, width presets, select/comment, reload. */
export function CurrentPageBar({ page = "design/pages/vendas/lista.tsx", device = "Full width" }: CurrentPageBarProps) {
  const devs: [string, ReactNode][] = [["Full width", "M2 3.5h12v8H2zM6 13.5h4"], ["Tablet (768px)", "M4 2h8v12H4z"], ["Phone", "M5 2h6v12H5z"], ["Responsive", "M2 4h9v8H2zM13 6v6"], ["Split", "M2 3h5v10H2zM9 3h5v10H9z"]].map(([t, d]) => [t as string, <I d={d as string} />]);
  return (
    <div className="flex min-h-10 w-full shrink-0 items-center gap-1 overflow-x-auto border-b border-[#262626] bg-[#141414] px-2 text-[13px] text-[#fafafa]">
      <button type="button" title="Back to the canvas (Esc)" className={`${btn} text-[#d4d4d4]`}><I d={D.back} />Canvas</button>
      <span className="min-w-0 flex-1 truncate text-[12px] text-[#a3a3a3]">{page.split("/").pop()} <small className="text-[#737373]">{page}</small></span>
      <div className="flex gap-0.5">{devs.map(([t, icn]) => <button key={t} type="button" title={t} className={`${ic} ${t === device ? "bg-[#262626]" : ""}`}>{icn}</button>)}</div>
      <button type="button" title="Fit preview height" className={ic}><I d={D.fit} /></button>
      <button type="button" title="Select element for the agent (S)" className={ic}><I d={D.select} /></button>
      <button type="button" title="Comment (C)" className={ic}><I d={D.comment} /></button>
    </div>
  );
}

export function Preview() {
  return (
    <div className="flex flex-col gap-6 bg-black p-4">
      <CurrentTopBar />
      <div className="flex h-[560px] flex-col overflow-hidden border border-[#262626]"><CurrentCanvas selected={1} menu /></div>
      <div className="flex h-[560px] flex-col overflow-hidden border border-[#262626]"><CurrentCanvas corner picked /></div>
      <CurrentPageBar />
    </div>
  );
}
