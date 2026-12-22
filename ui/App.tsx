import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChatPane, type ChatScope } from "./Chat";
import { FeedbackPane, type ReattachCandidate } from "./Feedback";
import { FlowSaver, httpFlowTransport } from "./flow-save";
import { forgetChecks, isCurrent, reloadPreview, reloadStale, RELOAD_EVENT, type Keep } from "./reload";
import { matchReviewElements, Review, reviewAPI, ReviewVariant, showProposals, type ReviewFocus } from "./Review";
import { reviewNodes, type ReviewPick } from "../src/review-dom";
import { DesktopAbout, DesktopUpdate, InstallCliButton, useDesktopUpdate } from "./Desktop";
import { Diagnostics } from "./Diagnostics";
import { TokensDialog, type TokensRequest } from "./TokensDialog";
import { ProjectSetup, type SetupRequest } from "./ProjectSetup";
import { ShareDialog, TunnelDialog, UpdateDialog, WebsiteDialog } from "./Dialogs";
import {
  DEVICES,
  EMPTY_UNDO,
  flowOfHash,
  isMapHash,
  isComponentsHash,
  lsGet,
  lsSet,
  pageHash,
  pagePath,
  previewPath,
  splitState,
  ssGet,
  ssSet,
  postSelection,
  SELECTION_KEY,
  selectionPage,
  type BoardElement,
  type CommentItem,
  type FlowFrame,
  type FlowsData,
  type ProjectInfo,
  type SidebarTab,
  type ToastAction,
  type TunnelInfo,
  type UndoState,
  type ViewerMode,
  openDialog,
} from "./lib";
import { orderTabs, registeredActions, SHORTCUTS, shortcutId, type TabPrefs } from "./actions";
import { Palette, type PaletteItem, type PaletteView } from "./Palette";
import { Canvas } from "./Canvas";
import { frameOfRoute, frameTitle, newFrame, stackPages, unstack } from "./stack";
import { StackButton } from "./StackButton";
import { StackSheet } from "./StackSheet";
import { CHAT_PREFILL_EVENT, Components, SHEET_PICKS_EVENT } from "./Components";

type TreeNode = { dirs: Record<string, TreeNode>; files: { name: string; path: string }[] };

function buildTree(list: string[]): TreeNode {
  const root: TreeNode = { dirs: {}, files: [] };
  for (const f of list) {
    const parts = f.slice("design/".length).split("/");
    const name = parts.pop()!;
    let n = root;
    for (const p of parts) n = n.dirs[p] ??= { dirs: {}, files: [] };
    n.files.push({ name, path: f });
  }
  return root;
}

function FileTree({
  node,
  prefix,
  cur,
  opened,
  forceOpen,
  onToggle,
  onSelect,
}: {
  node: TreeNode;
  prefix: string;
  cur: string | null;
  opened: Set<string>;
  forceOpen?: boolean;
  onToggle: (key: string, open: boolean) => void;
  onSelect: (path: string) => void;
}) {
  return (
    <>
      {Object.entries(node.dirs)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, d]) => {
          let label = name;
          let curNode = d;
          while (!curNode.files.length && Object.keys(curNode.dirs).length === 1) {
            const [k, v] = Object.entries(curNode.dirs)[0];
            label += "/" + k;
            curNode = v;
          }
          const key = prefix + label;
          return (
            <details
              key={key}
              open={forceOpen || opened.has(key)}
              onToggle={(e) => onToggle(key, e.currentTarget.open)}
            >
              <summary>{label}</summary>
              <div className="kids">
                <FileTree
                  node={curNode}
                  prefix={key + "/"}
                  cur={cur}
                  opened={opened}
                  forceOpen={forceOpen}
                  onToggle={onToggle}
                  onSelect={onSelect}
                />
              </div>
            </details>
          );
        })}
      {[...node.files]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((f) => (
          <button
            key={f.path}
            className={`f${f.path === cur ? " sel" : ""}`}
            title={f.path}
            onClick={() => onSelect(f.path)}
          >
            {f.name}
          </button>
        ))}
    </>
  );
}

const getTheme = () => lsGet("cd-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

const liveReviewFrameStates = () => Array.from(document.querySelectorAll<HTMLIFrameElement>("#map [data-frame] iframe[src]:not([data-review-live])")).flatMap((iframe) => {
  const frame = iframe.closest<HTMLElement>("[data-frame]");
  const configuredPage = frame?.dataset.screen;
  if (!configuredPage || !frame.dataset.frame) return [];
  try {
    const live = iframe.contentWindow?.location;
    const saved = new URL(previewPath(configuredPage), location.href);
    if (live?.origin === saved.origin && live.pathname === saved.pathname && live.search === saved.search)
      return [{ frameId: frame.dataset.frame, configuredPage, hash: live.hash }];
  } catch { /* The iframe has navigated away from its preview entry. */ }
  return [];
});

/** The URL each full-page preview was last sent to, until that document loads. */
const pendingLoads = new WeakMap<HTMLIFrameElement, string>();

/** Screens a review of the flow would cover, with their documents once loaded. */
const flowNoteFrames = () => Array.from(document.querySelectorAll<HTMLElement>("#map [data-frame]")).flatMap((frame) => {
  const page = frame.dataset.screen;
  const iframe = frame.querySelector<HTMLIFrameElement>("iframe[src]:not([data-review-live])");
  return page ? [{ id: frame.dataset.frame!, page, doc: iframe?.contentDocument ?? null }] : [];
});

/** Flow tablist that scrolls sideways with hidden scrollbars: chevrons appear on an overflowing side
 *  (for mice without horizontal scroll), and a vertical wheel scrolls the tabs horizontally. */
/** Left and Right move between tabs, so a long list stays reachable without tabbing through every button. */
function focusTab(e: React.KeyboardEvent<HTMLElement>) {
  const tabs = [...e.currentTarget.parentElement!.querySelectorAll<HTMLElement>('[role="tab"]')];
  const i = tabs.indexOf(e.currentTarget);
  const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  tabs[(to + tabs.length) % tabs.length].focus();
}

function ScrollTabs({ active, children }: { active: string | undefined; children: React.ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const [edge, setEdge] = useState({ l: false, r: false });
  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const l = el.scrollLeft > 1;
    const r = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdge((e) => (e.l === l && e.r === r ? e : { l, r }));
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    for (const c of el.children) ro.observe(c);
    return () => ro.disconnect();
  });
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  const by = (dir: number) => {
    const el = ref.current;
    if (el) el.scrollBy({ left: dir * Math.max(120, el.clientWidth * 0.7), behavior: "smooth" });
  };
  const chevron = (dir: number) => (
    <button
      type="button"
      className="ic tab-scroll"
      tabIndex={-1}
      aria-label={dir < 0 ? "Scroll tabs left" : "Scroll tabs right"}
      onClick={() => by(dir)}
    >
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d={dir < 0 ? "M10 3.5 5.5 8l4.5 4.5" : "M6 3.5 10.5 8 6 12.5"} />
      </svg>
    </button>
  );
  return (
    <>
      {edge.l && chevron(-1)}
      <nav
        ref={ref}
        className="tabs"
        role="tablist"
        aria-label="Flows"
        onScroll={update}
        onWheel={(e) => {
          const el = e.currentTarget;
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) el.scrollLeft += e.deltaY;
        }}
      >
        {children}
      </nav>
      {edge.r && chevron(1)}
    </>
  );
}

