import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AssistantRuntimeProvider, ComposerPrimitive, MessageNotSentError, type AppendMessage } from "@assistant-ui/react";
import { ChatThread, ComposerImages, createImageAdapter, imageIdOf, useChatRuntime, JumpProvider, type ChatItem, type Target } from "./ChatThread";
import { lsGet, lsSet, retrySelection, selectionSettled, SELECTION_WRITE_EVENT, ssGet, ssSet, type CommentItem, type SidebarTab } from "./lib";

type CapabilityModel = { id: string; label: string; efforts?: string[] };
type Capabilities = { source: string; note: string; models: CapabilityModel[]; efforts: string[]; defaultLabel: string };
type Provider = { id: string; label: string; state: string; message?: string; canLogin?: boolean; capabilities?: Capabilities; defaults?: Settings };
type Settings = { model: string | null; effort: string | null };
type Conv = {
  id: string;
  title: string;
  scope?: string | null;
  provider: string;
  sessionId?: string;
  model: string | null;
  effort: string | null;
  turnId?: string | null;
  turnStartedAt?: number;
  approvals?: unknown[];
  stopping?: boolean;
  stopUnconfirmed?: boolean;
  items: ChatItem[];
  error?: string | null;
  last?: string | null;
};
type ConvSummary = { id: string; title: string; scope?: string | null; status?: string };
const scopeLabel = (scope?: string | null) =>
  !scope ? "" : scope.startsWith("page:") ? scope.slice(5).split("/").pop()! : scope.startsWith("flow:") ? "Board " + scope.slice(5) : scope === "components" ? "Components" : scope;
export type ChatScope = { key: string; label: string; page?: string };
type ContextItem = { file: string; state: string; cdId?: string; selector?: string; tag?: string; text?: string };
/** A Components-space pick as the server reports it; `kind` tells components from elements. */
type PickItem = ContextItem & ({ kind: "component"; name: string } | { kind: "element"; cdId: string });
type SlashCmd = { name: string; hint?: string; local?: boolean; description?: string };

const RESUME: Record<string, string> = { claude: "claude --resume", codex: "codex resume", antigravity: "agy --resume" };
const ICONS: Record<string, string> = {
  plus: "M12 5v14M5 12h14",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  up: "M12 19V5M5 12l7-7 7 7",
  stop: "M7 7h10v10H7z",
  chevron: "M6 9l6 6 6-6",
  terminal: "M4 17l6-6-6-6M12 19h8",
  target: "M12 3v3M12 18v3M3 12h3M18 12h3M12 8.25a3.75 3.75 0 1 0 0 7.5 3.75 3.75 0 0 0 0-7.5z",
  comment: "M21 4.5H3v12h4.5V21l6-4.5H21z",
  x: "M6.75 6.75l10.5 10.5m0-10.5-10.5 10.5",
  attach: "M21 11.5l-8.6 8.6a5.5 5.5 0 01-7.8-7.8l8.6-8.6a3.7 3.7 0 015.2 5.2l-8.6 8.6a1.8 1.8 0 01-2.6-2.6l7.9-7.9",
  minus: "M5 12h14",
  box: "M4 4h16v16H4zM4 9h16",
};
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_IMAGES = 8;
const MAX_IMAGE = 5 * 1024 * 1024;
const PROV_STATE: Record<string, string> = {
  missing: "not installed",
  login: "not logged in",
  unsupported: "update needed",
  error: "error",
};
const WHY: Record<string, string> = { missing: "file no longer exists", stale: "element no longer exists" };
type AutoCtx = { page: ContextItem | null; selection: ContextItem | null; selections?: PickItem[] };
/** What the composer shows and Send delivers, from one context snapshot: the open page, and either the sheet picks or the single selection unless its chip was dismissed. */
const deriveCtx = (c: AutoCtx, dismissed: Set<string>) => {
  const pageCtx = c.page?.state === "ok" ? c.page : null;
  const selKey = c.selection ? "el:" + c.selection.file + ":" + c.selection.cdId : "";
  /** Several picks, or any component, come from the Components space: one chip each, removable one by one. */
  const sheetPicks = (c.selections ?? []).length > 1 || c.selections?.some((p) => p.kind === "component") ? c.selections! : [];
  const selection = !sheetPicks.length && c.selection && !dismissed.has(selKey) ? c.selection : null;
  return { pageCtx, selKey, sheetPicks, selection };
};
/** The agent a new chat starts with: a ready one with its own new-chat settings, else the first ready one. */
const newChatProvider = (list: Provider[]) => {
  const ready = list.filter((p) => p.state === "ready");
  return (ready.find((p) => p.defaults) ?? ready[0] ?? list[0])?.id ?? "";
};
const NONE_CAPS: Capabilities = { source: "fallback", note: "", models: [], efforts: [], defaultLabel: "Default" };

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
function Icon({ name, size = 16 }: { name: keyof typeof ICONS; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

const api = (p: string, o?: RequestInit) => fetch("/__cd/chat" + p, o);
const post = (p: string, body: unknown) =>
  api(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export function ChatPane({
  tabId,
  activeTab,
  comments,
  onAgent,
  onIntent,
  onSuggestSlot,
  onClearSelection,
  onJump,
  corner = false,
  minimized = false,
  chatScope = null,
  onRunningScopes,
  onExpand,
  onMinimize,
  closeBeside = false,
  offline = false,
}: {
  tabId: string;
  activeTab: SidebarTab;
  comments: CommentItem[];
  onAgent?: (agent: { id: string; model?: string | null; effort?: string | null }) => void;
  onIntent?: (intent: string) => void;
  /** Where Review puts its suggestions: after the last message, inside the scrolling list. */
  onSuggestSlot?: (el: HTMLDivElement | null) => void;
  /** Clears the viewer's element selection (picks, frames and the server's tab selection). */
  onClearSelection?: () => void;
  /** Opens a referenced page and highlights the element, if one is named. */
  onJump?: (target: Target) => void;
  corner?: boolean;
  minimized?: boolean;
  chatScope?: ChatScope | null;
  onRunningScopes?: (scopes: Set<string>) => void;
  onExpand?: () => void;
  onMinimize?: () => void;
  /** Phones: the close button sits beside the composer instead of a minimize button in the header. */
  closeBeside?: boolean;
  /** The viewer already shows that the daemon is unreachable. */
  offline?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const titleBtnRef = useRef<HTMLButtonElement>(null);
  const pickBtnRef = useRef<HTMLButtonElement>(null);
  const smenuRef = useRef<HTMLDivElement>(null);

  const [providers, setProviders] = useState<Provider[]>([]);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const [refreshingProviders, setRefreshingProviders] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState("");
  const [projectRoot, setProjectRoot] = useState("");
  const [conv, setConv] = useState<Conv | null>(null);
  const [convs, setConvs] = useState<ConvSummary[]>([]);
  const [activeIds, setActiveIds] = useState<string[]>([]);
  const [posting, setPosting] = useState(false);
  /** Session-storage key of the draft now in the composer: project plus conversation, or plus scope before one exists. */
  const draftKeyRef = useRef<string | null>(null);
  const [projectKey] = useState(() => new URLSearchParams(location.search).get("project") ?? location.hostname);
  const [reattach, setReattach] = useState<Record<string, string>>({});
  const scopeConvRef = useRef<Map<string, string>>(new Map());
  const prevScopeRef = useRef<string | null>(null);
  /** What the user picked for the unsent chat; null means untouched, so the agent's new-chat settings apply. */
  const [choice, setChoice] = useState<Settings | null>(null);
  const fresh: Settings = choice ?? providers.find((p) => p.id === selectedProvider)?.defaults ?? { model: null, effort: null };
  useEffect(() => {
    onAgent?.(conv?.id ? { id: conv.id } : { id: selectedProvider || "codex", model: fresh.model, effort: fresh.effort });
  }, [conv?.id, selectedProvider, fresh.model, fresh.effort, onAgent]);
  const [note, setNote] = useState<{ text: string; err: boolean; go?: string }>({ text: "", err: false });
  const [openFailure, setOpenFailure] = useState<string | null>(null);
  const [disconnected, setDisconnected] = useState(false);
  const [quietRun, setQuietRun] = useState(false);
  const [providerTab, setProviderTab] = useState<string>();
  const [menu, setMenu] = useState<null | "convs" | "picker">(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  useEffect(() => { onIntent?.(draftText); }, [draftText, onIntent]);
  /** Mirrors of the assistant-ui composer, for what the pane renders and decides around it. */
  const [imageCount, setImageCount] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [failedImages, setFailedImages] = useState(false);
  const [images] = useState(createImageAdapter);
  const [dropping, setDropping] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const [autoCtx, setAutoCtx] = useState<AutoCtx>({ page: null, selection: null });
  /** Kept across the reload after a daemon restart, so a removed chip does not come back with the restored pick. */
  const [dismissed, setDismissed] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(ssGet("cd-dismissed") || "[]")); } catch { return new Set(); }
  });
  useEffect(() => { ssSet("cd-dismissed", JSON.stringify([...dismissed])); }, [dismissed]);
  const dismissedRef = useRef(dismissed);
  dismissedRef.current = dismissed;
  useEffect(() => {
    /** Picking a dismissed element again brings back that one; a clear (null, or nothing in the list) restores none. */
    const onWrite = (e: Event) => {
      const { selection, selections } = (e as CustomEvent<{ selection?: { file: string; cdId: string } | null; selections?: { file: string; cdId?: string }[] }>).detail;
      const keys = [selection, ...(selections ?? [])].flatMap((p) => (p?.cdId ? ["el:" + p.file + ":" + p.cdId] : []));
      setDismissed((prev) => (keys.some((k) => prev.has(k)) ? new Set([...prev].filter((k) => !keys.includes(k))) : prev));
    };
    addEventListener(SELECTION_WRITE_EVENT, onWrite);
    return () => removeEventListener(SELECTION_WRITE_EVENT, onWrite);
  }, []);
  /** Set when Send could not confirm the selection: the draft stays and the note offers Retry or Send without it. */
  const [ctxFailed, setCtxFailed] = useState(false);
  const skipCtxRef = useRef(false);

  const [slashAt, setSlashAt] = useState(0);
  const [slashOpen, setSlashOpen] = useState(false);
  const [commandsTick, setCommandsTick] = useState(0);
  const cmdCacheRef = useRef<Map<string, { at: number; list: SlashCmd[] }>>(new Map());

  const stateRef = useRef({
    conv: null as Conv | null,
    convs: [] as ConvSummary[],
    activeIds: [] as string[],
    posting: false,
    draft: false,
    loaded: false,
    scopeKey: null as string | null,
    seq: 0,
    epoch: "",
    selectedProvider: "",
    providers: [] as Provider[],
    fresh: { model: null as string | null, effort: null as string | null },
    es: null as EventSource | null,
    /** Reopens the event stream from `seq`; set by the stream effect. */
    connect: null as (() => void) | null,
    armedTimer: 0 as unknown as ReturnType<typeof setTimeout>,
  });
  stateRef.current.conv = conv;
  stateRef.current.convs = convs;
  stateRef.current.activeIds = activeIds;
  stateRef.current.posting = posting;
  stateRef.current.scopeKey = chatScope?.key ?? null;
  stateRef.current.selectedProvider = selectedProvider;
  stateRef.current.providers = providers;
  stateRef.current.fresh = fresh;

  /** References left out of the next send only, per draft: `page`, `cm:<id>`. */
  const [excluded, setExcluded] = useState<Record<string, string[]>>({});
  const excludedHere = () => excluded[draftKeyRef.current ?? ""] ?? [];
  const exclude = (ref: string) => setExcluded((p) => ({ ...p, [draftKeyRef.current ?? ""]: [...(p[draftKeyRef.current ?? ""] ?? []), ref] }));
  const openComments = comments.filter((c) => (c.status === "draft" || c.status === "queued") && !c.claim);
  const addedComments = openComments.filter((c) => !excludedHere().includes("cm:" + c.id));
  const [listComments, setListComments] = useState(false);
  const [chatQuery, setChatQuery] = useState("");
  const jump = (t: Target) => onJump?.(t);

  const activeProvider = conv?.provider ?? selectedProvider;
  const providerObj = providers.find((p) => p.id === activeProvider);
  const tab = providers.find((p) => p.id === providerTab) ?? providerObj ?? providers[0];
  const pickerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (menu !== "picker") return;
    const picker = pickerRef.current;
    picker?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
    picker?.querySelector(".cc-opt.on")?.scrollIntoView({ block: "nearest" });
  }, [menu, tab?.id]);
  const caps = providerObj?.capabilities ?? NONE_CAPS;
  const isReady = providerObj?.state === "ready";
  const curSettings = conv ?? fresh;
  const mine = !!conv && activeIds.includes(conv.id);
  const scopeBusy = mine || (!!chatScope && convs.some((c) => c.scope === chatScope.key && activeIds.includes(c.id)));

  useEffect(() => {
    setQuietRun(false);
    if (!mine) return;
    const timer = setTimeout(() => setQuietRun(true), 60000);
    return () => clearTimeout(timer);
  }, [mine, conv?.id, conv?.turnId, conv?.items]);

  useEffect(() => {
    if (!onRunningScopes) return;
    const running = new Set<string>();
    for (const c of convs) if (activeIds.includes(c.id) && c.scope) running.add(c.scope);
    if (conv?.scope && activeIds.includes(conv.id)) running.add(conv.scope);
    onRunningScopes(running);
  }, [activeIds, convs, conv, onRunningScopes]);

  const effortsFor = (c: Capabilities, model: string | null) =>
    model ? c.models.find((m) => m.id === model)?.efforts ?? c.efforts : c.efforts;

  /** The open page still travels with each message, without a chip; the composer shows only the selection and the draft comments. */
  const { pageCtx, selKey, sheetPicks, selection } = deriveCtx(autoCtx, dismissed);
  const pickLabel = (p: PickItem) => p.kind === "component" ? p.name : `${p.tag || "element"}${p.text ? " · " + p.text : ""}`;
  const setSheetPicks = (next: PickItem[]) => dispatchEvent(new CustomEvent("cd-sheet-picks", {
    detail: next.map(({ state: _, ...p }) => p),
  }));
  const pageFile = chatScope?.page ?? pageCtx?.file;
  const sentPage = pageFile && !excludedHere().includes("page") ? pageFile : undefined;
  const selectionLabel = selection
    ? `${selection.tag || "element"}${selection.text ? " · " + selection.text : selection.selector ? " · " + selection.selector : ""}`
    : "";
  const commentIds = () => addedComments.map((c) => c.id);

  const showNote = (text: string, err = false, go?: string) => setNote({ text, err, go });

  const refreshNote = (
    nextActiveIds = stateRef.current.activeIds,
    nextConv = stateRef.current.conv,
    nextProv = stateRef.current.selectedProvider,
    nextProviders = stateRef.current.providers
  ) => {
    if (nextConv?.stopping) return showNote("Stopping the agent…");
    if (nextConv?.error) return showNote(nextConv.error, true);
    const p = nextProviders.find((x) => x.id === nextProv);
    showNote(!nextConv && p && p.state !== "ready" ? p.message || "" : "", true);
  };

  /** Without a project (bare localhost) the server answers 404 `{error}`; throw rather than store an undefined list, which would crash the render and blank the viewer. */
  const snapshot = async (q: string) => {
    const r = await api("?c=" + encodeURIComponent(q), { signal: AbortSignal.timeout(10000) });
    const s = await r.json();
    if (!r.ok || !Array.isArray(s.conversations)) throw new Error(s.error || "Could not load the chat");
    return s;
  };

  const idsOf = (s: { activeIds?: string[]; activeId?: string | null; busy?: boolean }): string[] =>
    Array.isArray(s.activeIds) ? s.activeIds : s.busy && s.activeId ? [s.activeId] : [];

  const findForScope = (list: ConvSummary[], scopeKey: string | null): ConvSummary | null => {
    if (!scopeKey) return null;
    const running = list.find((c) => c.scope === scopeKey && c.status === "running");
    if (running) return running;
    const preferred = scopeConvRef.current.get(scopeKey) || lsGet("cd-conv:" + scopeKey);
    if (preferred) {
      const hit = list.find((c) => c.id === preferred);
      if (hit) return hit;
    }
    const exact = list.find((c) => c.scope === scopeKey);
    if (exact) return exact;
    // Legacy unscoped chats belong to the board view rather than hijacking a specific page's fresh chat.
    if (scopeKey.startsWith("flow:")) return list.find((c) => !c.scope) ?? null;
    return null;
  };

  const rememberScopeConv = (scopeKey: string | null, id: string) => {
    if (!scopeKey) return;
    scopeConvRef.current.set(scopeKey, id);
    lsSet("cd-conv:" + scopeKey, id);
  };

  const refreshList = async () => {
    try {
      const curId = stateRef.current.conv?.id ?? "";
      const s = await snapshot(curId);
      setConvs(s.conversations);
      setActiveIds(idsOf(s));
      if (curId && s.conversation?.id === curId && s.conversation.sessionId) {
        setConv((prev) => (prev && prev.id === curId ? { ...prev, sessionId: s.conversation.sessionId } : prev));
      }
    } catch {}
  };

  const loadSeqRef = useRef(0);
  const openingRef = useRef<Promise<void> | null>(null);
  const load = async (cid?: string, rememberView = false): Promise<void> => {
    if (!cid && openingRef.current) return openingRef.current;
    const seq = ++loadSeqRef.current;
    const st = stateRef.current;
    const scopeKey = st.scopeKey;
    const q = cid || (st.draft ? "" : st.conv?.id || (scopeKey ? lsGet("cd-conv:" + scopeKey) : "") || lsGet("cd-conv") || "");
    /** True when the open stream already applied events this snapshot predates (a reply that streamed in while it was fetched). */
    const isBehind = (snap: { epoch: string; seq: number }) => st.loaded && st.epoch === snap.epoch && st.seq > snap.seq;
    /** A snapshot behind the stream would hide what is already on screen until the replay catches up: fetch a newer one first. */
    const current = async (id: string) => {
      let snap = await snapshot(id);
      for (let i = 0; i < 2 && isBehind(snap) && seq === loadSeqRef.current; i++) snap = await snapshot(id);
      return snap;
    };
    let s = await current(q);
    if (seq !== loadSeqRef.current) return;
    if (cid && s.conversation?.id !== cid) throw new Error("That chat is no longer available");
    const nextActive = idsOf(s);
    let nextConv: Conv | null = cid || !st.draft ? s.conversation : null;
    // On scoped views without an explicit cid, select the conversation belonging to this page/board (or start fresh).
    if (!st.draft && !cid && scopeKey) {
      const target = findForScope(s.conversations, scopeKey);
      if (!target) {
        nextConv = null;
        st.draft = true;
      } else if (nextConv?.id !== target.id) {
        s = await current(target.id);
        if (seq !== loadSeqRef.current) return;
        nextConv = s.conversation;
      }
    }
    if (nextConv) {
      st.draft = false;
      lsSet("cd-conv", nextConv.id);
      rememberScopeConv(nextConv.scope ?? scopeKey, nextConv.id);
      if (rememberView) rememberScopeConv(st.scopeKey, nextConv.id);
    }
    /** Still behind (a busy stream): the events it predates must be replayed on top of it, or they are lost. */
    const behind = isBehind(s);
    const left = !!st.conv && !nextConv;
    if (left) resetChoice();
    st.seq = s.seq;
    st.epoch = s.epoch;
    st.loaded = true;
    st.conv = nextConv; // replayed events are matched against it before the next render
    setConvs(s.conversations);
    setActiveIds(nextActive);
    setConv(nextConv);
    if (behind && st.es) st.connect?.();
    if (nextConv) setSelectedProvider(nextConv.provider);
    refreshNote(nextActive, nextConv, nextConv ? nextConv.provider : left ? newChatProvider(st.providers) : st.selectedProvider, st.providers);
  };

  /** Counts the user's own chat switches, which a send in flight must notice before React has the new conversation. */
  const switchRef = useRef(0);
  const openChat = (id: string, explicit = true) => {
    if (explicit) switchRef.current++;
    setOpenFailure(null);
    const pending = load(id, explicit);
    const seq = loadSeqRef.current;
    const tracked = pending.catch(() => {
      if (seq === loadSeqRef.current) setOpenFailure(id);
    }).finally(() => {
      if (openingRef.current === tracked) openingRef.current = null;
    });
    if (explicit) openingRef.current = tracked;
    return tracked;
  };

  /** Leaving a chat for an empty one: back to the new-chat agent and settings, whatever the last chat used. */
  const resetChoice = () => {
    setChoice(null);
    setSelectedProvider(newChatProvider(stateRef.current.providers));
  };

  const newChat = () => {
    ++loadSeqRef.current;
    openingRef.current = null;
    switchRef.current++;
    setOpenFailure(null);
    stateRef.current.draft = true;
    setConv(null);
    resetChoice();
    refreshNote(stateRef.current.activeIds, null, newChatProvider(stateRef.current.providers));
    boxRef.current?.focus();
  };

  /** Switch to the conversation for the selected page (or the full board) whenever the scope changes. */
  useEffect(() => {
    const nextKey = chatScope?.key ?? null;
    const prevKey = prevScopeRef.current;
    prevScopeRef.current = nextKey;
    if (prevKey === nextKey) return;
    setMenu(null);
    setSlashOpen(false);
    if (!stateRef.current.loaded || !nextKey || openingRef.current) return;
    const curConv = stateRef.current.conv;
    // On initial scope hydration (null -> first scope), keep an already-loaded unscoped chat visible.
    if (!prevKey && curConv && !curConv.scope) return;
    const match = findForScope(stateRef.current.convs, nextKey);
    if (match) {
      if (curConv?.id !== match.id) void openChat(match.id, false);
    } else {
      stateRef.current.draft = true;
      setConv(null);
      if (curConv) resetChoice();
      refreshNote(stateRef.current.activeIds, null, curConv ? newChatProvider(stateRef.current.providers) : undefined);
    }
  }, [chatScope?.key]);

  const loadCommands = async (pid: string) => {
    const hit = cmdCacheRef.current.get(pid);
    if (hit && Date.now() - hit.at < 60000) return;
    try {
      const r = await api("/commands?provider=" + encodeURIComponent(pid));
      cmdCacheRef.current.set(pid, { at: Date.now(), list: r.ok ? (await r.json()).commands ?? [] : [] });
      setCommandsTick((t) => t + 1);
    } catch {}
  };

  /** Only the newest request for the current tab may set the chips; a late answer for an older one or another tab is dropped. */
  const ctxReqRef = useRef({ n: 0, tabId });
  ctxReqRef.current.tabId = tabId;
  /** A poll must not supersede the read a Send is waiting on, however slow. */
  const forcingRef = useRef(false);
  /** Returns the snapshot it applied, or null when it could not be confirmed (or was superseded); `force` reads even while hidden, for Send. */
  const refreshContext = async (force = false): Promise<AutoCtx | null> => {
    if (!force && (forcingRef.current || document.hidden || activeTab !== "chat")) return null;
    if (force) forcingRef.current = true;
    const n = ++ctxReqRef.current.n, forTab = tabId;
    try {
      const r = await fetch("/__cd/chat/context?tab=" + encodeURIComponent(forTab), { signal: AbortSignal.timeout(10000) });
      if (!r.ok) return null;
      const next = (await r.json()) as AutoCtx;
      if (!next || typeof next !== "object" || !("page" in next)) return null;
      if (n !== ctxReqRef.current.n || forTab !== ctxReqRef.current.tabId) return null;
      setAutoCtx((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      return next;
    } catch {
      return null;
    } finally {
      if (force) forcingRef.current = false;
    }
  };

  useEffect(() => {
    const id = setInterval(() => void refreshContext(), 1000);
    return () => clearInterval(id);
  }, [tabId, activeTab]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement)?.closest(".cc-menu, .cc-title, .cc-pick")) {
        setMenu(null);
        setSlashOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, []);

  useEffect(() => {
    const st = stateRef.current;
    const reduce = (ev: any) => {
      const curConv = st.conv;
      if (ev.cid && ev.cid !== curConv?.id && !["turn.begin", "turn.completed"].includes(ev.type)) return;
      switch (ev.type) {
        case "turn.begin": {
          setActiveIds((prev) => (prev.includes(ev.conversation.id) ? prev : [...prev, ev.conversation.id]));
          if (ev.conversation.scope) rememberScopeConv(ev.conversation.scope, ev.conversation.id);
          if (curConv?.id !== ev.conversation.id) {
            const sameScope = !ev.conversation.scope || !st.scopeKey || ev.conversation.scope === st.scopeKey;
            if (!((st.draft || !curConv) && st.posting && sameScope)) break;
            st.draft = false;
            lsSet("cd-conv", ev.conversation.id);
          }
          showNote("");
          setConv((prev) => {
            const base: Conv =
              prev && prev.id === ev.conversation.id
                ? { ...prev, items: [...prev.items] }
                : { ...ev.conversation, items: [], error: null, last: null };
            base.turnId = null;
            base.model = ev.conversation.model;
            base.effort = ev.conversation.effort;
            base.turnStartedAt = ev.at;
            base.approvals = [];
            base.last = null;
            base.items.push({ id: ev.itemId, kind: "user", text: ev.text, context: ev.context, images: ev.images });
            return base;
          });
          break;
        }
        case "turn.started":
          setConv((prev) => (prev ? { ...prev, turnId: ev.turnId } : prev));
          break;
        case "item.started":
          setConv((prev) => {
            if (!prev || prev.items.some((i) => i.id === ev.item.id)) return prev;
            return { ...prev, items: [...prev.items, { ...ev.item }] };
          });
          break;
        case "item.delta":
          setConv((prev) => {
            if (!prev) return prev;
            const idx = prev.items.findIndex((i) => i.id === ev.itemId);
            if (idx < 0) return prev;
            const items = [...prev.items];
            const it = { ...items[idx] };
            if (it.kind === "message" || it.kind === "thinking") it.text = (it.text || "") + ev.text;
            else it.output = (it.output || "") + ev.text;
            items[idx] = it;
            return { ...prev, items };
          });
          break;
        case "item.completed":
          setConv((prev) => {
            if (!prev) return prev;
            const idx = prev.items.findIndex((i) => i.id === ev.item.id);
            const items = [...prev.items];
            if (idx < 0) items.push({ ...ev.item });
            else {
              const curIt = items[idx];
              items[idx] = {
                ...curIt,
                ...ev.item,
                ...(curIt.kind === "message" || curIt.kind === "thinking"
                  ? ev.item.text ? {} : { text: curIt.text }
                  : ev.item.output ? {} : { output: curIt.output }),
              };
            }
            return { ...prev, items };
          });
          break;
        case "list":
          refreshList();
          break;
        case "settings":
          if (ev.conversationId) {
            setConv((prev) =>
              prev && prev.id === ev.conversationId
                ? { ...prev, model: ev.model ?? null, effort: ev.effort ?? null }
                : prev
            );
          }
          break;
        case "stop.requested":
          setConv((prev) => prev?.id === ev.cid ? { ...prev, stopping: true, error: null } : prev);
          showNote("Stopping the agent…");
          break;
        case "stop.failed":
          setConv((prev) => prev?.id === ev.cid ? { ...prev, stopping: false, error: ev.error } : prev);
          showNote(ev.error, true);
          break;
        case "turn.completed":
          setActiveIds((prev) => prev.filter((id) => id !== ev.cid));
          setConv((prev) => {
            if (!prev || ev.cid !== prev.id) return prev;
            return {
              ...prev,
              turnId: null,
              stopping: false,
              last: ev.status,
              error: ev.status === "failed" ? ev.error ?? "The turn failed" : null,
              items: prev.items.map((it) =>
                it.status === "inProgress" ? { ...it, status: ev.status === "completed" ? "completed" : ev.status } : it
              ),
            };
          });
          refreshList();
          if (ev.cid !== st.conv?.id) break;
          if (ev.status === "failed") showNote(ev.error || "The turn failed", true);
          else if (ev.status === "interrupted") showNote("Stopped. What the agent said so far is kept.");
          break;
      }
    };

    let disposed = false;
    let heartbeat: ReturnType<typeof setTimeout>;
    const connected = () => {
      clearTimeout(heartbeat);
      setDisconnected(false);
      heartbeat = setTimeout(() => setDisconnected(true), 15000);
    };
    const openRequested = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (typeof id === "string") void openChat(id);
    };

    const connect = () => {
      if (disposed) return;
      st.es?.close();
      const es = new EventSource(`/__cd/chat/events?after=${st.seq}&epoch=${encodeURIComponent(st.epoch)}`);
      st.es = es;
      clearTimeout(heartbeat);
      heartbeat = setTimeout(() => setDisconnected(true), 15000);
      es.onopen = connected;
      es.addEventListener("heartbeat", connected);
      es.onerror = () => setDisconnected(true);
      es.onmessage = async (m) => {
        if (st.es !== es) return;
        connected();
        const ev = JSON.parse(m.data);
        if (ev.type === "reset") {
          await load().catch(() => {});
          connect();
          return;
        }
        if (ev.seq <= st.seq) return;
        st.seq = ev.seq;
        reduce(ev);
      };
    };

    st.connect = connect;

    const discover = async () => {
      let list: Provider[] = [];
      try {
        const found = await (await api("/providers")).json();
        if (!Array.isArray(found.providers)) throw new Error("Agent discovery unavailable");
        list = found.providers;
        setProjectRoot(found.root || "");
      } catch {
        showNote("Could not look for installed agents", true);
      }
      setProviders(list);
      const nextProv = st.conv ? st.conv.provider : newChatProvider(list);
      setSelectedProvider(nextProv);
      refreshNote(st.activeIds, st.conv, nextProv, list);
      if (nextProv) loadCommands(nextProv);
      if (list.some((p) => p.state === "ready" && p.capabilities?.note?.includes("Loading models"))) {
        setTimeout(() => { if (!disposed) void refreshProviders(false); }, 2500);
      }
    };

    const reconnected = () => resync();
    const resync = () => {
      if (document.hidden || !st.loaded) return;
      void load().then(() => {
        if (!st.es || st.es.readyState === EventSource.CLOSED) connect();
      }).catch(() => {});
    };

    (async () => {
      await load().catch(() => showNote("Could not load the chat", true));
      connect();
      if (!disposed) await discover();
    })();

    window.addEventListener("cd-open-chat", openRequested);
    document.addEventListener("visibilitychange", resync);
    window.addEventListener("online", resync);
    window.addEventListener("cd-reconnected", reconnected);

    return () => {
      window.removeEventListener("cd-reconnected", reconnected);
      disposed = true;
      clearTimeout(heartbeat);
      window.removeEventListener("cd-open-chat", openRequested);
      document.removeEventListener("visibilitychange", resync);
      window.removeEventListener("online", resync);
      st.es?.close();
      clearTimeout(st.armedTimer);
    };
  }, []);

  const slashMatch = draftText.match(/^\/([^\s]*)$/);
  const slashQuery = slashMatch ? slashMatch[1].toLowerCase() : null;
  const slashRows: SlashCmd[] = (() => {
    void commandsTick;
    if (slashQuery === null || !isReady || !slashOpen) return [];
    const list = cmdCacheRef.current.get(activeProvider)?.list ?? [];
    return [
      ...list.filter((c) => c.name.toLowerCase().startsWith(slashQuery)),
      ...list.filter((c) => !c.name.toLowerCase().startsWith(slashQuery) && c.name.toLowerCase().includes(slashQuery)),
    ].slice(0, 60);
  })();
  const safeSlashAt = Math.min(slashAt, Math.max(0, slashRows.length - 1));

  useEffect(() => {
    if (slashRows.length && smenuRef.current) {
      (smenuRef.current.children[safeSlashAt] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
    }
  }, [safeSlashAt, slashRows.length]);

  const chooseSlash = (c: SlashCmd) => {
    setText("/" + c.name + " ");
    setSlashOpen(false);
    boxRef.current?.focus();
  };

  /** Checked here so the user hears why a file was refused; the composer's adapter uploads the rest at once. */
  const addImages = (files: File[]) => {
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    if (!imgs.length) return;
    const bad = imgs.find((f) => !IMAGE_TYPES.includes(f.type));
    if (bad) showNote(`${bad.name || "That image"} is not PNG, JPEG, GIF or WebP, so it was not attached.`, true);
    const big = imgs.find((f) => IMAGE_TYPES.includes(f.type) && f.size > MAX_IMAGE);
    if (big) showNote(`${big.name || "That image"} is larger than 5 MB, so it was not attached.`, true);
    const ok = imgs.filter((f) => IMAGE_TYPES.includes(f.type) && f.size <= MAX_IMAGE);
    const room = MAX_IMAGES - runtime.thread.composer.getState().attachments.length;
    if (ok.length > room) showNote(`A message can carry at most ${MAX_IMAGES} images.`, true);
    for (const f of ok.slice(0, Math.max(0, room))) void runtime.thread.composer.addAttachment(f);
  };

  /** Chats always run in Full access; old conversations saved as Normal are switched by the next turn. */
  const postTurn = (text: string, context: Record<string, unknown> | undefined, images: string[] | undefined, scopeOverride?: string | null) =>
    post(
      "/send",
      conv
        ? { text, provider: conv.provider, conversationId: conv.id, fullAccess: true, context, images }
        : { text, provider: selectedProvider, scope: scopeOverride ?? chatScope?.key, fullAccess: true, model: fresh.model, effort: fresh.effort, context, images }
    );

  const afterPost = async (r: Response, scopeOverride?: string | null) => {
    const { conversationId } = await r.json().catch(() => ({}));
    if (conversationId) rememberScopeConv(scopeOverride ?? chatScope?.key ?? null, conversationId);
    if (conversationId && (stateRef.current.draft || stateRef.current.conv?.id !== conversationId)) {
      stateRef.current.draft = false;
      await load(conversationId).catch(() => {});
    }
  };

  /** Posts one turn with the page, picks and draft comments; false when nothing was sent. */
  const sendTurn = async (raw: string, imageIds: string[]): Promise<boolean> => {
    const text =
      raw.trim() ||
      (commentIds().length ? "Apply the attached comments." : imageIds.length ? (imageIds.length > 1 ? "See the attached images." : "See the attached image.") : "");
    if (!text || scopeBusy || stateRef.current.posting || !isReady) return false;
    setPosting(true);
    stateRef.current.posting = true;
    let sent = false;
    const draftKey = draftKeyRef.current;
    const skipCtx = skipCtxRef.current;
    skipCtxRef.current = false;
    try {
      /** Build the turn from one confirmed snapshot taken after every pending pick landed, never from the last render. */
      const chatAt = () => JSON.stringify([stateRef.current.scopeKey, stateRef.current.conv?.id, switchRef.current]);
      const startedIn = chatAt();
      let snap: AutoCtx | null = { page: autoCtx.page, selection: null };
      if (!skipCtx) snap = (await selectionSettled()) ? await refreshContext(true) : null;
      /** the user switched chats meanwhile: this send belonged to the other one, so the draft goes back to the composer */
      const moved = chatAt() !== startedIn;
      if (!snap || moved) {
        if (!moved) setCtxFailed(true);
        showNote(moved ? "The chat changed, so nothing was sent. Your text stays with the chat you wrote it in." : "Could not confirm the selection, so nothing was sent.", true);
        setPosting(false);
        stateRef.current.posting = false;
        return false;
      }
      setCtxFailed(false);
      const cur = deriveCtx(snap, dismissedRef.current);
      const ctx: Record<string, unknown> = {};
      const left = excluded[draftKey ?? ""] ?? [];
      if (left.includes("page")) {}
      else if (chatScope?.page) ctx.page = { file: chatScope.page };
      else if (cur.pageCtx) ctx.page = { file: cur.pageCtx.file };
      const sel = cur.selection;
      if (sel?.state === "ok") ctx.selection = { file: sel.file, cdId: sel.cdId, selector: sel.selector, tag: sel.tag };
      const okPicks = cur.sheetPicks.filter((p) => p.state === "ok");
      if (okPicks.length) ctx.selections = okPicks.map((p) => p.kind === "component" ? { kind: "component", file: p.file } : { kind: "element", file: p.file, cdId: p.cdId, selector: p.selector, tag: p.tag });
      const cs = commentIds();
      if (cs.length) ctx.comments = cs;
      const r = await postTurn(text, Object.keys(ctx).length ? ctx : undefined, imageIds.length ? imageIds : undefined);
      if (r.ok) {
        sent = true;
        setExcluded(({ [draftKey ?? ""]: _, ...rest }) => rest);
        // Only a confirmed send forgets the draft; text typed meanwhile stays.
        if (draftKey && ssGet(draftKey)?.trim() === raw.trim()) ssSet(draftKey, "");
        await afterPost(r);
      } else {
        const j = await r.json().catch(() => ({}));
        showNote(j.error || "Could not send", true, j.activeConversationId);
      }
    } catch {
      showNote("Could not reach cdesign", true);
    }
    setPosting(false);
    stateRef.current.posting = false;
    return sent;
  };

  /** The composer hands over its draft; a refused send gives it back. */
  const onNew = async (m: AppendMessage) => {
    const text = m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
    const ids = (m.attachments ?? []).flatMap((a) => imageIdOf(a.content) ?? []);
    const sending = new Set((m.attachments ?? []).map((a) => a.id));
    const key = draftKeyRef.current;
    if (!(await sendTurn(text, ids))) {
      // The composer takes the refused text back. If another chat is open by now, that chat keeps its own draft;
      // the refused one stays stored under the chat it was written in.
      const here = draftKeyRef.current;
      if (key && here && here !== key) {
        const own = ssGet(here) ?? "";
        setTimeout(() => {
          ssSet(here, own);
          setText(own);
          const atts = runtime.thread.composer.getState().attachments;
          const back = atts.flatMap((a) => (sending.has(a.id) && a.file ? [a.file] : []));
          if (!back.length) return;
          stashRef.current.set(key, [...back, ...(stashRef.current.get(key) ?? [])]);
          swapImages(atts.flatMap((a) => (!sending.has(a.id) && a.file ? [a.file] : [])));
        });
      }
      throw new MessageNotSentError();
    }
  };

  /** Enter or Send. Draft comments alone are worth a turn, which the composer (empty) would not send. */
  const submit = () => {
    if (scopeBusy || stateRef.current.posting || !isReady) return;
    if (uploading) return showNote("Wait for the images to finish uploading.");
    if (failedImages) return showNote("Remove the images that failed to upload, or attach them again.", true);
    const st = runtime.thread.composer.getState();
    if (st.text.trim() || st.attachments.length) runtime.thread.composer.send();
    else if (commentIds().length) void sendTurn("", []);
  };

  /** Apply from a comment box: that one saved comment becomes its own turn (the composer draft, images, selection and other comments stay put). */
  const applyOne = async (id: string, given?: string, page?: string) => {
    const text = given ?? comments.find((x) => x.id === id)?.text;
    if (!isReady) return showNote("The comment was saved, but no agent is ready to apply it. Send it later from here.", true);
    if (scopeBusy || stateRef.current.posting) return showNote("The comment was saved. The agent is busy; send it when this turn ends.");
    setPosting(true);
    stateRef.current.posting = true;
    const ctx: Record<string, unknown> = { comments: [id] };
    const pageFile = page?.split("#")[0] || chatScope?.page || pageCtx?.file;
    if (pageFile) ctx.page = { file: pageFile };
    const targetScope = !conv && pageFile ? "page:" + pageFile : undefined;
    try {
      const r = await postTurn(text ? `Apply this comment: ${text}` : "Apply this comment.", ctx, undefined, targetScope);
      if (r.ok) await afterPost(r, targetScope);
      else showNote((await r.json().catch(() => ({}))).error || "The comment was saved but could not be sent", true);
    } catch {
      showNote("The comment was saved but cdesign could not be reached", true);
    }
    setPosting(false);
    stateRef.current.posting = false;
  };
  const sendPrompt = async (text: string, attached?: string[]) => {
    const clean = text.trim();
    if (!clean) return;
    if (!isReady) return showNote("No agent is ready to implement the review. Copy the prompt instead.", true);
    if (scopeBusy || stateRef.current.posting) return showNote("The agent is busy; wait for this turn to finish.");
    setPosting(true);
    stateRef.current.posting = true;
    try {
      const r = await postTurn(clean, attached?.length ? { comments: attached } : undefined, undefined);
      if (r.ok) await afterPost(r);
      else showNote((await r.json().catch(() => ({}))).error || "Could not send prompt", true);
    } catch {
      showNote("Could not reach cdesign", true);
    }
    setPosting(false);
    stateRef.current.posting = false;
  };
  const sendPromptRef = useRef(sendPrompt);
  sendPromptRef.current = sendPrompt;
  const applyRef = useRef(applyOne);
  applyRef.current = applyOne;
  useEffect(() => {
    const onApply = (e: Event) => {
      const { id, text, page } = (e as CustomEvent<{ id?: unknown; text?: unknown; page?: unknown }>).detail ?? {};
      if (typeof id === "string") {
        void applyRef.current(
          id,
          typeof text === "string" ? text.slice(0, 2000) : undefined,
          typeof page === "string" ? page : undefined
        );
      }
    };
    const onPrompt = (e: Event) => {
      const { text, comments: attached } = (e as CustomEvent<{ text?: unknown; comments?: unknown }>).detail ?? {};
      if (typeof text === "string") void sendPromptRef.current(text,
        Array.isArray(attached) ? attached.filter((id): id is string => typeof id === "string") : undefined);
    };
    /** "Add one with Chat" on a component without a preview: the draft is filled in, the user still sends it. */
    const onPrefill = (e: Event) => {
      const { text } = (e as CustomEvent<{ text?: unknown }>).detail ?? {};
      if (typeof text !== "string") return;
      const cur = getText();
      setText((e as CustomEvent).detail.append && cur ? text + "\n" + cur : text);
      requestAnimationFrame(() => boxRef.current?.focus());
    };
    const onOpenConv = (e: Event) => {
      const { conversationId } = (e as CustomEvent<{ conversationId?: unknown }>).detail ?? {};
      if (typeof conversationId === "string" && conversationId) openChat(conversationId);
    };
    addEventListener("cd-apply-comment", onApply);
    addEventListener("cd-send-prompt", onPrompt);
    addEventListener("cd-chat-prefill", onPrefill);
    addEventListener("cd-open-conversation", onOpenConv);
    return () => {
      removeEventListener("cd-apply-comment", onApply);
      removeEventListener("cd-send-prompt", onPrompt);
      removeEventListener("cd-chat-prefill", onPrefill);
      removeEventListener("cd-open-conversation", onOpenConv);
    };
  }, []);

  const retryItem = conv?.items.filter((item) => item.kind === "user").at(-1);
  const stop = () =>
    post("/stop", { conversationId: conv?.id, itemId: retryItem?.id }).then(async (r) => {
      if (!r.ok) showNote((await r.json().catch(() => ({}))).error || "Could not stop", true);
    }).catch(() => showNote("Could not confirm that the agent stopped. Reconnect and check the run.", true));

  const runtime = useChatRuntime({
    items: conv?.items ?? [],
    running: mine,
    sendDisabled: scopeBusy || posting || !isReady || uploading || failedImages,
    onNew,
    onCancel: stop,
    attachments: images.adapter,
  });
  useEffect(() => {
    const composer = runtime.thread.composer;
    const sync = () => {
      const st = composer.getState();
      setDraftText(st.text);
      // Emptying is only recorded from the user's own edits (and a confirmed send): Send clears the box before the server has the text.
      if (st.text && draftKeyRef.current) ssSet(draftKeyRef.current, st.text);
      setImageCount(st.attachments.length);
      setUploading(st.attachments.some((a) => a.status.type === "running"));
      setFailedImages(st.attachments.some((a) => a.status.type === "incomplete"));
    };
    sync();
    return composer.subscribe(sync);
  }, [runtime]);
  const getText = () => runtime.thread.composer.getState().text;
  const setText = (text: string) => runtime.thread.composer.setText(text);
  /** Pending images belong to one draft, like its text: those of the chats not on screen wait here. */
  const stashRef = useRef(new Map<string, File[]>());
  const pendingFiles = () => runtime.thread.composer.getState().attachments.flatMap((a) => (a.file ? [a.file] : []));
  const swapImages = (files: File[]) => {
    const composer = runtime.thread.composer;
    void composer.clearAttachments().catch(() => {});
    for (const f of files) void composer.addAttachment(f).catch(() => {});
  };

  /** Upload the failed image again; the composer treats it as newly added. */
  const retryImage = (id: string) => {
    const atts = runtime.thread.composer.getState().attachments;
    if (atts.find((a) => a.id === id)?.file) swapImages(atts.flatMap((a) => (a.file ? [a.file] : [])));
  };

  const draftKey = stateRef.current.loaded ? `cd-draft:${projectKey}:${conv ? conv.id : "new:" + (chatScope?.key ?? "")}` : null;
  useEffect(() => {
    const prev = draftKeyRef.current;
    if (!draftKey || prev === draftKey) return;
    draftKeyRef.current = draftKey;
    const cur = getText(), files = pendingFiles();
    // Typed or attached before the chat loaded, or while the first send was creating this conversation: it belongs here.
    const carry = (cur || files.length) && (!prev || (prev.includes(":new:") && conv && stateRef.current.posting && !openingRef.current));
    if (carry) {
      if (cur) ssSet(draftKey, cur);
      return;
    }
    // text first: the composer's subscriber files whatever it holds under the new key
    setText(ssGet(draftKey) ?? "");
    if (prev) stashRef.current.set(prev, files);
    const next = stashRef.current.get(draftKey) ?? [];
    stashRef.current.delete(draftKey);
    if (files.length || next.length) swapImages(next);
  }, [draftKey]);

  /** Images cannot survive a reload; each draft names its own so they can be attached there again. */
  useEffect(() => {
    const key = "cd-att:" + projectKey;
    try { setReattach(JSON.parse(ssGet(key) || "{}")); } catch {}
    ssSet(key, "");
    const keep = () => {
      const all = new Map(stashRef.current);
      if (draftKeyRef.current) all.set(draftKeyRef.current, pendingFiles());
      ssSet(key, JSON.stringify(Object.fromEntries([...all].flatMap(([k, f]) => (f.length ? [[k, f.map((x) => x.name).join(", ")]] : [])))));
    };
    addEventListener("pagehide", keep);
    return () => removeEventListener("pagehide", keep);
  }, [runtime]);

  const showRunRetry = !mine && !conv?.stopUnconfirmed && retryItem && (conv?.last === "failed" || conv?.last === "interrupted");
  const retryRun = async () => {
    if (!conv || !retryItem || stateRef.current.posting || disconnected) return;
    stateRef.current.posting = true;
    setPosting(true);
    try {
      const r = await post("/retry", { conversationId: conv.id, itemId: retryItem.id });
      if (r.ok) await openChat(conv.id);
      else showNote((await r.json().catch(() => ({}))).error || "Could not retry the run", true);
    } catch {
      showNote("Could not confirm the retry. Reconnect and check the run before trying again.", true);
    } finally {
      stateRef.current.posting = false;
      setPosting(false);
    }
  };

  const chooseSetting = async (patch: { model?: string | null; effort?: string | null }) => {
    const next = { model: curSettings.model, effort: curSettings.effort, ...patch };
    if (patch.model !== undefined && next.effort && !effortsFor(caps, next.model).includes(next.effort)) {
      showNote(`"${next.effort}" effort is not available for ${next.model || "the default model"}, so effort went back to the default.`);
      next.effort = null;
    }
    if (!conv) {
      setChoice(next);
      return;
    }
    const r = await post("/settings", { conversationId: conv.id, model: next.model, effort: next.effort }).catch(() => null);
    if (r?.ok) setConv((prev) => (prev ? { ...prev, model: next.model, effort: next.effort } : prev));
    else showNote(r ? (await r.json().catch(() => ({}))).error || "Could not change the setting" : "Could not reach cdesign", true);
  };

  const chooseModel = async (pid: string, model: string) => {
    if (pid === activeProvider) return chooseSetting({ model: model || null });
    const label = providers.find((p) => p.id === pid)?.label ?? pid;
    const from = !!conv;
    if (conv) newChat();
    setSelectedProvider(pid);
    setChoice({ model: model || null, effort: null });
    if (from) showNote(`A chat keeps its agent, so this is a new chat with ${label}.`);
    loadCommands(pid);
  };

  const armDelete = async (c: ConvSummary) => {
    if (activeIds.includes(c.id)) return;
    if (armed !== c.id) {
      setArmed(c.id);
      clearTimeout(stateRef.current.armedTimer);
      stateRef.current.armedTimer = setTimeout(() => setArmed(null), 3000);
      return;
    }
    clearTimeout(stateRef.current.armedTimer);
    setArmed(null);
    const r = await post("/delete", { conversationId: c.id }).catch(() => null);
    if (!r?.ok) {
      return showNote(r ? (await r.json().catch(() => ({}))).error || "Could not delete" : "Could not reach cdesign", true);
    }
    if (c.id === conv?.id) {
      stateRef.current.draft = false;
      setConv(null);
      resetChoice();
      lsSet("cd-conv", "");
      ssSet(`cd-draft:${projectKey}:${c.id}`, "");
      stashRef.current.delete(`cd-draft:${projectKey}:${c.id}`);
      if (chatScope?.key) {
        scopeConvRef.current.delete(chatScope.key);
        lsSet("cd-conv:" + chatScope.key, "");
      }
      await load().catch(() => {});
    } else {
      stashRef.current.delete(`cd-draft:${projectKey}:${c.id}`);
      await refreshList();
    }
  };

  const savedConv = convs.find((c) => c.id === conv?.id);
  const titleLabel =
    (savedConv && activeIds.includes(savedConv.id) ? "● " : "") +
    (savedConv?.title ?? conv?.title ?? (chatScope ? chatScope.label : "New chat"));

  const pickNameText = curSettings.model
    ? caps.models.find((m) => m.id === curSettings.model)?.label ?? curSettings.model
    : `${providerObj?.label ?? "Agent"} ${caps.defaultLabel}`;
  const pickEffortText = curSettings.effort ? cap(curSettings.effort) : "";
  const pickDisabled = scopeBusy || posting;

  const refreshProviders = async (fresh = false) => {
    setRefreshingProviders(true);
    try {
      const found = await (await api("/providers" + (fresh ? "?fresh=1" : ""))).json();
      if (!Array.isArray(found.providers)) throw new Error("Agent discovery unavailable");
      const list: Provider[] = found.providers;
      setProviders(list);
      if (found.root) setProjectRoot(found.root);
      const st = stateRef.current;
      const curProv = st.conv ? st.conv.provider : st.selectedProvider;
      const nextProv = curProv && list.some((p) => p.id === curProv) ? curProv : newChatProvider(list);
      setSelectedProvider(nextProv);
      refreshNote(st.activeIds, st.conv, nextProv, list);
      if (nextProv) loadCommands(nextProv);
    } catch {
      showNote("Could not refresh installed agents", true);
    } finally {
      setRefreshingProviders(false);
    }
  };

  const signInProvider = async (id: string, label: string) => {
    setSigningIn(id);
    showNote(`Signing in to ${label}… Complete sign-in in your browser if prompted.`);
    try {
      const r = await post("/login", { provider: id });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        showNote(data.message || data.error || `Could not sign in to ${label}.`, true);
      } else {
        showNote(data.message || `${label} signed in.`);
        await refreshProviders(true);
      }
    } catch {
      showNote(`Could not sign in to ${label}.`, true);
    } finally {
      setSigningIn(null);
    }
  };

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <div
        id="chat"
        className={minimized ? "cc-minimized" : undefined}
        ref={rootRef}
        onKeyDown={(e) => {
          if (e.key === "Escape" && menu) {
            const t = menu === "convs" ? titleBtnRef.current : pickBtnRef.current;
            setMenu(null);
            t?.focus();
          }
        }}
      >
        <div className="cc-convs">
          <button
            ref={titleBtnRef}
            type="button"
            className="cc-title"
            aria-haspopup="menu"
            aria-expanded={menu === "convs"}
            title="Switch chat"
            onClick={() => setMenu((m) => (m === "convs" ? null : "convs"))}
          >
            <span className="cc-title-text">{titleLabel}</span>
            <Icon name="chevron" />
          </button>
          <button
            type="button"
            className="cc-icon"
            aria-label="New chat"
            title="New chat"
            onClick={() => {
              setMenu(null);
              newChat();
            }}
          >
            <Icon name="plus" />
          </button>
          <button
            type="button"
            className="cc-icon"
            aria-label="Copy the command that continues this chat in a terminal"
            title="Copy the command that continues this chat in a terminal"
            disabled={!conv?.sessionId || !RESUME[conv.provider]}
            onClick={async () => {
              if (!conv?.sessionId || !RESUME[conv.provider]) return;
              const quote = (t: string) => "'" + t.replace(/'/g, "'\\''") + "'";
              const cmd = (projectRoot ? `cd ${quote(projectRoot)} && ` : "") + `${RESUME[conv.provider]} ${conv.sessionId}`;
              const label = providers.find((p) => p.id === conv.provider)?.label ?? "the agent";
              try {
                await Promise.race([navigator.clipboard.writeText(cmd), new Promise((_, no) => setTimeout(no, 1000))]);
                showNote(`Copied. Paste it in a terminal to continue this chat in ${label}: ${cmd}`);
              } catch {
                showNote(`Run this in a terminal to continue this chat in ${label}: ${cmd}`);
              }
            }}
          >
            <Icon name="terminal" />
          </button>
          {!minimized && onMinimize && !closeBeside && (
            <button
              type="button"
              className="cc-icon review-launch"
              aria-controls="lside"
              aria-expanded={true}
              aria-label="Minimize chat"
              title="Minimize chat"
              onClick={() => {
                setMenu(null);
                onMinimize();
              }}
            >
              <Icon name="minus" />
            </button>
          )}
          <div className="cc-menu" hidden={menu !== "convs"} role="menu" aria-label="Chats">
            {!convs.length ? (
              <div className="cc-hint">No saved chats yet</div>
            ) : (
              <>
              <input type="search" className="cc-search" aria-label="Search chats" placeholder="Search chats" value={chatQuery} onChange={(e) => setChatQuery(e.currentTarget.value)} />
              {convs.filter((c) => (c.title + " " + scopeLabel(c.scope)).toLowerCase().includes(chatQuery.trim().toLowerCase())).map((c) => {
                const running = activeIds.includes(c.id);
                return (
                  <div key={c.id} className={`cc-row${c.id === conv?.id ? " on" : ""}`} data-id={c.id}>
                    <button
                      type="button"
                      className="cc-open"
                      role="menuitem"
                      onClick={() => {
                        setMenu(null);
                        openChat(c.id);
                      }}
                    >
                      {(running ? "● " : "") + c.title}
                    </button>
                    {c.scope ? <small className="cc-scope">{scopeLabel(c.scope)}</small> : null}
                    <button
                      type="button"
                      className={`cc-trash${armed === c.id ? " armed" : ""}`}
                      aria-label={armed === c.id ? "Click again to delete " + c.title : "Delete " + c.title}
                      title={running ? "Stop the agent before deleting this chat" : "Delete this chat (cdesign's saved copy only)"}
                      disabled={running}
                      onClick={() => armDelete(c)}
                    >
                      <Icon name="trash" />
                    </button>
                  </div>
                );
              })}
              </>
            )}
          </div>
        </div>

        {draftKey && reattach[draftKey] && <div className="cc-note" role="status">
          Attach again: {reattach[draftKey]}{" "}
          <button type="button" onClick={() => setReattach(({ [draftKey]: _, ...rest }) => rest)}>Dismiss</button>
        </div>}
        {disconnected && !offline && <div className="cc-note err" role="status">
          Connection to cdesign lost. The agent's status is unknown.
        </div>}
        {mine && quietRun && !disconnected && <div className="cc-note" role="status">
          The agent has sent no updates for a minute. You can wait or stop the run.
        </div>}
        {openFailure && <div className="cc-note err" role="status">
          Could not open that chat.{" "}
          <button type="button" onClick={() => void openChat(openFailure)}>Retry opening</button>
        </div>}
        <div
          className={`cc-note${note.err ? " err" : ""}`}
          hidden={!note.text && !showRunRetry}
          role="status"
          data-go={note.go}
          onClick={() => note.go && openChat(note.go)}
        >
          {showRunRetry && conv?.last === "failed" && "The run failed. "}
          {note.text || (showRunRetry && conv?.last === "interrupted" ? "The run was interrupted." : "")}
          {ctxFailed && note.err && <>{" "}<button type="button" disabled={posting}
            onClick={(e) => { e.stopPropagation(); setCtxFailed(false); showNote(""); retrySelection(); submit(); }}>Retry</button>
            {" "}<button type="button" disabled={posting}
            onClick={(e) => { e.stopPropagation(); setCtxFailed(false); showNote(""); skipCtxRef.current = isReady && !scopeBusy && !uploading && !failedImages; submit(); }}>Send without selection</button></>}
          {showRunRetry && <>{" "}<button type="button" disabled={posting || disconnected}
            title="Retry with the original message. Existing edits outside generated take folders are kept."
            onClick={(e) => { e.stopPropagation(); void retryRun(); }}>Retry run</button></>}
        </div>

        <JumpProvider value={jump}>
          <ChatThread key={conv?.id ?? "new"} scrollKey={conv?.id} items={conv?.items ?? []} running={mine} onSuggestSlot={onSuggestSlot}
            status={mine ? { label: conv?.stopping ? "Stopping…" : conv?.approvals?.length ? "Waiting for your approval" : "Working…", since: conv?.turnStartedAt }
              : conv?.last === "interrupted" ? { label: "Stopped" } : conv?.last === "failed" ? { label: "Failed" } : null} />
        </JumpProvider>

        <div className="cc-formrow">
        <ComposerPrimitive.Root
          className={`cc-form${dropping ? " dropping" : ""}`}
          onClick={(e) => {
            if (minimized && !(e.target as Element).closest("button")) {
              onExpand?.();
              setTimeout(() => boxRef.current?.focus(), 0);
            }
          }}
          onDragOver={(e) => {
            if (![...e.dataTransfer.items].some((i) => i.kind === "file")) return;
            e.preventDefault();
            setDropping(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
          }}
          onDrop={(e) => {
            setDropping(false);
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            addImages([...e.dataTransfer.files]);
          }}
        >
          {(selection || sheetPicks.length > 0 || addedComments.length > 0 || sentPage) && (
            <div className="cc-chips" aria-label="Context sent with your message">
              {sentPage && (
                <span className="cc-chip pg" title={sentPage}>
                  <button type="button" className="cc-chip-go" onClick={() => jump({ file: sentPage })}>{sentPage.split("/").pop()}</button>
                  <button type="button" aria-label={"Leave " + sentPage.split("/").pop() + " out of the next message"} onClick={() => exclude("page")}>
                    <Icon name="x" size={12} />
                  </button>
                </span>
              )}
              {sheetPicks.map((p) => {
                const key = p.kind === "component" ? "c:" + p.file : `e:${p.file}:${p.cdId}`;
                return (
                  <span key={key} className={`cc-chip sel ${p.state}`} data-kind={p.kind}
                    title={p.state !== "ok" ? "This is not sent: " + (WHY[p.state] || p.state) : p.kind === "component" ? p.file : `${p.file}:${p.cdId}`}>
                    <Icon name={p.kind === "component" ? "box" : "target"} size={12} />
                    <button type="button" className="cc-chip-go" onClick={() => jump({ file: p.file, ...(p.kind === "element" ? { cdId: p.cdId } : {}) })}>{pickLabel(p)}</button>
                    <button type="button" aria-label={"Remove " + pickLabel(p)} onClick={() => setSheetPicks(sheetPicks.filter((x) => x !== p))}>
                      <Icon name="x" size={12} />
                    </button>
                  </span>
                );
              })}
              {sheetPicks.length > 1 && (
                <button type="button" className="cc-chip clear" onClick={() => setSheetPicks([])}>Clear all</button>
              )}
              {selection && (
                <span className={`cc-chip sel ${selection.state}`} data-kind="element" title={selection.state !== "ok" ? "This is not sent: " + (WHY[selection.state] || selection.state) : `${selection.file}:${selection.cdId}`}>
                  <Icon name="target" size={12} />
                  <button type="button" className="cc-chip-go" onClick={() => jump({ file: selection.file, cdId: selection.cdId })}>{selectionLabel}</button>
                  <button type="button" aria-label="Clear selection" onClick={() => {
                    setDismissed((prev) => new Set(prev).add(selKey));
                    onClearSelection?.();
                  }}>
                    <Icon name="x" size={12} />
                  </button>
                </span>
              )}
              {addedComments.length > 0 && (
                <button type="button" className="cc-chip cm" aria-expanded={listComments} onClick={() => setListComments((v) => !v)} title={addedComments.map((c) => `${c.file} ${c.cdId}: ${c.text}`).join("\n")}>
                  <Icon name="comment" size={12} />
                  {addedComments.length} {addedComments.length === 1 ? "comment" : "comments"}
                </button>
              )}
              {listComments && addedComments.map((c) => (
                <span key={c.id} className="cc-chip cm item">
                  <button type="button" className="cc-chip-go" title={`${c.file}:${c.cdId}`} onClick={() => jump({ file: c.file, cdId: c.cdId })}>{c.text}</button>
                  <button type="button" aria-label={"Leave out comment: " + c.text} onClick={() => exclude("cm:" + c.id)}>
                    <Icon name="x" size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {imageCount > 0 && <ComposerImages onRetry={retryImage} />}
          {minimized && (
            <button
              type="button"
              className="cc-mini-hit review-launch"
              aria-controls="lside"
              aria-expanded={false}
              aria-label="Open chat"
              onClick={() => {
                onExpand?.();
                setTimeout(() => boxRef.current?.focus(), 0);
              }}
            />
          )}
          {/* Enter is handled below (slash menu, comment-only sends); paste goes through addImages for its checks. */}
          <ComposerPrimitive.Input
            ref={boxRef}
            rows={1}
            submitMode="none"
            cancelOnEscape={false}
            addAttachmentOnPaste={false}
            unstable_focusOnRunStart={false}
            unstable_focusOnScrollToBottom={false}
            placeholder={
              chatScope?.page
                ? `Ask about ${chatScope.label}…`
                : corner
                  ? "Ask for anything on this board…"
                  : "Ask for a change… (/ for commands)"
            }
            aria-label="Message"
            title="Enter to send, Shift+Enter for a new line"
            aria-controls="cc-slash"
            aria-autocomplete="list"
            aria-expanded={slashRows.length > 0}
            aria-activedescendant={slashRows.length ? "cc-cmd-" + safeSlashAt : undefined}
            onFocus={() => {
              if (minimized) onExpand?.();
            }}
            onChange={(e) => {
              const v = e.currentTarget.value;
              if (!v && draftKeyRef.current) ssSet(draftKeyRef.current, "");
              setSlashAt(0);
              if (/^\/[^\s]*$/.test(v)) {
                setSlashOpen(true);
                const hit = cmdCacheRef.current.get(activeProvider);
                if (!hit || Date.now() - hit.at >= 60000) loadCommands(activeProvider);
              } else {
                setSlashOpen(false);
              }
            }}
            onBlur={() => setTimeout(() => setSlashOpen(false), 120)}
            onPaste={(e) => {
              const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
              if (!files.length) return;
              e.preventDefault();
              addImages(files);
            }}
            onKeyDown={(e) => {
              if (slashRows.length && !e.nativeEvent.isComposing) {
                const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
                if (step) {
                  e.preventDefault();
                  setSlashAt((safeSlashAt + step + slashRows.length) % slashRows.length);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSlashOpen(false);
                  return;
                }
                if (
                  e.key === "Tab" ||
                  (e.key === "Enter" && !e.shiftKey && slashRows[safeSlashAt].name.toLowerCase() !== slashQuery)
                ) {
                  e.preventDefault();
                  chooseSlash(slashRows[safeSlashAt]);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                setSlashOpen(false);
                submit();
              }
            }}
          />
          <div className="cc-tools">
            <input
              ref={fileRef}
              type="file"
              accept={IMAGE_TYPES.join(",")}
              multiple
              hidden
              onChange={(e) => {
                addImages([...(e.currentTarget.files ?? [])]);
                e.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              className="cc-icon cc-attach"
              aria-label="Attach images"
              title="Attach images (or paste / drop them here)"
              disabled={imageCount >= MAX_IMAGES}
              onClick={() => fileRef.current?.click()}
            >
              <Icon name="attach" />
            </button>
            <button
              ref={pickBtnRef}
              type="button"
              className="cc-pick"
              aria-haspopup="dialog"
              aria-expanded={menu === "picker"}
              aria-label={"Model and effort: " + pickNameText + (curSettings.effort ? ", " + curSettings.effort : "")}
              title={pickDisabled ? "Model and effort change between turns; wait for the agent or Stop it" : caps.note}
              disabled={pickDisabled}
              onClick={() => {
                setProviderTab(activeProvider);
                setMenu(menu === "picker" ? null : "picker");
              }}
            >
              <span className="cc-pick-name">{pickNameText}</span>
              <span className="cc-pick-effort">{pickEffortText}</span>
              <Icon name="chevron" size={12} />
            </button>
            <ComposerPrimitive.Cancel type="button" className="cc-send stop" aria-label={conv?.stopping ? "Stopping" : "Stop"} title={conv?.stopping ? "Stopping the agent" : "Stop"} hidden={!mine} disabled={conv?.stopping}>
              <Icon name="stop" />
            </ComposerPrimitive.Cancel>
            <button
              type="button"
              className="go cc-send"
              aria-label="Send"
              title="Send (Enter)"
              disabled={scopeBusy || posting || !isReady || uploading || !(draftText.trim() || addedComments.length || imageCount)}
              onClick={submit}
            >
              <Icon name="up" />
            </button>
          </div>

          <div ref={pickerRef} className="cc-menu cc-pmenu" role="dialog" aria-label="Agent settings" hidden={menu !== "picker" || pickDisabled}>
            <div className="cc-picker-head">
              <div role="tablist" aria-label="Provider">
                {providers.map((p, i) => (
                  <button
                    type="button"
                    key={p.id}
                    role="tab"
                    aria-selected={tab === p}
                    aria-controls="cc-models"
                    tabIndex={tab === p ? 0 : -1}
                    onClick={() => setProviderTab(p.id)}
                    onKeyDown={(e) => {
                      const n = providers.length;
                      const index = { ArrowLeft: (i + n - 1) % n, ArrowRight: (i + 1) % n, Home: 0, End: n - 1 }[e.key];
                      if (index === undefined) return;
                      e.preventDefault();
                      setProviderTab(providers[index].id);
                    }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="cc-icon"
                aria-label={refreshingProviders ? "Refreshing…" : "Refresh agents and models"}
                title="Refresh agents and models"
                disabled={refreshingProviders}
                onClick={() => refreshProviders(true)}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M20 5v6h-6M4 19v-6h6M20 11a8 8 0 0 0-14-4M4 13a8 8 0 0 0 14 4" />
                </svg>
              </button>
            </div>
            {tab && (() => {
              const p = tab;
              const c = p.capabilities ?? NONE_CAPS;
              const ok = p.state === "ready";
              const rows: [string, string][] = [
                ["", c.models.length ? c.defaultLabel : c.defaultLabel + " (models not listed)"],
                ...c.models.map((m): [string, string] => [m.id, m.label]),
              ];
              if (activeProvider === p.id && curSettings.model && !c.models.some((m) => m.id === curSettings.model)) {
                rows.push([curSettings.model, curSettings.model + " (not offered now)"]);
              }
              return (
                <div key={p.id} id="cc-models" role="tabpanel" aria-label={p.label}>
                  {ok && conv && p.id !== activeProvider && (
                    <div className="cc-hint">Choosing a model starts a new chat with {p.label}.</div>
                  )}
                  {!ok && (
                    <div className="cc-hint">
                      <span>{p.message || PROV_STATE[p.state] || "unavailable"}</span>
                      {p.state !== "login" && <span> Then use Refresh above.</span>}
                      {p.state === "login" && p.canLogin && (
                        <button
                          type="button"
                          className="cc-login-btn"
                          disabled={signingIn !== null}
                          onClick={() => signInProvider(p.id, p.label)}
                        >
                          {signingIn === p.id ? "Signing in…" : "Sign in"}
                        </button>
                      )}
                    </div>
                  )}
                  {rows.map(([id, label]) => {
                    const on = activeProvider === p.id && (curSettings.model ?? "") === id;
                    return (
                      <button
                        key={p.id + ":" + id}
                        type="button"
                        className={`cc-opt${on ? " on" : ""}`}
                        aria-pressed={on}
                        disabled={!ok}
                        onClick={() => {
                          setMenu(null);
                          pickBtnRef.current?.focus();
                          chooseModel(p.id, id);
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              );
            })()}
            {tab === providerObj && isReady && (() => {
              const efforts = effortsFor(caps, curSettings.model);
              if (!efforts.length) {
                return (
                  <div className="cc-hint">
                    Effort follows the model default.
                  </div>
                );
              }
              return (
                <div className="cc-efforts" role="group" aria-label="Reasoning effort">
                  <div className="cc-grp">Effort</div>
                  {["", ...efforts].map((e) => {
                    const on = (curSettings.effort ?? "") === e;
                    return (
                      <button
                        key={e || "__default"}
                        type="button"
                        aria-pressed={on}
                        className={on ? "on" : undefined}
                        onClick={() => {
                          setMenu(null);
                          pickBtnRef.current?.focus();
                          chooseSetting({ effort: e || null });
                        }}
                      >
                        {e ? cap(e) : "Default"}
                      </button>
                    );
                  })}
                  {curSettings.effort && !efforts.includes(curSettings.effort) && (
                    <span className="cc-hint">{cap(curSettings.effort)} (not supported)</span>
                  )}
                </div>
              );
            })()}
          </div>

          <div
            id="cc-slash"
            ref={smenuRef}
            className="cc-menu cc-smenu"
            hidden={!slashRows.length}
            role="listbox"
            aria-label="Commands and skills"
          >
            {slashRows.map((c, k) => (
              <button
                key={c.name}
                id={"cc-cmd-" + k}
                type="button"
                className={`cc-opt cc-cmd${k === safeSlashAt ? " on" : ""}`}
                role="option"
                aria-selected={k === safeSlashAt}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => chooseSlash(c)}
              >
                <span className="cc-cmd-top">
                  <b>/{c.name}</b>
                  {c.hint && <i>{c.hint}</i>}
                  {c.local && <em>built-in</em>}
                </span>
                {c.description && <small>{c.description}</small>}
              </button>
            ))}
          </div>
        </ComposerPrimitive.Root>
        {closeBeside && !minimized && onMinimize && (
          <button
            type="button"
            className="cc-close"
            aria-controls="lside"
            aria-label="Close chat"
            title="Close chat"
            onClick={() => {
              setMenu(null);
              boxRef.current?.blur();
              onMinimize();
            }}
          >
            <Icon name="x" />
          </button>
        )}
        </div>
      </div>
    </AssistantRuntimeProvider>
  );
}