export function App() {
  const tabIdRef = useRef(Math.random().toString(36).slice(2, 10));
  const openedWithoutHashRef = useRef(!location.hash.slice(1));
  const viewerInstanceRef = useRef<string | undefined>(undefined);
  /** One lifecycle for the daemon connection; `held` is a restart waiting on unsaved layouts. */
  const [conn, setConn] = useState<"connecting" | "connected" | "reconnecting" | "resyncing" | "held">("connecting");
  const restartingRef = useRef(false);
  const revRef = useRef<number | undefined>(undefined);
  const installPromptRef = useRef<{ prompt: () => Promise<void>; userChoice: Promise<unknown> } | null>(null);
  const lastMapRef = useRef<string | null>(null);
  const mapKeyRef = useRef("");

  const fr1Ref = useRef<HTMLIFrameElement>(null);
  const fr2Ref = useRef<HTMLIFrameElement>(null);
  const d1Ref = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const lsideRef = useRef<HTMLElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const toolsPopoverRef = useRef<HTMLDivElement>(null);
  const toolsToggleRef = useRef<HTMLButtonElement>(null);
  const updateDialogRef = useRef<HTMLDialogElement>(null);
  const tunnelDialogRef = useRef<HTMLDialogElement>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [currentProject, setCurrentProject] = useState<string | null | undefined>(undefined);
  const [projectList, setProjectList] = useState<ProjectInfo[]>([]);
  const [remote, setRemote] = useState(false);
  const [missing, setMissing] = useState<Omit<ProjectInfo, "url">[]>([]);
  const [setup, setSetup] = useState<SetupRequest>({ seq: 0 });
  const [checkSeq, setCheckSeq] = useState(0);
  const [tokensReq, setTokensReq] = useState<TokensRequest>({ seq: 0 });

  const [files, setFiles] = useState<string[]>([]);
  const filesRef = useRef(files);
  filesRef.current = files;
  const [fileFilter, setFileFilter] = useState("");
  const [cur, setCurState] = useState<string | null>(() => {
    const h = pageHash();
    return isMapHash(h) || isComponentsHash(h) ? null : splitState(h)[0] || null;
  });
  const [sheet, setSheet] = useState(() => isComponentsHash(pageHash()));
  const [isReact, setIsReact] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(() => {
    const saved = lsGet("cd-cmp-insp");
    return saved ? saved !== "0" : !matchMedia("(max-width:700px)").matches; // on a phone it covers the sheet: closed until asked for
  });
  const [catalogSeq, setCatalogSeq] = useState(0);
  const [curFragment, setCurFragment] = useState(() => splitState(pageHash())[1]);
  const [mapRoute, setMapRoute] = useState<string | null>(() => {
    const h = pageHash();
    return isMapHash(h) ? h : null;
  });
  const [serverFlows, setFlowsData] = useState<FlowsData>({ flows: [] });
  const flowSaver = useMemo(() => new FlowSaver(httpFlowTransport()), []);
  const [saveTick, setSaveTick] = useState(0);
  useEffect(() => flowSaver.subscribe(() => setSaveTick((n) => n + 1)), [flowSaver]);
  /** Confirmed server flows with unsaved layouts overlaid (see ui/flow-save.ts). */
  const flowsData = useMemo(() => flowSaver.view(serverFlows), [flowSaver, serverFlows, saveTick]);
  const [interact, setInteract] = useState(() => ssGet("cd-interact") === "1");
  const [renamingTab, setRenamingTab] = useState<string | null>(null);
  const [palette, setPaletteState] = useState<PaletteView>(null);
  const [paletteSeq, setPaletteSeq] = useState(0);
  const setPalette = useCallback((v: PaletteView) => {
    setPaletteState(v);
    if (v) setPaletteSeq((n) => n + 1);
  }, []);
  const [frameRequest, setFrameRequest] = useState<{ flow: string; frame: string } | null>(null);
  const [componentRequest, setComponentRequest] = useState<string | null>(null);
  const [components, setComponents] = useState<{ file: string; name: string; folder: string }[]>([]);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const commentsRef = useRef<CommentItem[]>([]);
  const commentsLoadedRef = useRef(false);
  const [reattachingId, setReattachingId] = useState<string | null>(null);
  const reattachingIdRef = useRef<string | null>(null);
  reattachingIdRef.current = reattachingId;
  const [reattachCandidate, setReattachCandidate] = useState<ReattachCandidate | null>(null);
  const [agentState, setAgentState] = useState<"" | "on" | "working">("");
  const [mode, setModeState] = useState<ViewerMode>(null);
  const [theme, setTheme] = useState<string>(getTheme);

  const [cornerOpen, setCornerOpen] = useState(() => ssGet("cd-flow-chat") === "1");
  const [reviewFocus, setReviewFocus] = useState<ReviewFocus | null>(null);
  const reviewFlashTurnRef = useRef<number | null>(null);
  const [reviewActive, setReviewActive] = useState(false);
  const reviewIntent = useRef("");
  const onReviewIntent = useCallback((text: string) => { reviewIntent.current = text; }, []);
  const getReviewIntent = useCallback(() => reviewIntent.current, []);
  const [reviewAgent, setReviewAgent] = useState<{ id: string; model?: string | null; effort?: string | null }>({ id: "codex" });
  const [boardPicks, setBoardPicks] = useState<Record<string, ReviewPick[]>>({});
  const [pagePicks, setPagePicks] = useState<ReviewPick[]>([]);
  const [activeTab, setActiveTab] = useState<SidebarTab>(() => {
    const t = lsGet("cd-ltab");
    return t === "files" ? "files" : "chat";
  });
  const [openedDirs, setOpenedDirs] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(ssGet("cd-opened") || "[]"));
    } catch {
      return new Set();
    }
  });

  const [mob, setMob] = useState(() => matchMedia("(max-width:700px)").matches);
  const [mobHideLeft, setMobHideLeft] = useState(true);
  const [deskHideLeft, setDeskHideLeft] = useState(() => lsGet("cd-hide-l") === "1");

  const [view, setView] = useState<string>(() => {
    const w = ssGet("cd-width");
    return w && ["100%", "768px", "phone", "resp", "split"].includes(w) ? w : "100%";
  });
  const [dev, setDev] = useState<string>(() => {
    const v = ssGet("cd-dev");
    return v && DEVICES[v] ? v : "iPhone 18";
  });
  const [fit, setFit] = useState(() => Boolean(ssGet("cd-fit")));
  const [rot, setRot] = useState(() => Boolean(ssGet("cd-rot")));
  const rsRef = useRef<{ w: number; h: number; set?: boolean }>(
    (() => {
      const r = (ssGet("cd-resp") || "").split("x").map(Number);
      return r[0] >= 200 && r[1] >= 200 ? { w: r[0], h: r[1], set: true } : { w: 800, h: 600 };
    })()
  );
  const [dimText, setDimText] = useState(() => `${Math.round(rsRef.current.w)} × ${Math.round(rsRef.current.h)}`);

  const [toastText, setToastText] = useState("");
  const [toastAction, setToastAction] = useState<ToastAction | null>(null);
  const [toastOn, setToastOn] = useState(false);
  const [undoState, setUndoState] = useState<UndoState>(EMPTY_UNDO);
  const undoStateRef = useRef(undoState);
  undoStateRef.current = undoState;
  const [tunnel, setTunnel] = useState<TunnelInfo | null>(null);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [tunnelBusyLabel, setTunnelBusyLabel] = useState("");
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const desktopUpdate = useDesktopUpdate(); // the desktop app updates itself; `/__cd/update` is for browser/CLI installs
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateMessage, setUpdateMessage] = useState("");
  const [installVisible, setInstallVisible] = useState(false);
  const [websiteSeq, setWebsiteSeq] = useState(0);
  const [shareSeq, setShareSeq] = useState(0);

  const curRef = useRef(cur);
  curRef.current = cur;
  const curFragmentRef = useRef(curFragment);
  curFragmentRef.current = curFragment;
  const viewRef = useRef(view);
  viewRef.current = view;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const mapRouteRef = useRef(mapRoute);
  mapRouteRef.current = mapRoute;
  const boardPageRef = useRef<string | null>(null);
  const pendingFocusRef = useRef<{ file: string; cdId: string } | null>(null);
  const sheetRef = useRef(sheet);
  sheetRef.current = sheet;
  const isReactRef = useRef(isReact);
  isReactRef.current = isReact;
  const currentProjectRef = useRef(currentProject);
  currentProjectRef.current = currentProject;
  const remoteRef = useRef(remote);
  remoteRef.current = remote;


  const inMap = mapRoute !== null;
  /** Tab order and pins are this browser's preference: never written to design/flows. */
  const tabKey = "cd-tab-order:" + (currentProject ?? "");
  const [tabPrefs, setTabPrefs] = useState<TabPrefs>({ order: [], pinned: [] });
  useEffect(() => {
    try {
      const saved = JSON.parse(lsGet(tabKey) || "null");
      setTabPrefs(Array.isArray(saved?.order) && Array.isArray(saved?.pinned) ? saved : { order: [], pinned: [] });
    } catch { setTabPrefs({ order: [], pinned: [] }); }
  }, [tabKey]);
  const flows = useMemo(() => orderTabs(flowsData.flows, tabPrefs), [flowsData, tabPrefs]);
  const saveTabPrefs = (next: TabPrefs) => { setTabPrefs(next); lsSet(tabKey, JSON.stringify(next)); };
  const togglePin = (id: string) => saveTabPrefs({ order: flows.map((f) => f.id), pinned: tabPrefs.pinned.includes(id) ? tabPrefs.pinned.filter((x) => x !== id) : [...tabPrefs.pinned, id] });
  /** A tab moves among its own group: pinned tabs stay before the others. */
  const moveBlocked = (id: string, by: number) => {
    const other = flows[flows.findIndex((f) => f.id === id) + by];
    return other && tabPrefs.pinned.includes(other.id) === tabPrefs.pinned.includes(id) ? undefined : "Already at the end";
  };
  const moveTab = (id: string, by: number) => {
    if (moveBlocked(id, by)) return;
    const order = flows.map((f) => f.id), i = order.indexOf(id);
    [order[i], order[i + by]] = [order[i + by], order[i]];
    saveTabPrefs({ ...tabPrefs, order });
  };
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const openTabMenu = (id: string, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    setTabMenu({ id, x: Math.min(r.left, innerWidth - 172), y: r.bottom + 2 });
  };
  const closeTabMenu = () => {
    if (!tabMenu) return;
    document.querySelector<HTMLElement>(`[role="tab"][data-tab="${tabMenu.id}"]`)?.focus();
    setTabMenu(null);
  };
  const activeFlow = flows.find((f) => f.id === flowOfHash(mapRoute)) ?? flows[0] ?? null;

  const corner = inMap && !!activeFlow;
  const leftHidden = corner ? !cornerOpen : mob ? mobHideLeft : deskHideLeft;
  /** The file tree is a full-page tool; the canvas always shows the chat. */
  const sideTab: SidebarTab = inMap || mob ? "chat" : activeTab; // phones have no file tree: the menu switches screens
  /** Phones show one page at a time; the menu lists the screens of the flow the page belongs to (the last opened one first). */
  const curRoute = cur ? cur + (curFragment ? "#" + curFragment : "") : null;
  /** The frame last opened or browsed on a phone: frames may share a page, and a variant may also be on the board. */
  const [phoneFrameId, setPhoneFrameId] = useState<string | null>(null);
  const [stackOpen, setStackOpen] = useState(false);
  const [stackPeek, setStackPeek] = useState(false);
  const phoneFlow = useMemo(() => {
    if (!mob || !curRoute) return null;
    const own = (f: FlowsData["flows"][number]) => f.frames.some((fr) => splitState(fr.page)[0] === cur);
    const has = (f: FlowsData["flows"][number]) => !!frameOfRoute(f.frames, curRoute);
    const last = flowOfHash(lastMapRef.current || ssGet("cd-last-map"));
    return flowsData.flows.find((f) => f.id === last && has(f)) ?? flowsData.flows.find(own) ?? flowsData.flows.find(has) ?? null;
  }, [mob, cur, curRoute, flowsData]);
  const phoneFrame = curRoute && phoneFlow ? frameOfRoute(phoneFlow.frames, curRoute, phoneFrameId) : undefined;
  const phoneStack = phoneFrame ? stackPages(phoneFrame) : [];
  const [suggestSlot, setSuggestSlot] = useState<HTMLDivElement | null>(null);
  const [runningScopes, setRunningScopes] = useState<Set<string>>(() => new Set());
  const scopeKey = corner ? "flow:" + activeFlow.id : sheet ? "components" : "page:" + (cur ?? "") + "#" + curFragment;
  const picks = useMemo<ReviewPick[]>(() => {
    if (!corner) return inMap || sheet ? [] : pagePicks;
    let stored = boardPicks[scopeKey];
    if (!stored) {
      try { stored = JSON.parse(ssGet("cd-picks:" + scopeKey) || "[]"); } catch { stored = []; }
    }
    return (stored ?? []).filter((p) => activeFlow.frames.some((f) => f.id === p.frameId));
  }, [corner, inMap, sheet, scopeKey, boardPicks, pagePicks, activeFlow]);
  /** Per-page conversation scope (same across canvas and full-page view); selecting elements inside a page keeps that page's chat. */
  const chatScope = useMemo<ChatScope | null>(() => {
    if (corner && activeFlow) {
      const pickedPages = [...new Set(
        picks
          .map((p) => activeFlow.frames.find((f) => f.id === p.frameId)?.page)
          .filter((p): p is string => Boolean(p))
          .map((p) => splitState(p)[0])
      )];
      if (pickedPages.length === 1) {
        const pageFile = pickedPages[0];
        const frame = activeFlow.frames.find((f) => splitState(f.page)[0] === pageFile);
        const label = frame?.title || pageFile.split("/").pop()?.replace(/\.(tsx|html)$/, "") || pageFile;
        return { key: "page:" + pageFile, label, page: pageFile };
      }
      return { key: "flow:" + activeFlow.id, label: activeFlow.title || "Board" };
    }
    if (sheet) return { key: "components", label: "Components" };
    if (!inMap && cur) {
      const label = cur.split("/").pop()?.replace(/\.(tsx|html)$/, "") || cur;
      return { key: "page:" + cur, label, page: cur };
    }
    return null;
  }, [corner, activeFlow, picks, inMap, cur, sheet]);
  const runningPages = useMemo(() => {
    const pages = new Set<string>();
    for (const s of runningScopes) if (s.startsWith("page:")) pages.add(s.slice(5));
    return pages;
  }, [runningScopes]);
  const setPicks = useCallback((next: ReviewPick[]) => {
    if (!corner) { setPagePicks(next); return; }
    ssSet("cd-picks:" + scopeKey, JSON.stringify(next));
    setBoardPicks((old) => ({ ...old, [scopeKey]: next }));
  }, [corner, scopeKey]);
  const cornerToggle = useCallback(() => {
    setCornerOpen((old) => { ssSet("cd-flow-chat", old ? "" : "1"); return !old; });
  }, []);
  const boardRef = useRef({ corner, toggle: cornerToggle });
  boardRef.current = { corner, toggle: cornerToggle };

  useEffect(() => {
    if (inMap || !reviewFocus) { reviewFlashTurnRef.current = null; return; }
    const iframe = fr1Ref.current;
    if (!iframe) return;
    let cleanup: (() => void) | undefined;
    let attempts = 0;
    let timer = 0;
    const attach = () => {
      cleanup?.();
      cleanup = undefined;
      const doc = iframe.contentDocument;
      const matched = doc ? matchReviewElements(doc, reviewFocus, true) : [];
      if (matched.length) {
        const restore = showProposals(matched, reviewFocus);
        if (!reviewFocus.original && (reviewFocus.changes?.length || reviewFocus.preview)) reviewFocus.onInline?.(!!restore);
        const flash = reviewFlashTurnRef.current !== reviewFocus.turn;
        if (flash) {
          for (const el of matched) {
            el.classList.remove("__cd-review");
            void el.offsetWidth;
            el.classList.add("__cd-review");
          }
          matched[0].scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          reviewFlashTurnRef.current = reviewFocus.turn;
        }
        cleanup = () => {
          for (const el of matched) el.classList.remove("__cd-review");
          restore?.();
        };
        return true;
      }
      return false;
    };
    const retry = () => {
      if (attach()) return;
      if (++attempts < 40) timer = window.setTimeout(retry, 75);
      else if (!reviewFocus.original && (reviewFocus.changes?.length || reviewFocus.preview)) reviewFocus.onInline?.(false);
    };
    retry();
    iframe.addEventListener("load", attach);
    return () => {
      clearTimeout(timer);
      iframe.removeEventListener("load", attach);
      cleanup?.();
    };
  }, [inMap, reviewFocus]);

  const toast = useCallback((t: string, action?: ToastAction) => {
    setToastText(t);
    setToastAction(action ?? null);
    setToastOn(true);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => { setToastOn(false); setToastAction(null); }, action ? 6500 : 4000);
  }, []);

  const allFrames = useCallback((): HTMLIFrameElement[] => {
    const mapFrames = [...document.querySelectorAll<HTMLIFrameElement>("#map iframe[src]:not([data-review-live]), #cmp iframe[src], .sv-overlay iframe[src], .stack-original")];
    return [fr1Ref.current, fr2Ref.current, ...mapFrames].filter(Boolean) as HTMLIFrameElement[];
  }, []);

  const sendToFrames = useCallback(
    (m: unknown) => {
      allFrames().forEach((f) => {
        if (f.dataset.thumb !== "1") f.contentWindow?.postMessage(m, "*");
      });
    },
    [allFrames]
  );

  const setFrameMode = useCallback((frame: HTMLIFrameElement) => {
    frame.contentWindow?.postMessage({
      cd: "mode",
      mode: frame.closest("#map, #cmp") ? null : modeRef.current,
      tab: tabIdRef.current,
    }, "*");
  }, []);

  const applyThemeToFrame = useCallback((f: HTMLIFrameElement, t: string) => {
    try {
      f.contentDocument?.documentElement.setAttribute("data-theme", t);
    } catch {}
  }, []);

  const report = useCallback(() => {
    const file = sheetRef.current ? null : boardPageRef.current ?? curRef.current;
    selectionPage(file);
    return fetch("/__cd/page", {
      method: "POST",
      headers: { "content-type": "application/json" },
      /** The Components space has no open page; reporting one would drop its picks (a selection belongs to one page). */
      body: JSON.stringify({ tabId: tabIdRef.current, file }),
      keepalive: true,
    }).catch(() => {});
  }, []);

  const loadFrame = (f: HTMLIFrameElement | null, url: string) => {
    if (!f) return;
    pendingLoads.set(f, url);
    try {
      f.contentWindow?.location.replace(url);
    } catch {
      f.src = url;
    }
  };

  const loadPreview = useCallback((file: string | null, v = viewRef.current, state = "") => {
    if (!file) return;
    const url = previewPath(state ? file + "#" + state : file);
    loadFrame(fr1Ref.current, url);
    if (v === "split") loadFrame(fr2Ref.current, url);
  }, []);

  /** A flow step may open its page with a URL state (`page.tsx#venda/cliente`): the viewer keeps the plain file as the current page and passes the state to the preview only. */
  const setCur = useCallback(
    (ref: string) => {
      const [p, state] = splitState(ref);
      boardPageRef.current = null;
      curRef.current = p;
      setCurState(p);
      setCurFragment(state);
      setPagePicks([]);
      setMapRoute(null);
      sheetRef.current = false;
      setSheet(false);
      const route = state ? p + "#" + state : p;
      if (pageHash() !== route) location.hash = pagePath(route);
      loadPreview(p, viewRef.current, state);
      report();
    },
    [loadPreview, report]
  );

  /** From a chat reference: show that page and flash the element (now, or when the preview loads). */
  const jumpTo = useCallback(({ file, cdId, flowId }: { file: string; cdId?: string; flowId?: string }) => {
    if (flowId && !file) {
      location.hash = "flow:" + flowId;
      return;
    }
    const open = !mapRouteRef.current && !sheetRef.current && curRef.current === file;
    // a component file is not a page: show it in the Components space, or flash its element in the open page
    if (!open && !filesRef.current.includes(file)) {
      if (cdId && !mapRouteRef.current && !sheetRef.current) fr1Ref.current?.contentWindow?.postMessage({ cd: "focus", file, cdId }, "*");
      else location.hash = "components";
      return;
    }
    if (!open) setCur(file);
    if (!cdId) return;
    if (open) fr1Ref.current?.contentWindow?.postMessage({ cd: "focus", file, cdId }, "*");
    else pendingFocusRef.current = { file, cdId };
  }, [setCur]);

  const setMode = useCallback(
    (m: Exclude<ViewerMode, null>, toggle = true) => {
      const next: ViewerMode = toggle && modeRef.current === m ? null : m;
      modeRef.current = next;
      setModeState(next);
      if (!mapRouteRef.current && next !== "select") sendToFrames({ cd: "clear" });
      allFrames().forEach(setFrameMode);
    },
    [allFrames, sendToFrames, setFrameMode]
  );

  const goMap = useCallback(() => {
    location.hash = lastMapRef.current || ssGet("cd-last-map") || "map:flows";
  }, []);

  const setInteractMode = useCallback((on: boolean) => {
    setInteract(on);
    ssSet("cd-interact", on ? "1" : "");
  }, []);

  const changeBoardTool = useCallback((tool: "select" | "comment") => {
    setMode(tool, false);
  }, [setMode]);

  const selectBoardElement = useCallback((selection: BoardElement | null) => {
    boardPageRef.current = selection?.page ?? null;
    if (reattachingIdRef.current && selection) {
      setReattachCandidate({
        file: selection.file,
        cdId: selection.cdId,
        selector: selection.selector,
        uses: selection.uses,
        tag: selection.tag,
        text: selection.text,
        page: selection.page,
      });
    }
    void postSelection({ tabId: tabIdRef.current, selection });
  }, []);

  const clearPicks = useCallback(() => {
    setPicks([]);
    if (sheetRef.current) return void dispatchEvent(new CustomEvent(SHEET_PICKS_EVENT, { detail: [] }));
    selectBoardElement(null);
    if (!corner) sendToFrames({ cd: "clear" });
  }, [setPicks, selectBoardElement, corner, sendToFrames]);

  const fetchFiles = useCallback(async () => {
    const l: string[] = await (await fetch("/__cd/files")).json();
    setFiles(l);
    const had = curRef.current;
    const [existing] = splitState(had ?? "");
    let next = existing || null;
    if (!next || !l.includes(next)) next = l[0] ?? null;
    if (next !== had) {
      curRef.current = next;
      setCurState(next);
      if (next && !l.includes(existing) && !isMapHash(pageHash()) && !isComponentsHash(pageHash())) history.replaceState(null, "", "#" + pagePath(next));
      report();
    }
    return next;
  }, [report]);

  const fetchComments = useCallback(async () => {
    const l: CommentItem[] = await (await fetch("/__cd/comments")).json();
    commentsRef.current = l;
    commentsLoadedRef.current = true;
    setComments(l);
    return l;
  }, []);

  const fetchAgent = useCallback(async (knownComments?: CommentItem[]) => {
    const on = (await (await fetch("/__cd/agent")).json()).listening;
    if (on) return setAgentState("on");
    const l: CommentItem[] = knownComments ?? (commentsLoadedRef.current ? commentsRef.current : await (await fetch("/__cd/comments")).json());
    setAgentState(l.some((c) => c.status === "sent") ? "working" : "");
  }, []);

  const fetchUndo = useCallback(async () => {
    try {
      const r = await fetch("/__cd/undo", { cache: "no-store" });
      if (!r.ok) return;
      const st = await r.json() as Partial<UndoState>;
      if (typeof st.canUndo === "boolean") setUndoState(st as UndoState);
    } catch {}
  }, []);

  const mapSeqRef = useRef({ sent: 0, applied: 0 });
  const fetchMap = useCallback(async (force = false) => {
    const seq = ++mapSeqRef.current.sent, since = flowSaver.stamp();
    const d: FlowsData | null = await fetch("/__cd/flows").then((r) => r.ok ? r.json() : null).catch(() => null);
    if (!d) return { changed: false, hasFlows: false };
    // Responses can arrive out of order: never apply one older than what is already shown.
    if (seq < mapSeqRef.current.applied) return { changed: false, hasFlows: d.flows.length > 0 };
    mapSeqRef.current.applied = seq;
    const key = JSON.stringify(d);
    const changed = key !== mapKeyRef.current;
    mapKeyRef.current = key;
    flowSaver.receive(d, since);
    if (changed || force) setFlowsData(d);
    return { changed, hasFlows: d.flows.length > 0 };
  }, [flowSaver]);

  /** A source file changed: reload the canvas previews (flow layout changes arrive as "flows" and keep them). */
  const refreshMap = useCallback(async (keep: Keep) => {
    await fetchMap();
    if (!mapRouteRef.current) return;
    reloadStale(document.querySelectorAll<HTMLIFrameElement>("#map iframe[src]:not([data-review-live])"), keep);
  }, [fetchMap]);

  const flowRequest = useCallback(
    async (path: string, body: unknown) => {
      const r = await fetch("/__cd/flows" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        toast(j.error || "Could not update the tab");
        fetchMap(true);
        return null;
      }
      return j as { flow?: { id: string } };
    },
    [toast, fetchMap]
  );

  const saveFrames = useCallback(
    (id: string, frames: FlowFrame[], previous: FlowFrame[]) => flowSaver.save(id, frames, previous),
    [flowSaver]
  );

  const newTab = useCallback(async () => {
    const j = await flowRequest("", { title: "Untitled" });
    if (!j?.flow) return;
    await fetchMap();
    location.hash = "flow:" + j.flow.id;
    setRenamingTab(j.flow.id);
  }, [flowRequest, fetchMap]);

  const renameTab = useCallback(
    async (id: string, title: string) => {
      setRenamingTab(null);
      const t = title.trim();
      if (!t || t === flowsData.flows.find((f) => f.id === id)?.title) return;
      setFlowsData((d) => ({ flows: d.flows.map((f) => (f.id === id ? { ...f, title: t } : f)) }));
      await flowRequest("/" + id, { title: t });
    },
    [flowRequest, flowsData]
  );

  const closeTab = useCallback(
    async (id: string) => {
      const f = flowsData.flows.find((x) => x.id === id);
      if (!f || !confirm(`Delete the tab “${f.title}”? Its pages stay; only design/flows/${id}.json is removed.`)) return;
      if (!(await flowRequest(`/${id}/delete`, {}))) return;
      flowSaver.forget(id);
      const rest = flowsData.flows.filter((x) => x.id !== id);
      await fetchMap();
      if (flowOfHash(mapRouteRef.current) === id || !mapRouteRef.current) location.hash = rest[0] ? "flow:" + rest[0].id : "map:flows";
      toast(`Deleted tab “${f.title}”`, { label: "Undo", onClick: () => void undoRef.current("undo") });
    },
    [flowRequest, fetchMap, flowsData, flowSaver, toast]
  );

  const undoBusyRef = useRef(false);
  const runUndo = useCallback(async (dir: "undo" | "redo") => {
    if (undoBusyRef.current) return;
    undoBusyRef.current = true;
    try {
      await flowSaver.waitIdle();
      const r = await fetch(`/__cd/${dir}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      const j = await r.json().catch(() => ({})) as Partial<UndoState> & { ok?: boolean; label?: string; reason?: string; flowsChanged?: boolean; commentsChanged?: boolean; filesChanged?: boolean };
      if (typeof j.canUndo === "boolean") setUndoState(j as UndoState);
      if (!r.ok || !j.ok) {
        if (j.reason) toast(j.reason);
        return;
      }
      if (j.flowsChanged) await fetchMap(true);
      if (j.commentsChanged) {
        void fetchComments();
        sendToFrames({ cd: "pins" });
      }
      if (j.filesChanged) {
        void fetchFiles();
        setCatalogSeq((n) => n + 1);
      }
      dispatchEvent(new CustomEvent("cd-undo-applied", { detail: { dir, ...j } }));
      const opp = dir === "undo" ? "redo" : "undo";
      const oppLabel = dir === "undo" ? "Redo" : "Undo";
      const past = dir === "undo" ? "Undone" : "Redone";
      toast(`${past}: ${j.label || "change"}`, { label: oppLabel, onClick: () => void undoRef.current(opp) });
    } catch {
      toast(`Could not ${dir}.`);
    } finally {
      undoBusyRef.current = false;
    }
  }, [fetchComments, fetchFiles, fetchMap, flowSaver, sendToFrames, toast]);
  const undoRef = useRef(runUndo);
  undoRef.current = runUndo;

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (flowSaver.pendingCount()) e.preventDefault(); };
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [flowSaver]);

  useEffect(() => {
    if (!palette || !isReact) return setComponents([]);
    fetch("/__cd/components").then((r) => r.ok ? r.json() : null)
      .then((d: { groups?: { components: { file: string; name: string; folder: string }[] }[] } | null) => setComponents(d?.groups?.flatMap((g) => g.components) ?? [])).catch(() => {});
  }, [palette, isReact]);

  // Sync body classes and CSS variables
  useEffect(() => {
    document.body.classList.toggle("hl", leftHidden);
    document.body.classList.toggle("map", inMap);
    document.body.classList.toggle("sheet", sheet);
    document.body.classList.toggle("review-board", corner);
    document.body.classList.toggle("resp", view === "resp");
    document.body.classList.toggle("tablet", view === "768px");
    document.body.classList.toggle("phone", view === "phone");
    document.body.classList.toggle("split", view === "split");
    document.body.classList.toggle("remote", remote);
    document.body.classList.toggle("nop", currentProject === null);
  }, [leftHidden, inMap, view, remote, currentProject, corner, sheet]);

  // Theme application
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#000000" : "#ffffff");
    for (const f of allFrames()) applyThemeToFrame(f, theme);
  }, [theme, allFrames, applyThemeToFrame]);

  // Sidebar width init & keyboard resize helper
  const setSidebarWidth = useCallback((width: number) => {
    const clamped = Math.round(Math.min(Math.max(width, 200), Math.max(260, innerWidth - 500)));
    document.body.style.setProperty("--lw", clamped + "px");
    lsSet("cd-lw", String(clamped));
  }, []);
  useEffect(() => {
    const w = +(lsGet("cd-lw") || 0) || 340;
    document.body.style.setProperty("--lw", Math.round(Math.min(Math.max(w, 200), Math.max(260, innerWidth - 500))) + "px");
  }, []);

  // Track visualViewport height so open mobile sheets and inputs stay clear of virtual keyboards.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => {
      document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
    };
    sync();
    vv.addEventListener("resize", sync);
    return () => vv.removeEventListener("resize", sync);
  }, []);

  // Mobile media query listener
  useEffect(() => {
    const mq = matchMedia("(max-width:700px)");
    const onChange = () => setMob(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Preview sizing
  const applySize = useCallback(() => {
    const d = d1Ref.current, f = fr1Ref.current; // device-size vars live on #d1 so #fr and a review preview overlay share them
    if (!d || !f) return;
    if (innerWidth <= 480) {
      d.style.removeProperty("--dw");
      d.style.removeProperty("--dh");
      d.style.removeProperty("--ds");
      d.style.width = "100%";
      d.style.height = "100%";
      return;
    }
    const availW = Math.max(200, (stageRef.current?.clientWidth ?? mainRef.current?.clientWidth ?? innerWidth) - 16);
    const availH = Math.max(200, (stageRef.current?.clientHeight ?? mainRef.current?.clientHeight ?? innerHeight) - 16);
    if (view === "phone") {
      const [w, h] = rot ? [...DEVICES[dev]].reverse() : DEVICES[dev];
      const sw = Math.min(1, availW / w);
      const sh = fit ? Math.min(1, availH / h) : 1;
      const s = Math.min(sw, sh);
      d.style.setProperty("--dw", w + "px");
      d.style.setProperty("--dh", h + "px");
      d.style.setProperty("--ds", String(s));
      d.style.width = Math.round(w * s) + "px";
      d.style.height = Math.round(h * s) + "px";
      return;
    }
    if (view === "768px") {
      if (availW < 768) {
        const s = availW / 768;
        d.style.setProperty("--dw", "768px");
        d.style.setProperty("--dh", Math.round(availH / s) + "px");
        d.style.setProperty("--ds", String(s));
        d.style.width = Math.round(768 * s) + "px";
        d.style.height = availH + "px";
      } else {
        d.style.removeProperty("--dw");
        d.style.removeProperty("--dh");
        d.style.removeProperty("--ds");
        d.style.width = "768px";
        d.style.height = "";
      }
      return;
    }
    d.style.removeProperty("--dw");
    d.style.removeProperty("--dh");
    d.style.removeProperty("--ds");
    d.style.width = view === "resp" ? rsRef.current.w + "px" : view === "split" ? "" : view;
    d.style.height = view === "resp" ? rsRef.current.h + "px" : "";
    setDimText(`${Math.round(rsRef.current.w)} × ${Math.round(rsRef.current.h)}`);
  }, [view, dev, rot, fit]);

  useEffect(() => {
    applySize();
  }, [applySize]);

  useEffect(() => {
    const onResize = () => {
      setMob(matchMedia("(max-width:700px)").matches);
      applySize();
    };
    addEventListener("resize", onResize);
    let raf = 0;
    const ro = stageRef.current
      ? new ResizeObserver(() => {
          cancelAnimationFrame(raf);
          raf = requestAnimationFrame(applySize);
        })
      : null;
    if (ro && stageRef.current) ro.observe(stageRef.current);
    return () => {
      removeEventListener("resize", onResize);
      cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [applySize]);

  // Project tools popover positioning
  useEffect(() => {
    const pop = toolsPopoverRef.current;
    if (!pop) return;
    const onBeforeToggle = (event: Event) => {
      if ((event as ToggleEvent).newState !== "open") return;
      if (matchMedia("(max-width:700px)").matches) { pop.style.left = pop.style.top = pop.style.bottom = ""; return; } // bottom sheet (CSS)
      const trigger = toolsToggleRef.current?.getBoundingClientRect();
      if (!trigger) return;
      const below = trigger.top < innerHeight / 2;
      pop.style.left = Math.max(8, Math.min(trigger.left, innerWidth - 296)) + "px";
      pop.style.top = below ? trigger.bottom + 6 + "px" : "auto";
      pop.style.bottom = below ? "auto" : innerHeight - trigger.top + 6 + "px";
    };
    const onClick = (event: Event) => {
      if ((event.target as HTMLElement).closest("button")) (pop as HTMLElement & { hidePopover?: () => void }).hidePopover?.();
    };
    pop.addEventListener("beforetoggle", onBeforeToggle);
    pop.addEventListener("click", onClick, { capture: true });
    return () => {
      pop.removeEventListener("beforetoggle", onBeforeToggle);
      pop.removeEventListener("click", onClick, { capture: true });
    };
  }, []);

  // Tunnel & Update status
  const fetchTunnelStatus = useCallback(async () => {
    if (remoteRef.current) return;
    try {
      const r = await fetch("/__cd/tunnel");
      if (!r.ok) return;
      setTunnel(await r.json());
    } catch {}
  }, []);

  const restoreSelection = useCallback(async () => {
    let s: { hash?: string; selection?: BoardElement; selections?: unknown[] } | null = null;
    try { s = JSON.parse(ssGet(SELECTION_KEY) || "null"); } catch {}
    if (!s || s.hash !== location.hash) return;
    if (s.selections) return void dispatchEvent(new CustomEvent("cd-sheet-restore", { detail: s.selections }));
    if (s.selection?.page) boardPageRef.current = s.selection.page;
    await report(); // a page report for another file would clear the pick, so it goes first
    void postSelection({ tabId: tabIdRef.current, selection: s.selection }, true);
  }, [report]);

  /** A new daemon needs a fresh viewer, but not before unsaved layouts are written or resolved. */
  const restart = useCallback(async () => {
    if (restartingRef.current) return void flowSaver.recover();
    restartingRef.current = true;
    setConn("resyncing");
    await fetchMap();
    await flowSaver.recover();
    let done = false;
    const finish = () => {
      if (done) return;
      if (flowSaver.pendingCount()) return setConn("held");
      done = true;
      ssSet("cd-restore", "1");
      dispatchEvent(new Event("cd-save-view"));
      location.reload();
    };
    flowSaver.subscribe(finish);
    finish();
  }, [flowSaver, fetchMap]);

  const fetchUpdateStatus = useCallback(async () => {
    if (remoteRef.current) return;
    try {
      const r = await fetch("/__cd/update", { cache: "no-store" });
      if (!r.ok) return;
      const { available, instance } = await r.json();
      if (viewerInstanceRef.current && instance && viewerInstanceRef.current !== instance) return void restart();
      viewerInstanceRef.current = instance;
      setUpdateAvailable(Boolean(available) && !window.cdesignDesktop);
    } catch {}
  }, []);

  const applyUpdate = async (e: React.MouseEvent) => {
    if (!e.nativeEvent.isTrusted) return;
    setUpdateBusy(true);
    setUpdateMessage("Updating cdesign…");
    openDialog(updateDialogRef.current);
    try {
      const r = await fetch("/__cd/update", { method: "POST" });
      const result = await r.json();
      if (!r.ok) throw new Error(result.error);
      setUpdateMessage("Reconnecting to cdesign…");
      for (let i = 0; i < 60; i++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const st = await fetch("/__cd/update", { cache: "no-store", signal: AbortSignal.timeout(1000) })
          .then((res) => (res.ok ? res.json() : null))
          .catch(() => null);
        if (st?.instance && st.instance !== result.instance) return void restart();
      }
      throw new Error("The update finished, but cdesign did not reconnect. Open cdesign again to restart the viewer.");
    } catch (error: unknown) {
      setUpdateMessage((error as Error).message);
    } finally {
      setUpdateBusy(false);
    }
  };

  // PWA install prompt & SW
  useEffect(() => {
    const syncInstall = () => {
      const standalone =
        matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
      setInstallVisible(Boolean(installPromptRef.current) && !standalone);
    };
    const onBefore = (e: Event) => {
      e.preventDefault();
      installPromptRef.current = e as unknown as { prompt: () => Promise<void>; userChoice: Promise<unknown> };
      syncInstall();
    };
    const onInstalled = () => {
      installPromptRef.current = null;
      syncInstall();
    };
    window.addEventListener("beforeinstallprompt", onBefore);
    window.addEventListener("appinstalled", onInstalled);
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
    syncInstall();
    return () => {
      window.removeEventListener("beforeinstallprompt", onBefore);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const triggerInstall = async () => {
    if (!installPromptRef.current) return;
    await installPromptRef.current.prompt();
    await installPromptRef.current.userChoice.catch(() => null);
    installPromptRef.current = null;
    setInstallVisible(false);
  };

  // Initial boot: projects, SSE, polling
  useEffect(() => {
    let es: EventSource | null = null;
    let updateTimer: ReturnType<typeof setInterval> | null = null;
    let reopenTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false, everConnected = false, dropped = false;
    const tunnelTimer = setInterval(() => { if (!document.hidden) void fetchTunnelStatus(); }, 5000);

    (async () => {
      const { current, projects: l, missing: gone, remote: rem, instance } = await (await fetch("/__cd/projects")).json();
      if (viewerInstanceRef.current && instance && viewerInstanceRef.current !== instance) return location.reload();
      if (instance) viewerInstanceRef.current = instance;
      remoteRef.current = !!rem;
      setRemote(!!rem);
      setProjectList(l);
      setMissing(gone ?? []);
      setCurrentProject(current || null);
      fetchTunnelStatus();
      fetchUpdateStatus();
      updateTimer = setInterval(() => { if (!document.hidden) void fetchUpdateStatus(); }, 5000);

      if (!current) return;

      const reloadSources = (keep: Keep) => {
          forgetChecks();
          reloadStale(document.querySelectorAll<HTMLIFrameElement>(".stack-original"), keep);
          const frames = viewRef.current === "split" ? [fr1Ref.current, fr2Ref.current] : [fr1Ref.current];
          for (const frame of frames) {
            try {
              const preview = frame?.contentWindow?.location;
              const pending = frame && pendingLoads.get(frame);
              // Reloading the old document would cancel a preview navigation still in flight (the page view
              // kept showing the previous file), so a frame on its way to another file is sent there again.
              if (pending && new URL(pending, location.href).pathname !== preview?.pathname) loadFrame(frame, pending);
              else if (preview && preview.href !== "about:blank" && !isCurrent(frame!, keep)) void reloadPreview(frame!);
            } catch {}
          }
          fetchFiles();
          refreshMap(keep);
          setCatalogSeq((n) => n + 1);
          dispatchEvent(new CustomEvent<Keep>(RELOAD_EVENT, { detail: keep }));
      };
      /** Back on the same daemon: fetch once what may have changed while the stream was down. */
      const resync = async (rev: number) => {
        setConn("resyncing");
        await restoreSelection();
        if (rev !== revRef.current) reloadSources(null);
        else { void fetchFiles(); void fetchMap(); }
        revRef.current = rev;
        void fetchComments().then((list) => {
          sendToFrames({ cd: "pins", list });
          void fetchAgent(list);
        });
        void fetchUndo();
        dispatchEvent(new Event("cd-reconnected"));
        await flowSaver.recover();
        if (!dropped && !restartingRef.current) setConn("connected");
      };
      const openEvents = () => {
        clearTimeout(reopenTimer);
        es?.close();
        es = new EventSource("/__cd/events?tab=" + tabIdRef.current);
        es.onopen = () => { if (!dropped) void report(); };
        es.onerror = () => {
          if (everConnected) dropped = true;
          if (!restartingRef.current) setConn("reconnecting");
          // EventSource retries by itself unless the response was refused outright.
          if (es?.readyState === EventSource.CLOSED && !disposed) {
            clearTimeout(reopenTimer);
            reopenTimer = setTimeout(openEvents, 2000);
          }
        };
        es.onmessage = onMessage;
      };
      const onMessage = (e: MessageEvent) => {
        if (e.data.startsWith("instance:")) {
          const next = e.data.slice("instance:".length);
          if (viewerInstanceRef.current && next && viewerInstanceRef.current !== next) return void restart();
          if (next) viewerInstanceRef.current = next;
          return;
        }
        if (e.data.startsWith("rev:")) {
          if (restartingRef.current) return;
          const rev = Number(e.data.slice(4));
          const back = dropped;
          everConnected = true;
          dropped = false;
          if (back) return void resync(rev);
          revRef.current = rev;
          return setConn("connected");
        }
        if (e.data.startsWith("reload:")) {
          const { rev, keep } = JSON.parse(e.data.slice("reload:".length)) as { rev: number; keep: string[] };
          // A skipped revision is a change this tab never heard about, so its list cannot be trusted.
          const next = revRef.current !== undefined && rev === revRef.current + 1;
          revRef.current = rev;
          reloadSources(next ? new Set(keep) : null);
        }
        if (e.data === "flows") fetchMap();
        if (e.data.startsWith("undo:")) {
          try { setUndoState(JSON.parse(e.data.slice("undo:".length)) as UndoState); } catch {}
        }
        if (e.data === "comments") {
          void fetchComments().then((list) => {
            sendToFrames({ cd: "pins", list });
            void fetchAgent(list);
          });
        }
        if (e.data === "agent") fetchAgent();
      };
      openEvents();

      const [react, initialFile, bootComments] = await Promise.all([
        fetch("/__cd/config").then((r) => r.json()).then((c) => c?.mode === "react").catch(() => false),
        fetchFiles(),
        fetchComments(),
        fetchMap(),
      ]);
      isReactRef.current = react;
      setIsReact(react);
      sendToFrames({ cd: "pins", list: bootComments });
      void fetchAgent(bootComments);
      void fetchUndo();
      const h = pageHash();
      if (isComponentsHash(h) && !react) location.replace("#map:flows"); // React projects only
      else if (isComponentsHash(h)) {
        lastMapRef.current = h;
        ssSet("cd-last-map", h);
        report();
      } else if (isMapHash(h)) {
        lastMapRef.current = h;
        ssSet("cd-last-map", h);
        setMapRoute(h);
      } else if (openedWithoutHashRef.current && (!h || h === initialFile)) {
        location.replace("#" + (ssGet("cd-last-map") || "map:flows"));
      } else {
        loadPreview(initialFile, viewRef.current, curFragmentRef.current);
      }
      if (ssGet("cd-restore")) {
        ssSet("cd-restore", "");
        setTimeout(() => void restoreSelection(), 500); // after the restored route has rendered
      }
    })();

    return () => {
      disposed = true;
      clearTimeout(reopenTimer);
      es?.close();
      clearInterval(tunnelTimer);
      if (updateTimer) clearInterval(updateTimer);
    };
  }, []);

  // Global events: hashchange, keydown, focus, visibilitychange, message
  useEffect(() => {
    const onHash = () => {
      ssSet(SELECTION_KEY, ""); // picks belong to the view being left
      const h = pageHash();
      if (isComponentsHash(h) && !isReactRef.current && currentProjectRef.current !== undefined) return location.replace("#map:flows");
      const toSheet = isComponentsHash(h);
      if (toSheet !== sheetRef.current) {
        sheetRef.current = toSheet;
        setSheet(toSheet);
        if (toSheet) report();
      }
      if (toSheet) {
        lastMapRef.current = h;
        ssSet("cd-last-map", h);
        setMapRoute(null);
        return;
      }
      if (isMapHash(h)) {
        lastMapRef.current = h;
        ssSet("cd-last-map", h);
        setMapRoute(h);
        return;
      }
      setMapRoute(null);
      if (h && h !== (curRef.current + (curFragmentRef.current ? "#" + curFragmentRef.current : ""))) setCur(h);
      else if (h) {
        // Back restores the iframe's earlier joint-history entry (or about:blank), so the hidden preview may no longer show `cur`.
        const shown = fr1Ref.current?.contentDocument?.location.pathname;
        if (shown !== new URL(previewPath(splitState(h)[0]), location.href).pathname) setCur(h);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const id = shortcutId(e, "global");
      if (id === "sidebar.toggle") {
        e.preventDefault();
        toggleLeft();
        return;
      }
      // An open dialog or popover is the topmost surface: its keys stay its own.
      if (document.querySelector("dialog[open], [popover]:popover-open, .tab-menu")) return;
      const t = e.target as HTMLElement | null;
      const inInput = !!(t?.isContentEditable || /^(input|textarea|select)$/i.test(t?.tagName || ""));
      // Undo/redo work everywhere outside text fields, including inside the stack viewer.
      if (!inInput && id === "global.undo") {
        e.preventDefault();
        void undoRef.current("undo");
        return;
      }
      if (!inInput && id === "global.redo") {
        e.preventDefault();
        void undoRef.current("redo");
        return;
      }
      if (document.querySelector(".sv-overlay")) return;
      if (e.key === "Escape" && matchMedia("(max-width:700px)").matches && document.querySelector("#lside.mchat:not(.minimized)")) {
        e.preventDefault();
        setMobHideLeft(true);
        document.querySelector<HTMLElement>("#mdock-mode")?.focus();
        return;
      }
      if (id === "palette.open") {
        e.preventDefault();
        setPalette("search");
        return;
      }
      if (inInput) return;
      if (id === "palette.shortcuts") {
        e.preventDefault();
        setPalette("shortcuts");
        return;
      }
      if (id === "map.toggle") {
        if (mapRouteRef.current && curRef.current) setCur(curRef.current);
        else goMap();
        return;
      }
      if (mapRouteRef.current || sheetRef.current) return; // the canvas and the Components space handle their own keys
      const page = shortcutId(e, "page");
      if (page === "page.comment") setMode("comment");
      if (page === "page.select") setMode("select");
      if (page === "page.back") {
        if (document.querySelector(".has-review")) return;
        if (modeRef.current) setMode(modeRef.current);
        else goMap();
      }
    };
    const onVis = () => {
      if (!document.hidden) {
        report();
        void fetchMap();
        void fetchComments();
      }
    };
    const onMsg = (e: MessageEvent) => {
      if (e.data?.cd === "review-pick" && !mapRouteRef.current && e.origin === location.origin) {
        const iframe = [fr1Ref.current, fr2Ref.current].find((f) => f?.contentWindow === e.source);
        const doc = iframe?.contentDocument;
        const target = doc?.querySelector(".__cd-sel");
        const node = doc && target && reviewNodes(doc).find((n) => n.element === target)?.node;
        if (node) setPagePicks([{ frameId: "page", elementId: node.id, label: node.text || node.tag }]);
      }
      if (e.data?.cd === "review-clear" && !mapRouteRef.current && e.origin === location.origin &&
        [fr1Ref.current, fr2Ref.current].some((f) => !!f && f.contentWindow === e.source)) setPagePicks([]);
      if (e.data?.cd === "picked") {
        allFrames().forEach((f) => f.contentWindow !== e.source && f.contentWindow?.postMessage({ cd: "unpick" }, "*"));
        if (reattachingIdRef.current && e.origin === location.origin) {
          const iframe = [fr1Ref.current, fr2Ref.current].find((f) => f?.contentWindow === e.source);
          const selEl = iframe?.contentDocument?.querySelector(".__cd-sel") as HTMLElement | null;
          const cdId = selEl?.getAttribute("data-cd-id");
          const file = selEl?.getAttribute("data-cd-file") || curRef.current;
          if (selEl && cdId && file) {
            const uses: string[] = [];
            for (let p = selEl.parentElement; p; p = p.parentElement) {
              const u = p.getAttribute("data-cd-use");
              if (u) uses.push(u);
            }
            const page = curRef.current ? curRef.current + (curFragmentRef.current ? "#" + curFragmentRef.current : "") : undefined;
            setReattachCandidate({
              file,
              cdId,
              selector: selEl.tagName.toLowerCase() + (selEl.id ? "#" + selEl.id : ""),
              uses,
              tag: selEl.tagName.toLowerCase(),
              text: (selEl.innerText || selEl.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120),
              page,
            });
          }
        }
      }
      // Apply in a preview's comment box: the comment is saved; the chat sends it as its own turn.
      if (e.data?.cd === "apply-comment" && typeof e.data.id === "string" && e.origin === location.origin && allFrames().some((f) => f.contentWindow === e.source)) {
        dispatchEvent(new CustomEvent("cd-apply-comment", { detail: { id: e.data.id, text: typeof e.data.text === "string" ? e.data.text : undefined } }));
      }
      if (e.data?.cd === "palette" && e.source && allFrames().some((f) => f.contentWindow === e.source)) setPalette("search");
      if (e.data?.cd === "tokens" && e.source && allFrames().some((f) => f.contentWindow === e.source)) {
        setTokensReq((prev) => ({
          seq: prev.seq + 1,
          section: typeof e.data.section === "string" ? e.data.section : "",
          query: typeof e.data.query === "string" ? e.data.query : "",
        }));
      }
      if (e.data?.cd === "sidebar" && e.source && allFrames().some((f) => f.contentWindow === e.source)) toggleLeft();
      if (e.data?.cd === "hash" && e.source === fr1Ref.current?.contentWindow && !mapRouteRef.current) {
        const value = typeof e.data.hash === "string" ? e.data.hash.slice(1) : "";
        setCurFragment(value);
        setPagePicks([]);
      }
      if (e.data?.cd === "hash" && viewRef.current === "split") {
        const other = e.source === fr1Ref.current?.contentWindow ? fr2Ref.current : e.source === fr2Ref.current?.contentWindow ? fr1Ref.current : null;
        try {
          if (other?.contentWindow && other.contentWindow.location.hash !== e.data.hash) {
            other.contentWindow.location.hash = e.data.hash;
          }
        } catch {}
      }
    };
    addEventListener("hashchange", onHash);
    addEventListener("keydown", onKey);
    addEventListener("focus", report);
    document.addEventListener("visibilitychange", onVis);
    addEventListener("message", onMsg);
    return () => {
      removeEventListener("hashchange", onHash);
      removeEventListener("keydown", onKey);
      removeEventListener("focus", report);
      document.removeEventListener("visibilitychange", onVis);
      removeEventListener("message", onMsg);
    };
  }, [allFrames, goMap, report, setCur, setMode]);

  /** Phones never show the canvas: a flow route opens its first screen full-screen instead. */
  useEffect(() => {
    if (!mob || !matchMedia("(max-width:700px)").matches || !inMap || !flowsData.flows.length) return;
    const first = activeFlow?.frames[0]?.page;
    if (!first) return;
    lastMapRef.current = "flow:" + activeFlow.id;
    ssSet("cd-last-map", lastMapRef.current);
    location.replace("#" + pagePath(first));
  }, [mob, inMap, activeFlow, flowsData]);

  const openFlowPage = (flowId: string, { id, page }: FlowFrame) => {
    setPhoneFrameId(id);
    lastMapRef.current = "flow:" + flowId;
    ssSet("cd-last-map", lastMapRef.current);
    setCur(page);
  };

  /** Shows another page of the open stack (or the page left after the stack is gone). */
  const showStackPage = (page: string) => {
    const reload = splitState(page)[0] === cur;
    setCur(page);
    // A hash-only navigation skips initialization in load-only prototypes.
    if (reload) fr1Ref.current?.contentWindow?.location.reload();
  };
  /** Replace and discard change files as well as the flow, so the server does both; a queued layout save must land first. */
  const stackAction = async (action: "replace" | "discard", flowId: string, frame: FlowFrame, page?: string) => {
    await flowSaver.waitIdle();
    const { frames } = await reviewAPI(`/${flowId}/${action}`, { frameId: frame.id, page }) as { frames: FlowFrame[] };
    // Leave the variant first: its files are gone.
    const next = frame.originalPage ?? frames.find((f) => f.id === frame.id)?.page ?? frames[0]?.page;
    if (next) showStackPage(next);
    await fetchMap(true);
  };
  const undoToast: ToastAction = { label: "Undo", onClick: () => void undoRef.current("undo") };

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    lsSet("cd-theme", next);
    setTheme(next);
  };

  const toggleLeft = () => {
    if (boardRef.current.corner) return boardRef.current.toggle();
    if (mob) setMobHideLeft((h) => !h);
    else {
      setDeskHideLeft((h) => {
        lsSet("cd-hide-l", h ? "0" : "1");
        return !h;
      });
    }
  };

  const selectTab = (t: SidebarTab) => {
    setActiveTab(t);
    lsSet("cd-ltab", t);
  };

  /** Apply (from either comment box) shows the chat so the new turn is visible. */
  const showChatRef = useRef(() => {});
  showChatRef.current = () => {
    selectTab("chat");
    if (corner ? !cornerOpen : leftHidden) toggleLeft();
  };
  useEffect(() => {
    const on = () => showChatRef.current();
    addEventListener("cd-apply-comment", on);
    addEventListener(CHAT_PREFILL_EVENT, on);
    addEventListener("cd-open-chat", on);
    return () => { removeEventListener("cd-apply-comment", on); removeEventListener(CHAT_PREFILL_EVENT, on); removeEventListener("cd-open-chat", on); };
  }, []);

  const setWidth = (w: string) => {
    if (w === "resp" && view !== "resp" && d1Ref.current) {
      const r = d1Ref.current.getBoundingClientRect();
      if (!rsRef.current.set) rsRef.current = { w: Math.round(r.width) || rsRef.current.w, h: Math.round(r.height) || rsRef.current.h };
    }
    if (w === "split" && !mob && !deskHideLeft && innerWidth < 1280) {
      setDeskHideLeft(true);
    }
    setView(w);
    ssSet("cd-width", w);
    if (w === "split") {
      if (curRef.current) {
        let liveHash = "";
        try { liveHash = fr1Ref.current?.contentWindow?.location.hash || ""; } catch {}
        if (!liveHash && curFragmentRef.current) liveHash = "#" + curFragmentRef.current;
        loadFrame(fr2Ref.current, previewPath(curRef.current + liveHash));
      }
    } else {
      loadFrame(fr2Ref.current, "about:blank");
    }
  };

  const startResize = (dx: number, dy: number) => (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault();
    const h = e.currentTarget;
    h.setPointerCapture(e.pointerId);
    document.body.classList.add("drag");
    const x0 = e.clientX, y0 = e.clientY, w0 = rsRef.current.w, h0 = rsRef.current.h;
    const onMove = (m: PointerEvent) => {
      if (dx) rsRef.current.w = Math.max(200, Math.min(4000, w0 + m.clientX - x0));
      if (dy) rsRef.current.h = Math.max(200, Math.min(4000, h0 + m.clientY - y0));
      rsRef.current.set = true;
      applySize();
    };
    const onUp = () => {
      h.removeEventListener("pointermove", onMove);
      h.removeEventListener("pointerup", onUp);
      h.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("drag");
      ssSet("cd-resp", `${Math.round(rsRef.current.w)}x${Math.round(rsRef.current.h)}`);
    };
    h.addEventListener("pointermove", onMove);
    h.addEventListener("pointerup", onUp);
    h.addEventListener("pointercancel", onUp);
  };

  const startSidebarResize = (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault();
    const left = lsideRef.current?.getBoundingClientRect().left ?? 0;
    document.body.classList.add("drag");
    const move = (m: PointerEvent) => {
      const w = Math.round(Math.min(Math.max(m.clientX - left, 200), Math.max(260, innerWidth - 500)));
      document.body.style.setProperty("--lw", w + "px");
    };
    const up = () => {
      document.body.classList.remove("drag");
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      lsSet("cd-lw", String(parseInt(document.body.style.getPropertyValue("--lw"))));
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  };

  const addFolder = (replace?: SetupRequest["replace"]) => setSetup((s) => ({ seq: s.seq + 1, replace }));
  const forgetProject = async (id: string) => {
    const r = await fetch(`/__cd/projects/${id}/remove`, { method: "POST" }).catch(() => null);
    if (r?.ok) setMissing((list) => list.filter((p) => p.id !== id));
    else toast("Could not forget that project");
  };
  /** Folders sharing a name need their path to be told apart. */
  const sharedName = (name: string) => projectList.filter((p) => p.name === name).length > 1;

  const tunnelAction = async (path: string, label: string) => {
    if (tunnelBusy) return;
    setTunnelBusy(true);
    setTunnelBusyLabel(label);
    try {
      const r = await fetch(path, { method: "POST" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Tunnel request failed");
    } catch (e: unknown) {
      toast((e as Error).message || String(e));
    } finally {
      setTunnelBusy(false);
      await fetchTunnelStatus();
    }
  };

  const filteredFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    return q ? files.filter((f) => f.toLowerCase().includes(q)) : files;
  }, [files, fileFilter]);
  const fileTree = useMemo(() => buildTree(filteredFiles), [filteredFiles]);

  /** Built when the palette opens, from the same state the menus read. */
  const paletteItems = (): PaletteItem[] => {
    const tabs = flows.flatMap((f): PaletteItem[] => [{
      id: "flow:" + f.id, group: "Flow", label: f.title, detail: `${f.frames.length} frames`,
      run: () => { location.hash = "flow:" + f.id; },
    }, ...f.frames.map((fr): PaletteItem => {
      const [path, state] = splitState(fr.page);
      return {
        id: `frame:${f.id}:${fr.id}`, group: "Frame", label: frameTitle(fr),
        detail: `${f.title} · ${path}${state ? " #" + state : ""}`,
        // Phones have no canvas: a frame is its page.
        run: () => {
          if (mob) return openFlowPage(f.id, fr);
          setFrameRequest({ flow: f.id, frame: fr.id });
          location.hash = "flow:" + f.id;
        },
      };
    })]);
    const current = activeFlow;
    const noTab = current ? undefined : "There is no tab yet";
    const commands: PaletteItem[] = [
      { id: "global.undo", label: undoState.undoLabel ? `Undo: ${undoState.undoLabel}` : "Undo last change", keys: ["mod+z"], disabled: undoState.canUndo ? undefined : "Nothing to undo", run: () => void runUndo("undo") },
      { id: "global.redo", label: undoState.redoLabel ? `Redo: ${undoState.redoLabel}` : "Redo last change", keys: ["mod+shift+z", "mod+y"], disabled: undoState.canRedo ? undefined : "Nothing to redo", run: () => void runUndo("redo") },
      { id: "tab.new", label: "New tab", run: newTab },
      { id: "tab.rename", label: "Rename tab", disabled: noTab, run: () => { location.hash = "flow:" + current!.id; setRenamingTab(current!.id); } },
      { id: "tab.pin", label: current && tabPrefs.pinned.includes(current.id) ? "Unpin tab" : "Pin tab", disabled: noTab, run: () => togglePin(current!.id) },
      { id: "tab.left", label: "Move tab left", disabled: noTab ?? moveBlocked(current!.id, -1), run: () => moveTab(current!.id, -1) },
      { id: "tab.right", label: "Move tab right", disabled: noTab ?? moveBlocked(current!.id, 1), run: () => moveTab(current!.id, 1) },
      { id: "map.toggle", label: "Switch between canvas and page", keys: ["m"], disabled: inMap && !cur ? "No page is open" : undefined, run: () => { if (inMap && cur) setCur(cur); else goMap(); } },
      { id: "sidebar.toggle", label: "Hide or show the sidebar", keys: ["mod+b"], run: toggleLeft },
      ...(isReact ? [{ id: "components.open", label: "Open Components", run: () => { location.hash = "components"; } }] : []),
      { id: "tokens.open", label: "Design tokens", run: () => setTokensReq((prev) => ({ seq: prev.seq + 1 })) },
      { id: "theme.toggle", label: "Toggle light/dark preview", run: toggleTheme },
      { id: "share.open", label: "Share flow", disabled: corner ? undefined : "No flow is open", run: () => setShareSeq((s) => s + 1) },
      { id: "website.open", label: "Export website", run: () => setWebsiteSeq((s) => s + 1) },
      ...(!remote ? [{ id: "project.add", label: "Add project folder", run: addFolder }] : []),
      { id: "palette.shortcuts", label: "Keyboard shortcuts", keys: ["?"], run: () => setPalette("shortcuts") },
    ].map((c) => ({ group: "Command", ...c }));
    const surface = registeredActions().map((a): PaletteItem => ({
      id: a.id, group: a.group ?? "Command", label: a.label, disabled: a.disabled, run: a.run,
      keys: SHORTCUTS.find((s) => s.id === a.id)?.keys,
    }));
    return [
      ...tabs,
      ...files.map((file): PaletteItem => ({ id: "page:" + file, group: "Page", label: file.split("/").pop()!.replace(/\.(tsx|html)$/, ""), detail: file, run: () => setCur(file) })),
      ...(isReact ? components.map((c): PaletteItem => ({ id: "cmp:" + c.file, group: "Component", label: c.name, detail: c.file, run: () => { setComponentRequest(c.file); location.hash = "components"; } })) : []),
      ...projectList.map((p): PaletteItem => ({ id: "project:" + p.id, group: "Project", label: p.name, detail: p.root, disabled: p.id === currentProject ? "Already open" : undefined, run: () => { location.href = p.url; } })),
      ...commands,
      ...surface,
    ];
  };

  const agentLabel = agentState === "on" ? "Agent listening" : agentState === "working" ? "Agent working" : "No agent listening";
  const curProjName = projectList.find((p) => p.id === currentProject)?.name ?? "";
  const closeProject = async () => {
    if (!currentProject) return;
    await fetch(`/__cd/projects/${currentProject}/remove`, { method: "POST" });
    location.href = location.origin.replace(/^(https?:\/\/)[^.]+\.localhost/, "$1localhost");
  };
  const tunnelMsg = tunnel?.starting
    ? "Starting tunnel…"
    : tunnel?.error
      ? "Tunnel unavailable: " + tunnel.error
      : tunnel?.url
        ? "Tunnel: "
        : "Tunnel offline";

  const onFrameLoad = useCallback(
    (f: HTMLIFrameElement) => {
      applyThemeToFrame(f, document.documentElement.dataset.theme || theme);
      if (f.dataset.thumb === "1") return;
      setFrameMode(f);
      if (commentsLoadedRef.current) f.contentWindow?.postMessage({ cd: "pins", list: commentsRef.current }, "*");
      if (f === fr1Ref.current && pendingFocusRef.current) {
        f.contentWindow?.postMessage({ cd: "focus", ...pendingFocusRef.current }, "*");
        pendingFocusRef.current = null;
      }
    },
    [applyThemeToFrame, setFrameMode, theme]
  );

  return (
    <>
      <UpdateDialog dialogRef={updateDialogRef} message={updateMessage} />
      <ProjectSetup request={setup} />
      <Diagnostics openSeq={checkSeq} />

      {conn !== "connected" && conn !== "connecting" && (
        <div className={`conn-status ${conn}`} role="status" aria-live="polite">
          {conn === "reconnecting" ? "Reconnecting to cdesign…" : conn === "resyncing" ? "Restoring your workspace…" : "cdesign restarted. Save or resolve the layout changes to reload."}
        </div>
      )}
      <header className="viewer-bar">
        <button
          id="project-tools-toggle"
          ref={toolsToggleRef}
          type="button"
          className="proj-menu"
          popoverTarget="project-tools"
          aria-haspopup="menu"
          title="Components, projects and tools"
        >
          <span className="proj-av" aria-hidden="true">{(curProjName || "c").slice(0, 1).toUpperCase()}</span>
          <span className="proj-name">{curProjName || "cdesign"}</span>
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m4 6 4 4 4-4" /></svg>
        </button>
        {!inMap && <button
          id="tl"
          className={`ic${!leftHidden ? " on" : ""}`}
          title="Hide/show sidebar (Ctrl+B)"
          aria-keyshortcuts="Control+B"
          onClick={toggleLeft}
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
            <path d="M6 3v10" />
          </svg>
        </button>}
        {!inMap && (
          <button
            type="button"
            id="files-toggle"
            className={`ic${sideTab === "files" && !leftHidden ? " on" : ""}`}
            aria-pressed={sideTab === "files" && !leftHidden}
            aria-controls="lside"
            title="Show project files"
            aria-label="Project files"
            onClick={() => {
              const open = sideTab === "files" && !leftHidden;
              selectTab(open ? "chat" : "files");
              if (leftHidden) toggleLeft();
            }}
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" />
            </svg>
          </button>
        )}
        <button
          type="button"
          id="feedback-toggle"
          className={`ic${sideTab === "feedback" && (!leftHidden || (corner && cornerOpen)) ? " on" : ""}`}
          aria-pressed={sideTab === "feedback" && (!leftHidden || (corner && cornerOpen))}
          aria-controls="lside"
          title="Show feedback"
          aria-label="Feedback"
          onClick={() => {
            const open = sideTab === "feedback" && (!leftHidden || (corner && cornerOpen));
            selectTab(open ? "chat" : "feedback");
            if (corner) { setCornerOpen(true); ssSet("cd-flow-chat", "1"); }
            else if (leftHidden) toggleLeft();
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
            <path d="M2.5 3.5h11v7.5h-6l-3 2.5V11h-2z" />
          </svg>
        </button>
        <div className="tabs-wrap">
        <ScrollTabs active={inMap ? activeFlow?.id : undefined}>
          {flows.map((f) => {
            const on = inMap && f.id === activeFlow?.id;
            return (
              <div
                key={f.id}
                role="tab"
                tabIndex={0}
                aria-selected={on}
                className={`tab${on ? " on" : ""}${!inMap && f.id === activeFlow?.id ? " last" : ""}${f.errors.length ? " bad" : ""}`}
                title={f.errors.length ? f.errors.join("\n") : f.description || f.title}
                onClick={() => { if (renamingTab !== f.id) location.hash = "flow:" + f.id; }}
                onDoubleClick={() => setRenamingTab(f.id)}
                data-tab={f.id}
                aria-haspopup="menu"
                onContextMenu={(e) => { e.preventDefault(); openTabMenu(f.id, e.currentTarget); }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); location.hash = "flow:" + f.id; }
                  if (e.key === "F2") setRenamingTab(f.id);
                  if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) { e.preventDefault(); openTabMenu(f.id, e.currentTarget); }
                  focusTab(e);
                }}
              >
                {renamingTab === f.id ? (
                  <input
                    autoFocus
                    aria-label="Tab name"
                    defaultValue={f.title}
                    onFocus={(e) => e.currentTarget.select()}
                    onBlur={(e) => renameTab(f.id, e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                      if (e.key === "Escape") setRenamingTab(null);
                    }}
                  />
                ) : (
                  <span>{f.title}</span>
                )}
                {tabPrefs.pinned.includes(f.id) && <i className="pin" role="img" aria-label="Pinned" />}
                <FlowSaveMark state={flowSaver.state(f.id)} />
                <button
                  type="button"
                  className="x"
                  aria-label={`Delete tab ${f.title}`}
                  title="Delete tab"
                  onClick={(e) => { e.stopPropagation(); closeTab(f.id); }}
                >
                  <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M4.5 4.5l7 7m0-7-7 7" /></svg>
                </button>
              </div>
            );
          })}
        </ScrollTabs>
        </div>
        {inMap && activeFlow && <FlowSaveStatus saver={flowSaver} id={activeFlow.id} tick={saveTick} />}
        <div className="bar-right">
          <button type="button" className="install-app" hidden={!installVisible} onClick={triggerInstall}>
            Install app
          </button>
          <button type="button" className="update-app" hidden={!updateAvailable} disabled={updateBusy} onClick={applyUpdate}>
            Update cdesign
          </button>
          <DesktopUpdate state={desktopUpdate} compact />
          {sheet && (
            <button
              type="button"
              id="insp-toggle"
              className={`ic${inspectorOpen ? " on" : ""}`}
              aria-pressed={inspectorOpen}
              aria-controls="cmp"
              title="Hide/show the Inspector"
              aria-label="Inspector"
              onClick={() => setInspectorOpen((o) => { lsSet("cd-cmp-insp", o ? "0" : "1"); return !o; })}
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
                <path d="M10 3v10" />
              </svg>
            </button>
          )}
          <span id="agent" className={agentState} role="img" aria-label={agentLabel} title={agentLabel}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2.5" y="5" width="11" height="8.5" rx="2" />
              <path d="M8 5V2m-2.5 7h.01m5 0h.01" />
            </svg>
          </span>
          <button
            id="theme"
            className={`ic${theme === "dark" ? " on" : ""}`}
            aria-label="Dark preview"
            aria-pressed={theme === "dark"}
            title="Toggle light/dark preview"
            onClick={toggleTheme}
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="8" cy="8" r="2.75" />
              <path d="M8 1v2m0 10v2M1 8h2m10 0h2M3 3l1.5 1.5m7 7L13 13m0-10-1.5 1.5m-7 7L3 13" />
            </svg>
          </button>
        </div>
      </header>

      {mob && (
        <nav id="mdock" aria-label="Viewer controls">
          <button id="mdock-menu" type="button" className="md-b" popoverTarget="project-tools" aria-haspopup="menu" aria-label="Menu" title="Screens, flows, projects and tools">
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" /></svg>
          </button>
          <button
            id="mdock-mode"
            type="button"
            className={`md-b${mode ? "" : " play"}`}
            aria-pressed={!mode}
            aria-label={mode ? "Select mode: tap to use the page" : "Play mode: tap to select elements"}
            title={mode ? "Select" : "Play"}
            onClick={() => setMode(mode ?? "select")}
          >
            {mode ? (
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"><path d="M3.5 2.5l9 4.2-3.9 1.3-1.3 3.9z" /></svg>
            ) : (
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor"><path d="M5 3.2v9.6L12.6 8z" /></svg>
            )}
          </button>
          {phoneFrame?.states && cur && (
            <label className="md-b md-state">
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
                <path d="M2 4h3m3 0h6M2 8h7m3 0h2M2 12h2m3 0h7" />
                <circle cx="6.5" cy="4" r="1.5" /><circle cx="10.5" cy="8" r="1.5" /><circle cx="5.5" cy="12" r="1.5" />
              </svg>
              <select aria-label="Page state" value={curFragment} onChange={(e) => {
                const hash = e.currentTarget.value;
                setCur(cur + (hash ? "#" + hash : ""));
                // A hash-only navigation skips initialization in load-only prototypes.
                fr1Ref.current?.contentWindow?.location.reload();
              }}>
                {!Object.hasOwn(phoneFrame.states, curFragment) && <option hidden value={curFragment}>Current state</option>}
                {Object.entries(phoneFrame.states).map(([hash, label]) => <option key={hash} value={hash}>{label}</option>)}
              </select>
            </label>
          )}
          {phoneFrame && phoneStack.length > 1 && (
            <StackButton
              key={phoneFrame.id}
              frame={phoneFrame}
              route={curRoute!}
              peeking={stackPeek}
              onPeek={setStackPeek}
              onPick={(page) => { setPhoneFrameId(phoneFrame.id); showStackPage(page); }}
              onTap={() => setPhoneFrameId(phoneFrame.id)}
            />
          )}
        </nav>
      )}

      <aside className={`l${corner ? ` review-corner${cornerOpen ? "" : " minimized"}` : mob ? ` mchat${mobHideLeft ? " minimized" : ""}` : ""}`} id="lside" ref={lsideRef} data-tab={sideTab}>
        <div id="files" role="region" aria-label="Project files">
          {!files.length ? (
            "No preview entries. Add a page or component preview."
          ) : (
            <>
              <input
                type="search"
                className="file-filter"
                placeholder="Filter files…"
                aria-label="Filter files"
                value={fileFilter}
                onChange={(e) => setFileFilter(e.target.value)}
              />
              {!filteredFiles.length ? (
                <small style={{ color: "var(--mut)" }}>No files match “{fileFilter.trim()}”.</small>
              ) : (
                <FileTree
                  node={fileTree}
                  prefix="design/"
                  cur={cur}
                  opened={openedDirs}
                  forceOpen={Boolean(fileFilter.trim())}
                  onToggle={(key, open) => {
                    setOpenedDirs((prev) => {
                      const next = new Set(prev);
                      if (open) next.add(key);
                      else next.delete(key);
                      ssSet("cd-opened", JSON.stringify([...next]));
                      return next;
                    });
                  }}
                  onSelect={(path) => {
                    setCur(path);
                    if (mob) setMobHideLeft(true);
                  }}
                />
              )}
            </>
          )}
        </div>

        <FeedbackPane
          comments={comments}
          flows={flowsData.flows}
          reattachingId={reattachingId}
          reattachCandidate={reattachCandidate}
          onStartReattach={(id) => {
            setReattachingId(id);
            setReattachCandidate(null);
            setMode("select", false);
            if (inMap) setInteractMode(false);
          }}
          onCancelReattach={() => {
            setReattachingId(null);
            setReattachCandidate(null);
          }}
          onJump={({ file, cdId, page }) => {
            const target = page ? splitState(page)[0] : file;
            jumpTo({ file: target, cdId });
          }}
          onOpenTurn={(conversationId) => {
            selectTab("chat");
            if (corner) { setCornerOpen(true); ssSet("cd-flow-chat", "1"); }
            else if (leftHidden) toggleLeft();
            dispatchEvent(new CustomEvent("cd-open-conversation", { detail: { conversationId } }));
          }}
          onRefresh={fetchComments}
          onToast={(msg) => toast(msg, { label: "Undo", onClick: () => void runUndo("undo") })}
        />

        <Review key={scopeKey} visible={!leftHidden && sideTab === "chat"} scopeKey={scopeKey}
          scopeTitle={corner ? activeFlow.title : sheet ? "Components" : cur && !inMap ? cur.split("/").pop()! : "Canvas"}
          flowId={corner ? activeFlow.id : undefined} page={!inMap && !sheet && cur ? cur + (curFragment ? "#" + curFragment : "") : undefined}
          frameCount={corner ? activeFlow.frames.length : 0}
          flowFrames={corner ? activeFlow.frames : undefined}
          getFrameStates={corner ? liveReviewFrameStates : undefined}
          getViewport={!inMap && !sheet ? () => ({ w: fr1Ref.current?.clientWidth || 1280, h: fr1Ref.current?.clientHeight || 900 }) : undefined}
          comments={comments}
          getNoteFrames={corner ? flowNoteFrames : !inMap && !sheet && cur
            ? () => [{ id: "screen-1", page: cur + (curFragment ? "#" + curFragment : ""), doc: fr1Ref.current?.contentDocument ?? null }] : undefined}
          theme={theme} agent={reviewAgent} picks={picks} getIntent={getReviewIntent} clearPicks={clearPicks}
          onFocus={setReviewFocus} onActive={setReviewActive} onNewFrames={(p) => { void fetchMap(); void fetchFiles(); setPicks(p); }} suggestSlot={suggestSlot}
          onMinimize={corner ? () => { setCornerOpen(false); ssSet("cd-flow-chat", ""); } : undefined} />
        <ChatPane tabId={tabIdRef.current} activeTab={sideTab} comments={comments} onAgent={setReviewAgent} onIntent={onReviewIntent}
          onSuggestSlot={setSuggestSlot} onClearSelection={clearPicks} onJump={jumpTo}
          corner={corner} minimized={corner ? !cornerOpen : mob && mobHideLeft}
          chatScope={chatScope} onRunningScopes={setRunningScopes} closeBeside={mob && !corner} offline={conn !== "connected"}
          onExpand={corner ? () => { selectTab("chat"); setCornerOpen(true); ssSet("cd-flow-chat", "1"); } : mob ? () => setMobHideLeft(false) : undefined}
          onMinimize={corner ? () => { setCornerOpen(false); ssSet("cd-flow-chat", ""); } : mob ? () => setMobHideLeft(true) : undefined} />

        <i
          id="lrs"
          title="Drag or use Left/Right arrows to resize sidebar"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          tabIndex={0}
          onPointerDown={startSidebarResize}
          onKeyDown={(e) => {
            const curW = parseInt(getComputedStyle(document.body).getPropertyValue("--lw"), 10) || 340;
            const step = e.shiftKey ? 64 : 24;
            if (e.key === "ArrowLeft") { e.preventDefault(); setSidebarWidth(curW - step); }
            else if (e.key === "ArrowRight") { e.preventDefault(); setSidebarWidth(curW + step); }
            else if (e.key === "Home") { e.preventDefault(); setSidebarWidth(200); }
            else if (e.key === "End") { e.preventDefault(); setSidebarWidth(Math.max(260, innerWidth - 500)); }
            else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSidebarWidth(340); }
          }}
        />
      </aside>

      <Canvas
        generationSettings={{ agent: reviewAgent, theme }}
        visible={inMap}
        flow={activeFlow}
        files={files}
        mode={mode}
        interact={interact}
        onInteract={setInteractMode}
        onToolChange={changeBoardTool}
        onElementSelect={selectBoardElement}
        onOpen={(file) => {
          lastMapRef.current = activeFlow ? "flow:" + activeFlow.id : pageHash();
          ssSet("cd-last-map", lastMapRef.current);
          setCur(file);
        }}
        onSave={saveFrames}
        undoState={undoState}
        onUndo={() => void runUndo("undo")}
        onRedo={() => void runUndo("redo")}
        onToast={toast}
        onFrameLoad={onFrameLoad}
        onNewTab={newTab}
        picks={picks}
        onPicks={setPicks}
        reviewFocus={reviewFocus}
        reviewActive={reviewActive}
        runningPages={runningPages}
        focusRequest={frameRequest}
        onFocused={() => setFrameRequest(null)}
        onEmptyClick={() => {
          if (corner && cornerOpen && !reviewActive && !document.querySelector(".has-review")) {
            setCornerOpen(false);
            ssSet("cd-flow-chat", "");
          }
        }}
      />

      <Components
        visible={sheet && isReact}
        tabId={tabIdRef.current}
        inspectorOpen={inspectorOpen}
        reloadSeq={catalogSeq}
        onFrameLoad={onFrameLoad}
        onOpen={(file) => setCur(file)}
        onToast={toast}
        focusRequest={componentRequest}
        onFocused={() => setComponentRequest(null)}
      />

      <main ref={mainRef}>
        <div id="bar" className="page-bar">
          <button id="back" type="button" title="Back to the canvas (Esc)" aria-label="Back to the canvas" onClick={() => goMap()}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 3 5 8l5 5" />
            </svg>
            <span>{lastMapRef.current === "components" ? "Components" : activeFlow?.title ?? "Canvas"}</span>
          </button>
          <span className="page-name" title={cur ?? undefined}>
            {cur?.replace(/^design\//, "")}
            {curFragment && <small>#{curFragment}</small>}
          </span>
          <span id="w" className="grp">
            <button className={`ic${view === "100%" ? " on" : ""}`} data-w="100%" title="Full width" onClick={() => setWidth("100%")}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="1.75" y="3" width="12.5" height="8" rx="1.5" />
                <path d="M5.5 13.5h5" />
              </svg>
            </button>
            <button className={`ic${view === "768px" ? " on" : ""}`} data-w="768px" title="Tablet (768px)" onClick={() => setWidth("768px")}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="1.75" width="10" height="12.5" rx="1.5" />
                <path d="M7 12.25h2" />
              </svg>
            </button>
            <button className={`ic${view === "phone" ? " on" : ""}`} data-w="phone" title="Phone: pick a device, exact screen size" onClick={() => setWidth("phone")}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="4.5" y="1.75" width="7" height="12.5" rx="1.5" />
                <path d="M7 12.25h2" />
              </svg>
            </button>
            <button className={`ic${view === "resp" ? " on" : ""}`} data-w="resp" title="Responsive: drag the edges to resize width and height" onClick={() => setWidth("resp")}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="1.75" y="2.75" width="9.5" height="9.5" rx="1.5" />
                <path d="M14.25 7.5v6.75H7.5M10.5 14.25l3.75-3.75" />
              </svg>
            </button>
            <button className={`ic${view === "split" ? " on" : ""}`} data-w="split" title="Split: mobile on the left, full width on the right" onClick={() => setWidth("split")}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="1.75" y="3.25" width="4" height="9.5" rx="1" />
                <rect x="7.75" y="3.25" width="6.5" height="9.5" rx="1" />
              </svg>
            </button>
          </span>

          <span id="devs" className="grp">
            <select
              id="dev"
              title="Phone screen size (CSS px)"
              value={dev}
              onChange={(e) => {
                setDev(e.target.value);
                ssSet("cd-dev", e.target.value);
              }}
            >
              {Object.entries(DEVICES).map(([k, [w, h]]) => (
                <option key={k} value={k}>
                  {k} · {w}×{h}
                </option>
              ))}
            </select>
            <button
              id="rot"
              className="ic"
              title="Rotate screen"
              onClick={() => {
                setRot((r) => {
                  ssSet("cd-rot", !r ? "1" : "");
                  return !r;
                });
              }}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="4.5" y="1.75" width="7" height="12.5" rx="1.5" transform="rotate(45 8 8)" />
              </svg>
            </button>
            <button
              id="fit"
              className={`ic${fit ? " on" : ""}`}
              aria-label="Fit preview height"
              aria-pressed={fit}
              title="Fit preview height"
              onClick={() => {
                setFit((f) => {
                  ssSet("cd-fit", !f ? "1" : "");
                  return !f;
                });
              }}
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2 2h12M2 14h12M8 4v8M6 6l2-2 2 2m-4 4 2 2 2-2" />
              </svg>
            </button>
          </span>

          <div className="bar-actions">
            <button
              id="full-page"
              className="ic"
              aria-label="Full page"
              title="Open full-page preview"
              disabled={!cur}
              onClick={() => cur && (location.href = previewPath(cur) + "?full=1")}
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6 2H2v4m8-4h4v4M2 10v4h4m8-4v4h-4" />
              </svg>
            </button>
            <button
              id="sel"
              className={`ic${mode === "select" ? " on" : ""}`}
              title="Select element for the agent (S)"
              aria-label="Select element for the agent (S)"
              aria-pressed={mode === "select"}
              onClick={() => setMode("select")}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                <path d="M3.5 2.5l9 4.2-3.9 1.3-1.3 3.9z" />
                <path d="M8.6 8l3 3.2" />
              </svg>
            </button>
            <button
              id="mode"
              aria-label="Comment (C)"
              aria-pressed={mode === "comment"}
              className={`ic${mode === "comment" ? " on" : ""}`}
              title="Comment (C)"
              onClick={() => setMode("comment")}
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M14 3H2v8h3v3l4-3h5z" />
              </svg>
            </button>
          </div>
        </div>
        <div id="stage" ref={stageRef}>
          <div className="dev" id="d1" ref={d1Ref}>
            <iframe id="fr" ref={fr1Ref} onLoad={(e) => { pendingLoads.delete(e.currentTarget); onFrameLoad(e.currentTarget); }} />
            {/* Loaded as soon as an alternative is open, so holding the stack button shows it at once. */}
            {phoneFrame?.originalPage && phoneFrame.originalPage !== curRoute && phoneStack.length > 1 && (
              <iframe className={`stack-original${stackPeek ? " on" : ""}`} src={previewPath(phoneFrame.originalPage)} title="Original" tabIndex={-1} aria-hidden={!stackPeek} onLoad={(e) => onFrameLoad(e.currentTarget)} />
            )}
            {reviewFocus?.variantImage && !inMap && (
              <ReviewVariant focus={reviewFocus} className="review-variant" title="Page with the suggested change" />
            )}
            <i className="rh" id="rx" onPointerDown={startResize(1, 0)} />
            <i className="rh" id="ry" onPointerDown={startResize(0, 1)} />
            <i className="rh" id="rxy" onPointerDown={startResize(1, 1)} />
            <span id="dim">{dimText}</span>
          </div>
          <div className="dev" id="d2">
            <iframe id="fr2" ref={fr2Ref} onLoad={(e) => { pendingLoads.delete(e.currentTarget); onFrameLoad(e.currentTarget); }} />
          </div>
        </div>
      </main>

      {mob && !leftHidden && !corner && !reviewActive && <div id="mob-backdrop" onClick={() => setMobHideLeft(true)} />}

      <div id="pick">
        {currentProject === null && (
          <>
            <h2>cdesign</h2>
            <button type="button" className="install-app" hidden={!installVisible} onClick={triggerInstall}>
              Install app
            </button>
            <button type="button" className="update-app" hidden={!updateAvailable} disabled={updateBusy} onClick={applyUpdate}>
              Update cdesign
            </button>
            <DesktopUpdate state={desktopUpdate} />
            <p id="pick-tunnel" className="tunnel-status" role="status" aria-live="polite" title={tunnel?.url || tunnelMsg}>
              {tunnelMsg}
              {tunnel?.url && (
                <a href={tunnel.url} target="_blank" rel="noopener">
                  {tunnel.url}
                </a>
              )}
            </p>
            {projectList.map((p) => (
              <button key={p.id} className="f" onClick={() => (location.href = p.url)}>
                {p.name}
                <br />
                <small>{p.root}</small>
              </button>
            ))}
            {missing.map((p) => (
              <div key={p.id} className="pt-moved">
                {p.name} was moved or deleted
                <small>{p.root}</small>
                <button type="button" onClick={() => addFolder(p)}>Locate…</button> <button type="button" onClick={() => void forgetProject(p.id)}>Forget</button>
              </div>
            ))}
            <button onClick={() => addFolder()}>Add folder…</button>
            <InstallCliButton />
            <DesktopAbout />
          </>
        )}
      </div>

      <div id="toast" className={`${toastOn ? "on" : ""}${toastAction ? " has-action" : ""}`} role="status" aria-live="polite" aria-atomic="true">
        <span>{toastText}</span>
        {toastAction && (
          <button
            type="button"
            className="toast-btn"
            onClick={() => {
              const fn = toastAction.onClick;
              setToastOn(false);
              setToastAction(null);
              if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
              fn();
            }}
          >
            {toastAction.label}
          </button>
        )}
      </div>

      {phoneFlow && phoneFrame && phoneStack.length > 1 && (
        <StackSheet
          key={phoneFlow.id + "/" + phoneFrame.id}
          frame={phoneFrame}
          route={curRoute!}
          open={stackOpen}
          onOpenChange={setStackOpen}
          onPick={showStackPage}
          onPeek={setStackPeek}
          onThumbLoad={onFrameLoad}
          onAdd={(item) => {
            const f = newFrame(phoneFlow.frames, item.page, item.title, { w: phoneFrame.w, h: phoneFrame.h });
            saveFrames(phoneFlow.id, [...phoneFlow.frames, f], phoneFlow.frames);
            toast(`Added "${frameTitle(f)}" to the board.`);
          }}
          onUnstack={() => {
            const split = unstack(phoneFlow.frames, phoneFrame.id);
            if (!split) return;
            saveFrames(phoneFlow.id, split.frames, phoneFlow.frames);
            toast(`Unstacked ${split.expanded.length} pages.`, undoToast);
          }}
          onIterate={async (page, reference, intent) => {
            await flowSaver.waitIdle();
            const result = await reviewAPI(`/${phoneFlow.id}/action`, {
              agent: reviewAgent, theme, actionId: "duplicate", generate: true, targetId: phoneFrame.id, intent,
              picks: [{ frameId: phoneFrame.id, label: frameTitle(phoneFrame) }], iterate: { page, reference },
            });
            dispatchEvent(new CustomEvent("cd-open-chat", { detail: result.conversationId }));
          }}
          onReplace={async (item) => {
            await stackAction("replace", phoneFlow.id, phoneFrame, item.page);
            toast(`Replaced original with "${item.title || frameTitle(phoneFrame)}".`, undoToast);
          }}
          onDiscard={async () => {
            await stackAction("discard", phoneFlow.id, phoneFrame);
            toast(`Discarded alternatives for ${frameTitle(phoneFrame)}.`, undoToast);
          }}
        />
      )}

      <div id="project-tools" ref={toolsPopoverRef} popover="auto" role="menu" aria-label="Components, projects and tools">
        {mob && phoneFlow && (
          <div className="pt-sec" role="group" aria-labelledby="pt-screens">
            <div className="pt-lbl" id="pt-screens">{phoneFlow.title}</div>
            {phoneFlow.frames.map((fr, i) => (
              <button key={fr.id} type="button" role="menuitem" className="pt-screen" aria-current={fr === phoneFrame ? "page" : undefined} onClick={() => openFlowPage(phoneFlow.id, fr)}>
                <span className="pt-num" aria-hidden="true">{i + 1}</span>
                <span>{fr.title || splitState(fr.page)[0].split("/").pop()!.replace(/\.(tsx|html)$/, "")}</span>
              </button>
            ))}
          </div>
        )}
        {mob && flowsData.flows.some((f) => f !== phoneFlow) && (
          <div className="pt-sec" role="group" aria-labelledby="pt-flows">
            <div className="pt-lbl" id="pt-flows">Flows</div>
            {flowsData.flows.filter((f) => f !== phoneFlow).map((f) => (
              <button key={f.id} type="button" role="menuitem" disabled={!f.frames.length} onClick={() => openFlowPage(f.id, f.frames[0])}>
                <span>{f.title}</span>
                <small className="pt-count">{f.frames.length}</small>
              </button>
            ))}
          </div>
        )}
        {isReact && (
          <div className="pt-sec">
            <button type="button" role="menuitem" id="components-open" aria-current={sheet ? "page" : undefined} onClick={() => { location.hash = "components"; }}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9" y="2" width="5" height="5" rx="1" /><rect x="2" y="9" width="5" height="5" rx="1" /><rect x="9" y="9" width="5" height="5" rx="1" /></svg>
              <span>Components</span>
            </button>
          </div>
        )}
        <div className="pt-sec" role="group" aria-labelledby="pt-projects">
          <div className="pt-lbl" id="pt-projects">Projects</div>
          {projectList.map((p) => (
            <button key={p.id} type="button" role="menuitem" className="pt-proj" aria-current={p.id === currentProject ? "true" : undefined} title={p.root} onClick={() => { if (p.id !== currentProject) location.href = p.url; }}>
              <span className="proj-av" aria-hidden="true">{p.name.slice(0, 1).toUpperCase()}</span>
              <span>{p.name}{sharedName(p.name) && <small>{p.root}</small>}</span>
              {p.id === currentProject && <svg className="pt-chk" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m3.5 8.5 3 3 6-7" /></svg>}
            </button>
          ))}
          {missing.map((p) => (
            <div key={p.id} className="pt-moved">
              <button type="button" role="menuitem" onClick={() => addFolder(p)}>Locate moved project {p.name}…</button>
              <small>{p.root}</small>
              <button type="button" role="menuitem" onClick={() => void forgetProject(p.id)}>Forget {p.name}</button>
            </div>
          ))}
          {!remote && (
            <button type="button" role="menuitem" onClick={() => addFolder()}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M8 3v10M3 8h10" /></svg>
              <span>Add folder…</span>
            </button>
          )}
          {currentProject && (
            <button type="button" role="menuitem" onClick={() => setCheckSeq((n) => n + 1)}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="m3.5 8.5 3 3 6-7" /></svg>
              <span>Check project</span>
            </button>
          )}
          {currentProject && !remote && (
            <button type="button" role="menuitem" onClick={closeProject}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M4.5 4.5l7 7m0-7-7 7" /></svg>
              <span>Close this project</span>
            </button>
          )}
        </div>
        <div className="pt-sec">
          <button id="share" type="button" role="menuitem" title="Create an unlisted link to this flow" onClick={() => setShareSeq((s) => s + 1)}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8 10V2m-3 3 3-3 3 3M4 8H2.5v6h11V8H12" />
            </svg>
            <span>Share flow</span>
          </button>
          <button id="search-open" type="button" role="menuitem" onClick={() => { toolsPopoverRef.current?.hidePopover(); setPalette("search"); }}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><circle cx="7" cy="7" r="4.25" /><path d="m10.5 10.5 3 3" /></svg>
            <span>Search and commands</span>
          </button>
          <button id="tokens-open" type="button" role="menuitem" onClick={() => { toolsPopoverRef.current?.hidePopover(); setTokensReq((prev) => ({ seq: prev.seq + 1 })); }}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="5.5" cy="5.5" r="2.5" />
              <circle cx="10.5" cy="10.5" r="2.5" />
              <path d="M9.5 4.5h4M2.5 11.5h4" />
            </svg>
            <span>Design tokens</span>
          </button>
          <button id="website" type="button" role="menuitem" onClick={() => setWebsiteSeq((s) => s + 1)}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="2.5" width="12" height="11" rx="2" />
              <path d="M2 6h12m-8 4h4" />
            </svg>
            <span>Export website</span>
          </button>
          {mob && (
            <button id="theme-menu" type="button" role="menuitemcheckbox" aria-checked={theme === "dark"} onClick={toggleTheme}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="8" cy="8" r="2.75" />
                <path d="M8 1v2m0 10v2M1 8h2m10 0h2M3 3l1.5 1.5m7 7L13 13m0-10-1.5 1.5m-7 7L3 13" />
              </svg>
              <span>Dark preview</span>
              {theme === "dark" && <svg className="pt-chk" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m3.5 8.5 3 3 6-7" /></svg>}
            </button>
          )}
          <div className={`pt-tun${tunnel?.url ? " on" : tunnel?.error ? " bad" : ""}`} role="status" aria-live="polite">
            <span className="pt-dot" aria-hidden="true" />
            <span className="pt-tun-text">
              <b>{tunnel?.starting ? "Starting tunnel…" : tunnel?.url ? "Tunnel online" : tunnel?.error ? "Tunnel unavailable" : "Tunnel offline"}</b>
              {(tunnel?.url || tunnel?.error) && <small title={tunnel.url || tunnel.error || ""}>{tunnel.url || tunnel.error}</small>}
            </span>
            {tunnel?.url && (
              <button type="button" className="pt-mini" onClick={() => { navigator.clipboard?.writeText(tunnel.url!).then(() => toast("Tunnel link copied"), () => {}); }}>
                Copy
              </button>
            )}
            <button
              id="tunnel"
              type="button"
              className={`pt-mini${tunnel?.url ? " on" : ""}`}
              aria-label="Tunnel details"
              title="Tunnel details"
              onClick={() => {
                fetchTunnelStatus();
                openDialog(tunnelDialogRef.current);
              }}
            >
              Details
            </button>
          </div>
        </div>
      </div>

      <Palette view={palette} seq={paletteSeq} items={palette === "search" ? paletteItems() : []} onClose={() => setPalette(null)} />
      {tabMenu && (
        <div className="cv-menu tab-menu" role="menu" aria-label="Tab actions" style={{ left: tabMenu.x, top: tabMenu.y }}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setTabMenu(null); }}
          onKeyDown={(e) => {
            const items = [...e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled)")];
            const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeTabMenu(); }
            else if (step) { e.preventDefault(); items[(items.indexOf(document.activeElement as HTMLElement) + step + items.length) % items.length].focus(); }
          }}>
          <button type="button" role="menuitem" autoFocus onClick={() => { setTabMenu(null); setRenamingTab(tabMenu.id); }}>Rename</button>
          <button type="button" role="menuitem" onClick={() => { togglePin(tabMenu.id); closeTabMenu(); }}>{tabPrefs.pinned.includes(tabMenu.id) ? "Unpin" : "Pin"}</button>
          <button type="button" role="menuitem" disabled={!!moveBlocked(tabMenu.id, -1)} onClick={() => { moveTab(tabMenu.id, -1); closeTabMenu(); }}>Move left</button>
          <button type="button" role="menuitem" disabled={!!moveBlocked(tabMenu.id, 1)} onClick={() => { moveTab(tabMenu.id, 1); closeTabMenu(); }}>Move right</button>
          <button type="button" role="menuitem" onClick={() => { setTabMenu(null); closeTab(tabMenu.id); }}>Delete…</button>
        </div>
      )}

      <TunnelDialog
        dialogRef={tunnelDialogRef}
        remote={remote}
        tunnel={tunnel}
        busy={tunnelBusy}
        busyLabel={tunnelBusyLabel}
        onAction={tunnelAction}
        onCopy={() =>
          tunnel?.url &&
          navigator.clipboard.writeText(tunnel.url).then(() => toast("Tunnel link copied"), () => toast(tunnel.url!))
        }
      />
      <WebsiteDialog openSeq={websiteSeq} onToast={toast} />
      <ShareDialog openSeq={shareSeq} flow={corner ? activeFlow : null} onToast={toast} />
      <TokensDialog request={tokensReq} onToast={(t, undoable) => toast(t, undoable ? { label: "Undo", onClick: () => void runUndo("undo") } : undefined)} />
    </>
  );
}

/** Marks a tab whose layout did not save, so a failure on an inactive tab is not missed. */
function FlowSaveMark({ state }: { state: ReturnType<FlowSaver["state"]> }) {
  if (!state || state.status === "saving") return null;
  const label = state.status === "conflict" ? "Layout conflict" : state.status === "unsaved" ? "Unsaved layout" : "Layout not saved";
  return <span className="flow-mark" role="img" aria-label={label} title={label}>!</span>;
}

/** Save state of the active flow's layout: saving, unsaved (retry) or conflict/invalid (reload or reapply). */
function FlowSaveStatus({ saver, id }: { saver: FlowSaver; id: string; tick: number }) {
  const st = saver.state(id);
  if (!st) return null;
  const label = st.status === "saving" ? "Saving…" : st.status === "unsaved" ? "Unsaved" : st.status === "conflict" ? "Layout conflict" : "Not saved";
  return (
    <div className={`flow-save ${st.status}`} role="status" aria-live="polite" title={st.error}>
      <span>{label}</span>
      {st.status === "unsaved" && <button type="button" onClick={() => void saver.retry(id)}>Retry</button>}
      {(st.status === "conflict" || st.status === "invalid") && (
        <>
          <button type="button" title="Discard your layout and show the saved one" onClick={() => void saver.reload(id)}>Reload</button>
          {st.status === "conflict" && <button type="button" title="Write your layout over the newer saved one" onClick={() => void saver.reapply(id)}>Keep mine</button>}
        </>
      )}
    </div>
  );
}
