import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Change } from "../src/edit";
import type { Compatible } from "../src/design-review";
import type { ApplyPlan, LiveReviewState, ReviewAction, ReviewCategory, ReviewFinding, ReviewFrame, ReviewPreview, ReviewSession, ReviewVersion } from "../src/review-contract";
import { DEFAULT_ALTERNATIVES, findingPending, MAX_ALTERNATIVES, previewPending, REVIEW_CATEGORIES } from "../src/review-contract";
import { MAX_NOTES, noteOnNode, noteOnPage, noteTiers } from "../src/review-notes";
import { reviewNodes, type ReviewPick } from "../src/review-dom";
/** localStorage, so reopening the app finds the review the daemon saved. */
import { lsGet, lsSet, type CommentItem } from "./lib";

export type ReviewFocus = {
  frameId: string; page?: string; elementId?: string; elementIds?: string[]; componentSource?: { file: string; cdId: string };
  changes?: Change[]; preview?: ReviewPreview; original: boolean; turn: number;
  /**
   * Screenshot of the verified generated copy that shows this finding, shown over the frame unless `original`.
   * Generated code runs only in cdesign's isolated capture browser, never in the viewer.
   */
  variantImage?: string;
  /** Live, responsive version of that copy, preferred over the screenshot wherever its origin is reachable. */
  variantLive?: string;
  /**
   * State of this finding's generated preview copy, if it has one. While it is pending or after it failed,
   * a missing live element says nothing about the design, so views do not report it as gone.
   */
  generated?: "queued" | "running" | "ready" | "failed";
  /** The view reports whether the inline preview could be shown on the live page. */
  onInline?: (applied: boolean) => void;
};

/**
 * Whether a view may say the reviewed element is gone: only once the frame's page has fully rendered and
 * the finding has no generated preview (pending, failed or ready), whose state the stepper reports itself.
 */
export const reportMissingElement = (focus: ReviewFocus, ids: string[], rendered: boolean) => rendered && ids.length > 0 && !focus.generated && !focus.variantImage;

/** The live copy's own origin, or null where `*.localhost` does not resolve to this daemon (tunnel visitors). */
export function livePreviewURL(key: string, page = "") {
  const host = location.hostname;
  const project = host.endsWith(".localhost") ? host.slice(0, -".localhost".length)
    : host === "localhost" || host === "127.0.0.1" ? new URL(location.href).searchParams.get("project") : null;
  if (!project) return null;
  const hash = page.split("#").slice(1).join("#");
  return `${location.protocol}//rp-${key}.${project}.localhost:${location.port}/${hash ? "?h=" + encodeURIComponent(hash) : ""}`;
}

/** Whether a frame showing `page` is covered by the focused copy. Live code adapts, so every size of the page shows it. */
export const showsVariant = (focus: ReviewFocus, frameId: string, page: string) =>
  !!focus.variantImage && (focus.frameId === frameId || (!!focus.variantLive && page === focus.page));

export function ReviewVariant({ focus, className, title }: { focus: ReviewFocus; className: string; title: string }) {
  const url = focus.variantLive ? livePreviewURL(focus.variantLive, focus.page) : null;
  return (
    <div className={className} hidden={focus.original}>
      {url ? <iframe key={url} data-review-live src={url} sandbox="allow-scripts allow-same-origin" title={title} />
        : <img src={`/__cd/chat/image/${focus.variantImage}`} alt={title} draggable={false} />}
    </div>
  );
}

export const reviewTargetIds = (focus: ReviewFocus): string[] =>
  focus.elementIds?.length ? focus.elementIds : focus.elementId ? [focus.elementId] : [];

/** Match all live DOM elements targeted by a review finding in a document (either every instance of a component tag or explicit node IDs). */
export function matchReviewElements(doc: Document, focus: ReviewFocus, primaryFrame: boolean): HTMLElement[] {
  if (focus.componentSource) {
    const { file, cdId } = focus.componentSource;
    const matched = Array.from(doc.querySelectorAll("[data-cd-file][data-cd-id]")).filter(
      (el): el is HTMLElement => "style" in el && el.getAttribute("data-cd-file") === file && el.getAttribute("data-cd-id") === cdId,
    );
    if (matched.length || !primaryFrame) return matched;
  }
  if (!primaryFrame) return [];
  const ids = reviewTargetIds(focus);
  if (!ids.length) return [];
  const byId = new Map(reviewNodes(doc).map(({ node, element }) => [node.id, element]));
  return ids.map((id) => byId.get(id)).filter((el): el is HTMLElement => !!el && "style" in el);
}

export function showProposal(el: HTMLElement, focus: ReviewFocus, allowText = true) {
  if (focus.original) return;
  const entries: [string, string][] = [];
  if (focus.preview?.styles) {
    for (const [prop, value] of Object.entries(focus.preview.styles)) entries.push([prop, value]);
  }
  if (focus.changes?.length) {
    for (const { prop, value } of focus.changes) entries.push([prop, value]);
  }
  const replaceText = allowText && focus.preview?.text !== undefined && el.childElementCount === 0;
  if (!entries.length && !replaceText) return;
  const seen = new Set<string>();
  const previous: { prop: string; value: string; priority: string }[] = [];
  for (const [prop] of entries) {
    if (seen.has(prop)) continue;
    seen.add(prop);
    previous.push({ prop, value: el.style.getPropertyValue(prop), priority: el.style.getPropertyPriority(prop) });
  }
  const prevText = replaceText ? el.textContent : null;
  let applied = 0;
  for (const [prop, value] of entries) {
    if (el.ownerDocument.defaultView?.CSS.supports(prop, value)) { el.style.setProperty(prop, value, "important"); applied++; }
  }
  if (replaceText && focus.preview?.text !== undefined) { el.textContent = focus.preview.text; applied++; }
  // Nothing visible changed: the caller falls back to a generated preview.
  if (!applied) return;
  return () => {
    previous.forEach(({ prop, value, priority }) => {
      if (value) el.style.setProperty(prop, value, priority);
      else el.style.removeProperty(prop);
    });
    if (replaceText && prevText !== null) el.textContent = prevText;
  };
}

export function showProposals(elements: HTMLElement[], focus: ReviewFocus) {
  const allowText = elements.length === 1;
  const restores = elements.map((el) => showProposal(el, focus, allowText)).filter((fn): fn is () => void => !!fn);
  if (!restores.length) return;
  return () => { for (const fn of restores) fn(); };
}

export async function reviewAPI(path = "", body?: unknown) {
  const response = await fetch("/__cd/design-review" + path, body === undefined ? undefined : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error ?? "The review request failed."), { status: response.status });
  return data;
}

export type NoteFrame = { id: string; page: string; doc: Document | null };

/** Draft comments this scope can review, and how many of its screens they are on. */
function scopeNotes(comments: CommentItem[], frames: NoteFrame[], scope: string) {
  const loaded = frames.map((f) => ({ ...f, nodes: f.doc?.querySelector("[data-cd-id]") ? reviewNodes(f.doc).map(({ node }) => node) : null }));
  const on = new Set<string>();
  const ids: string[] = [];
  for (const note of comments) {
    if (note.status !== "draft" || (note.claim && note.claim !== scope) || ids.length === MAX_NOTES) continue;
    // The same nearest-first tiers the review captures; without a loaded document only the saved page says where a note belongs.
    const found = noteTiers(note, loaded).map((tier, i) => tier.filter((f) => f.nodes
      ? f.nodes.some((n) => noteOnNode(note, n)) : i === 0 && !!note.page && noteOnPage(note, f.page))).find((tier) => tier.length) ?? [];
    if (!found.length) continue;
    ids.push(note.id);
    for (const f of found) on.add(f.id);
  }
  return { ids, frames: on.size };
}

type ReviewProps = {
  comments: CommentItem[];
  getNoteFrames?: () => NoteFrame[];
  visible: boolean;
  scopeKey: string;
  scopeTitle: string;
  flowId?: string;
  page?: string;
  frameCount: number;
  flowFrames?: { id: string; title?: string; page: string }[];
  getFrameStates?: () => LiveReviewState[];
  getViewport?: () => { w: number; h: number };
  theme: string;
  picks: ReviewPick[];
  clearPicks: () => void;
  agent: { id: string; model?: string | null; effort?: string | null };
  onFocus: (focus: ReviewFocus | null) => void;
  onActive: (active: boolean) => void;
  onNewFrames: (picks: ReviewPick[]) => void;
  getIntent?: () => string;
  /** The chat's suggestion slot: without a review open, the review actions render there as pills after the last message. */
  suggestSlot?: HTMLElement | null;
  onMinimize?: () => void;
};

const titleOf = (f: ReviewFrame) => f.title || f.page.split("/").at(-1)?.replace(/\.(html|tsx)/, "") || f.id;

/** Silence after which a running review is flagged as possibly stuck. */
const STALL_MS = 60_000;
const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

function ReviewActivity({ session, offline }: { session: ReviewSession; offline: boolean }) {
  const progress = session.progress;
  if (!progress) return null;
  const reviewing = session.status === "reviewing";
  const stalled = reviewing && progress.quietMs >= STALL_MS;
  const name = (id: string) => { const f = session.frames.find((x) => x.id === id); return f ? titleOf(f) : id; };
  return <div className={`review-activity${offline || stalled ? " is-stalled" : ""}`}>
    <p role="status">
      {offline ? "Lost contact with cdesign. This status is out of date."
        : stalled ? `Possibly stuck: nothing from the agent for ${clock(progress.quietMs)}.`
        : reviewing ? "Agent is working." : "Preparing screenshots."}
    </p>
    <small>
      {clock(progress.elapsedMs)} elapsed
      {reviewing && !stalled && ` · last signal ${Math.floor(progress.quietMs / 1000)}s ago`}
      {progress.batches > 1 && ` · part ${progress.batch} of ${progress.batches}`}
    </small>
    {!!progress.frameIds.length && <small>Looking at: {progress.frameIds.map(name).join(", ")}</small>}
    {!!progress.notes.length && <ul>
      {progress.notes.map((n, i) => <li key={i}><b>{name(n.frameId)}{n.target && ` · ${n.target}`}</b> {n.text}</li>)}
    </ul>}
  </div>;
}

const PINNED_ACTIONS = new Set(["duplicate", "takes"]);
const primaryActions = (all: ReviewAction[], rankedList: ReviewAction[]) => {
  const pinned = all.filter((a) => PINNED_ACTIONS.has(a.actionId));
  const extra = rankedList.filter((a) => !PINNED_ACTIONS.has(a.actionId));
  const rest = all.filter((a) => !PINNED_ACTIONS.has(a.actionId) && !extra.some((e) => e.actionId === a.actionId && e.targetId === a.targetId));
  return [...pinned, ...[...extra, ...rest].slice(0, Math.max(0, 3 - pinned.length))];
};

export function Review({ comments, getNoteFrames, visible, scopeKey, scopeTitle, flowId, page, frameCount, flowFrames, getFrameStates, getViewport, theme, picks, clearPicks, agent, onFocus, onActive, onNewFrames, getIntent, suggestSlot, onMinimize }: ReviewProps) {
  const [intensity, setIntensity] = useState("improve");
  const [exploration, setExploration] = useState("mixed");
  const [category, setCategory] = useState<ReviewCategory | "">("");
  const [frameSubset, setFrameSubset] = useState<Set<string> | null>(null);
  const [retryingCaptures, setRetryingCaptures] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const storage = "cd-review:" + scopeKey;
  const [id, setId] = useState(() => lsGet(storage) || "");
  const [index, setIndex] = useState(() => Number(lsGet(storage + ":index")) || 0);
  const [started, setStarted] = useState(() => lsGet(storage + ":started") === "1");
  const [session, setSession] = useState<ReviewSession | null>(null);
  const [offline, setOffline] = useState(false);
  const failedReads = useRef(0);
  const [starting, setStarting] = useState(false);
  const actionRunning = useRef(false);
  const [sending, setSending] = useState(false);
  const [feedbackText, setFeedbackText] = useState("");
  const [original, setOriginal] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [clipboardFallback, setClipboardFallback] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [applyPlan, setApplyPlan] = useState<ApplyPlan | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareZoom, setCompareZoom] = useState(100);
  const syncScrollLock = useRef(false);
  const origPaneRef = useRef<HTMLDivElement>(null);
  const varPaneRef = useRef<HTMLDivElement>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [copied, setCopied] = useState(false);
  const [focusTurn, setFocusTurn] = useState(0);
  const [suggestions, setSuggestions] = useState<{ key: string; pickKey: string; actions: ReviewAction[]; ranked: ReviewAction[] } | null>(null);
  const [frameStateKey, setFrameStateKey] = useState(() => JSON.stringify(getFrameStates?.() ?? []));
  const [changeVersion, setChangeVersion] = useState("");
  const [match, setMatch] = useState<{ matchId: string; matches: Compatible[]; correction: string } | null>(null);
  const [selectedMatches, setSelectedMatches] = useState<number[]>([]);
  const sequence = useRef(0);
  /** A version being looked at, not yet the finding's proposal. */
  const [viewed, setViewed] = useState<string | null>(null);
  const [versionCount, setVersionCount] = useState(() => Math.min(MAX_ALTERNATIVES, Math.max(1, Number(lsGet("cd-review-versions")) || DEFAULT_ALTERNATIVES)));
  const [notes, setNotes] = useState<{ ids: string[]; frames: number }>({ ids: [], frames: 0 });
  const dismissKey = "cd-notes-dismissed:" + scopeKey;
  const [dismissedNotes, setDismissedNotes] = useState(() => lsGet(dismissKey) || "");
  const safeIndex = session ? Math.min(index, Math.max(0, session.findings.length - 1)) : 0;
  const finding = session?.findings[safeIndex];
  const frame = session?.frames.find((f) => f.id === finding?.frameId);
  const viewedVersion = finding?.versions?.find((v) => v.id === viewed && v.id !== finding.activeVersion && v.status === "ready");
  /** What the board shows: the finding, or the version being looked at. */
  const shown: ReviewFinding | undefined = finding && viewedVersion ? { ...finding, ...viewedVersion, id: finding.id, decision: finding.decision } : finding;
  const inStepper = !!(match || (session && started && session.status === "complete" && finding));
  const live = visible && inStepper && !!finding && session?.status === "complete";
  const runningNow = session?.status === "capturing" || session?.status === "reviewing";
  // Generated previews and revisions continue in the background. Polling also keeps the review active on the server.
  const pendingWork = !!session?.findings.some(findingPending);

  useEffect(() => {
    if (!id || (!visible && !runningNow && !pendingWork)) return;
    let current = true;
    let request = false;
    const read = async () => {
      if (request) return;
      request = true;
      const version = sequence.current;
      try {
        const next: ReviewSession = await reviewAPI("/" + id);
        failedReads.current = 0;
        if (current) setOffline(false);
        if (current && version === sequence.current) setSession((prev) => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
      } catch (e) {
        // A few misses in a row, so one aborted request does not raise the alarm.
        if (current && (e as { status?: number }).status !== 404 && ++failedReads.current >= 4) setOffline(true);
        // Only a review the server no longer has is forgotten. A failed or aborted request (a page reload) keeps the stored id.
        if (current && version === sequence.current && (e as { status?: number }).status === 404) { setError((e as Error).message); setSession(null); setId(""); lsSet(storage, ""); }
      } finally { request = false; }
    };
    void read();
    const timer = setInterval(read, 750);
    return () => { current = false; clearInterval(timer); };
  }, [id, runningNow, pendingWork, storage, visible]);

  const activeOptions = !!(visible && flowId && picks.length && !session && !match);
  const pickKey = JSON.stringify(picks);
  const suggestionKey = JSON.stringify([pickKey, frameStateKey, agent, changeVersion]);
  const currentSuggestions = activeOptions && suggestions?.key === suggestionKey ? suggestions : null;
  // Instant baseline suggestions in flow mode so "Duplicate and improve" and "5 takes" appear with zero delay while /options loads.
  const optimisticActions: ReviewAction[] = (() => {
    if (!activeOptions) return [];
    const frameIds = [...new Set(picks.map((p) => p.frameId))];
    if (!frameIds.length) return [];
    const targetId = frameIds[0];
    const name = picks.length === 1 && !picks[0].elementId ? picks[0].label : frameIds.length === 1 ? picks[0].label : `${frameIds.length} frames`;
    const out: ReviewAction[] = [{ actionId: "duplicate", targetId, label: `Duplicate and improve ${name}` }];
    if (frameIds.length === 1) out.push({ actionId: "takes", targetId, label: `5 takes on ${name}` });
    return out;
  })();
  const displayedSuggestions = currentSuggestions ?? (activeOptions && suggestions?.pickKey === pickKey ? suggestions : null);
  const actions = displayedSuggestions?.actions ?? optimisticActions;
  const ranked = displayedSuggestions ? primaryActions(displayedSuggestions.actions, displayedSuggestions.ranked) : optimisticActions;
  useEffect(() => {
    if (!activeOptions) return;
    // Sample only while suggestions are visible. Prototypes can use History API changes without emitting hashchange.
    const sync = () => setFrameStateKey(JSON.stringify(getFrameStates?.() ?? []));
    sync();
    const timer = setInterval(sync, 200);
    return () => clearInterval(timer);
  }, [activeOptions, getFrameStates]);

  useEffect(() => {
    if (!activeOptions) { setSuggestions(null); return; }
    let current = true;
    const sync = () => void reviewAPI().then(({ change }) => { if (current) setChangeVersion(change); }).catch(() => {});
    sync();
    const timer = setInterval(sync, 2000);
    return () => { current = false; clearInterval(timer); };
  }, [activeOptions]);

  useEffect(() => {
    if (!activeOptions || !frameStateKey) return;
    let current = true;
    const currentSnapshot = () => current && JSON.stringify(getFrameStates?.() ?? []) === frameStateKey;
    const query = { picks: JSON.parse(pickKey), agent, intent: getIntent?.(), liveStates: JSON.parse(frameStateKey) };
    void reviewAPI(`/${flowId}/options`, query).then(({ actions: choices }: { actions: ReviewAction[] }) => {
      if (!currentSnapshot()) return;
      setSuggestions({ key: suggestionKey, pickKey, actions: choices, ranked: primaryActions(choices, choices) });
      if (choices.length > 3) void reviewAPI(`/${flowId}/rank`, query).then(({ actions }) => {
        if (currentSnapshot()) setSuggestions((prev) =>
          prev?.key === suggestionKey ? { ...prev, ranked: primaryActions(prev.actions, actions) } : prev);
      }).catch(() => {});
    }).catch(() => {});
    return () => { current = false; };
  }, [activeOptions, pickKey, agent, flowId, getIntent, frameStateKey, getFrameStates, suggestionKey]);

  async function runAction(action: ReviewAction) {
    if (actionRunning.current) return;
    const liveStates = getFrameStates?.() ?? [];
    const current = JSON.stringify(liveStates);
    if ((!currentSuggestions && !PINNED_ACTIONS.has(action.actionId)) || current !== frameStateKey) {
      setFrameStateKey(current);
      return;
    }
    actionRunning.current = true;
    setStarting(true);
    setError("");
    try {
      const result = await reviewAPI(`/${flowId}/action`, { ...action, picks, agent, theme, liveStates, intent: getIntent?.(),
        generate: true, mode: action.actionId === "takes" ? exploration : intensity });
      if (result.added) onNewFrames(result.added);
      if (result.review) openReview(result.review);
      if (result.conversationId) {
        dispatchEvent(new CustomEvent("cd-open-chat", { detail: result.conversationId }));
        setNotice("Follow progress in Chat. Verified designs will appear on the board.");
      }
      if (result.focus) onFocus({ frameId: result.focus, page: result.focusPage, original: true, turn: Date.now() });
      if (result.matches) { setMatch(result); setSelectedMatches(result.matches.map((_: Compatible, i: number) => i)); }
    } catch (e) { setError((e as Error).message); }
    finally { actionRunning.current = false; setStarting(false); }
  }

  /**
   * Inline previews the page cannot show fall back to a generated copy, once per review, finding and revision.
   * A request that fails is shown on that finding and can be retried. Answers for another review are ignored.
   */
  const inlineReported = useRef(new Set<string>());
  const [inlineFailure, setInlineFailure] = useState<{ key: string; error: string } | null>(null);
  const currentId = useRef(id);
  currentId.current = id;
  const reportInline = useRef<(applied: boolean) => void>(() => {});
  reportInline.current = (applied) => {
    if (applied || !id || !finding) return;
    if (viewedVersion) {
      const key = `${id}:${finding.id}:${viewedVersion.id}`;
      if (viewedVersion.generated || inlineReported.current.has(key)) return;
      inlineReported.current.add(key);
      void update("alternatives", { findingId: finding.id, revision: finding.revision, retry: viewedVersion.id });
      return;
    }
    if (finding.generated?.revision === finding.revision) return;
    const key = `${id}:${finding.id}:${finding.revision}`;
    if (inlineReported.current.has(key)) return;
    inlineReported.current.add(key);
    const reviewId = id, version = sequence.current;
    const mine = () => currentId.current === reviewId && sequence.current === version;
    void reviewAPI(`/${reviewId}/preview`, { findingId: finding.id, revision: finding.revision, reason: "inline" })
      .then((next: ReviewSession) => { if (mine()) { setInlineFailure((x) => x?.key === key ? null : x); setSession(next); } })
      .catch((e) => {
        inlineReported.current.delete(key);
        if (mine()) setInlineFailure({ key, error: `Could not queue a generated preview: ${(e as Error).message}` });
      });
  };
  const onInline = useCallback((applied: boolean) => reportInline.current(applied), []);

  async function applyMatches() {
    if (!match || !selectedMatches.length) return;
    setSending(true);
    setError("");
    try {
      const { applied } = await reviewAPI(`/${match.matchId}/cross-apply`, { targets: selectedMatches.map((i) => match.matches[i]), liveStates: getFrameStates?.() });
      setMatch(null);
      setNotice(`Applied to ${applied} confirmed ${applied === 1 ? "call site" : "call sites"}.`);
    } catch (e) { setError((e as Error).message); }
    finally { setSending(false); }
  }

  useEffect(() => {
    if (!inStepper && session && suggestSlot) {
      requestAnimationFrame(() => suggestSlot.scrollIntoView({ block: "end", behavior: "instant" }));
    }
  }, [inStepper, session?.status, session?.findings.length, session?.progress?.notes.length, suggestSlot]);

  const hasPreview = !!(shown?.operation?.changes?.length || (shown?.preview?.styles && Object.keys(shown.preview.styles).length) || shown?.preview?.text !== undefined);
  // A version that is not selected keeps the revision it was written for.
  const generated = viewedVersion || shown?.generated?.revision === finding?.revision ? shown?.generated : undefined;
  const variantImage = generated?.status === "ready" && finding?.decision !== "applied" ? generated.image : undefined;
  // A verified generated copy replaces an inline simulation that could not be shown.
  const inline = hasPreview && finding?.decision !== "applied" && !variantImage;
  const variantLive = variantImage ? generated?.live : undefined;
  const canPreview = inline || !!variantImage;
  const changes = inline ? shown?.operation?.changes : undefined;
  const preview = inline ? shown?.preview : undefined;
  useEffect(() => {
    onActive(live);
    return () => onActive(false);
  }, [live, onActive]);
  useEffect(() => {
    onFocus(live && finding && shown ? { frameId: finding.frameId, page: frame?.page, elementId: shown.elementId, elementIds: shown.elementIds, componentSource: shown.componentSource,
      changes, preview, original, turn: focusTurn, variantImage, variantLive, generated: generated?.status, onInline: inline ? onInline : undefined } : null);
    return () => onFocus(null);
  }, [live, finding?.id, viewedVersion?.id, shown?.elementId, shown?.elementIds, shown?.componentSource, finding?.frameId, frame?.page, changes, preview, original, focusTurn, variantImage, variantLive, generated?.status, inline, onInline, onFocus]);

  async function start(noteIds?: string[]) {
    setError("");
    setNotice("");
    setStarting(true);
    sequence.current++;
    try {
      const subsetIds = !noteIds && !picks.length && flowFrames?.length && frameSubset && frameSubset.size > 0 && frameSubset.size < flowFrames.length
        ? flowFrames.filter((f) => frameSubset.has(f.id)).map((f) => f.id)
        : undefined;
      const next: ReviewSession = await reviewAPI("", { flowId, page, ...getViewport?.(), theme, agent, brief: getIntent?.(), liveStates: getFrameStates?.(),
        ...(category ? { category } : {}),
        ...(subsetIds?.length ? { frameIds: subsetIds } : {}),
        ...(noteIds ? { intent: "notes", notes: noteIds } : { picks }) });
      openReview(next);
    } catch (e) { setError((e as Error).message); }
    finally { setStarting(false); }
  }

  async function cancelRunning() {
    if (!id) return;
    try {
      const next: ReviewSession = await reviewAPI(`/${id}/close`, {});
      setSession(next);
      setNotice("Review canceled. Completed work was kept.");
    } catch (e) { setError((e as Error).message); }
  }

  async function retryFailedCaptures() {
    if (!id || retryingCaptures) return;
    setRetryingCaptures(true);
    setError("");
    try {
      const next: ReviewSession = await reviewAPI(`/${id}/retry-captures`, {});
      setSession(next);
      setNotice("Retried failed frame captures.");
    } catch (e) { setError((e as Error).message); }
    finally { setRetryingCaptures(false); }
  }

  function openReview(next: ReviewSession) {
    setSession(next);
    setId(next.id);
    setStarted(false);
    lsSet(storage + ":started", "");
    go(0);
    lsSet(storage, next.id);
  }

  function startStepping() {
    setStarted(true);
    lsSet(storage + ":started", "1");
    setFocusTurn((n) => n + 1);
  }

  function exitStepping() {
    if (match) { setMatch(null); return; }
    setStarted(false);
    lsSet(storage + ":started", "");
  }

  function dismissReview() {
    // Stop queued previews for this review. Generated copies already on a board stay there.
    if (id) void reviewAPI(`/${id}/close`, {}).catch(() => {});
    sequence.current++;
    setSession(null);
    setMatch(null);
    setId("");
    setStarted(false);
    lsSet(storage, "");
    lsSet(storage + ":started", "");
    setError("");
    setNotice("");
    setFeedbackText("");
  }

  function go(next: number) {
    setViewed(null);
    setIndex(next);
    lsSet(storage + ":index", String(next));
    setConfirming(false);
    setClipboardFallback("");
    // Each finding opens on its preview. Original stays chosen until the user switches back or moves on.
    setOriginal(false);
    held.current = null;
    setFeedbackText("");
    setFocusTurn((n) => n + 1);
  }

  const busyRef = useRef(false);
  async function update(action: string, body: unknown): Promise<ReviewSession | null> {
    if (busyRef.current) return null;
    busyRef.current = true;
    setError("");
    setNotice("");
    setSending(true);
    const version = ++sequence.current;
    try {
      const next: ReviewSession = await reviewAPI(`/${id}/${action}`, body);
      if (version !== sequence.current) return null;
      setSession(next);
      if (action === "refine") setFeedbackText("");
      setConfirming(false);
      return next;
    } catch (e) {
      if (version === sequence.current) setError((e as Error).message);
      return null;
    } finally { busyRef.current = false; setSending(false); }
  }

  const selectVersion = async (versionId: string) => {
    if (!finding) return null;
    const next = await update("select", { findingId: finding.id, revision: finding.revision, versionId });
    if (next) setViewed(null);
    return next;
  };

  const skip = () => {
    const all = session?.findings ?? [];
    for (let step = 1; step < all.length; step++) {
      const i = (index + step) % all.length;
      if (!all[i].refining && !all[i].decision) return go(i);
    }
  };

  const decide = async (decision: "accepted" | "dismissed" | "pending") => {
    if (!finding || finding.refining || finding.decision === "applied") return;
    let revision = finding.revision;
    // Accepting while looking at another version accepts that one.
    if (decision === "accepted" && viewedVersion) {
      const chosen = (await selectVersion(viewedVersion.id))?.findings.find((f) => f.id === finding.id);
      if (!chosen) return;
      revision = chosen.revision;
    }
    const next = await update("decide", { findingId: finding.id, revision, decision });
    if (!next || decision === "pending") return;
    const isPending = (f: ReviewSession["findings"][number]) => !f.refining && !f.decision;
    const after = next.findings.findIndex((f, i) => i > index && isPending(f));
    const before = after === -1 ? next.findings.findIndex((f, i) => i < index && isPending(f)) : -1;
    const target = after !== -1 ? after : before;
    if (target !== -1) go(target);
    else if (next.findings.every((f) => !isPending(f))) {
      setStarted(false);
      lsSet(storage + ":started", "");
    }
  };

  /** The persistent choice before a momentary O hold; null while O is not held. */
  const held = useRef<boolean | null>(null);
  const originalRef = useRef(original);
  originalRef.current = original;
  const keyRef = useRef({ canPreview: false, skip: () => {}, decide: (_d: "accepted" | "dismissed") => {}, exitStepping: () => {}, go: (_i: number) => {}, safeIndex: 0, total: 0 });
  keyRef.current = { canPreview, skip, decide, exitStepping, go, safeIndex, total: session?.findings.length ?? 0 };
  useEffect(() => {
    if (!live) return;
    const down = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || document.querySelector("dialog[open],.sv-overlay")) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("textarea,input,select,[contenteditable]"))) return;
      const cur = keyRef.current;
      const key = e.key.toLowerCase();
      if (key === "o" && cur.canPreview) {
        if (!e.repeat) { held.current = originalRef.current; setOriginal(true); }
      }
      else if (key === "escape" && !e.repeat) cur.exitStepping();
      else if (key === "enter" && !(target instanceof Element && target.closest("button,a,[role=button]")) && !e.repeat) cur.decide("accepted");
      else if ((key === "r" || key === "d") && !e.repeat) cur.decide("dismissed");
      else if (key === "s" && !e.repeat) cur.skip();
      else if (e.key === "ArrowLeft" && cur.safeIndex > 0 && !e.repeat) cur.go(cur.safeIndex - 1);
      else if (e.key === "ArrowRight" && cur.safeIndex + 1 < cur.total && !e.repeat) cur.go(cur.safeIndex + 1);
      else return;
      e.preventDefault();
    };
    const up = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "o" || held.current === null) return;
      setOriginal(held.current);
      held.current = null;
    };
    const release = () => { if (document.activeElement?.hasAttribute("data-review-live")) return; if (held.current !== null) { setOriginal(held.current); held.current = null; } };
    /** O pressed inside a live preview, which has the focus and an origin of its own. */
    const relayed = (e: MessageEvent) => {
      if (!/^https?:\/\/rp-[a-f0-9]{20}\./.test(e.origin) || e.data?.cd !== "preview-key") return;
      const init = { key: "o", repeat: !!e.data.repeat };
      if (e.data.type === "keyup") up(new KeyboardEvent("keyup", init));
      else down(new KeyboardEvent("keydown", init));
    };
    addEventListener("message", relayed);
    addEventListener("keydown", down);
    addEventListener("keyup", up);
    addEventListener("blur", release);
    return () => { removeEventListener("message", relayed); removeEventListener("keydown", down); removeEventListener("keyup", up); removeEventListener("blur", release); };
  }, [live]);

  // Which notes this scope could review. Sampled, because frames load after the comments do.
  const notesIdle = visible && !session && !match;
  useEffect(() => {
    if (!notesIdle || !getNoteFrames) { setNotes({ ids: [], frames: 0 }); return; }
    const sync = () => {
      const next = scopeNotes(comments, getNoteFrames(), flowId ?? page ?? "");
      setNotes((prev) => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
    };
    sync();
    if (!comments.some((c) => c.status === "draft")) return;
    const timer = setInterval(sync, 1000);
    return () => clearInterval(timer);
  }, [notesIdle, comments, getNoteFrames, flowId, page]);

  // Frames under review are outlined on the board.
  const reviewingKey = session?.progress?.frameIds.join(" ") ?? "";
  useEffect(() => {
    const marked = reviewingKey.split(" ").filter(Boolean).flatMap((frameId) =>
      Array.from(document.querySelectorAll(`#map [data-frame="${CSS.escape(frameId)}"]`)));
    for (const el of marked) el.setAttribute("data-reviewing", "");
    return () => { for (const el of marked) el.removeAttribute("data-reviewing"); };
  }, [reviewingKey]);

  if (!visible) return null;
  const running = session?.status === "capturing" || session?.status === "reviewing";
  const accepted = session?.findings.filter((f) => !f.refining && (f.decision === "accepted" || f.decision === "applied")) ?? [];
  const dismissed = session?.findings.filter((f) => !f.refining && f.decision === "dismissed") ?? [];
  const pendingCount = session?.findings.filter((f) => !f.refining && !f.decision).length ?? 0;
  const anyRefining = session?.findings.some((f) => f.refining) ?? false;
  const allDecided = !!(session && session.status === "complete" && session.findings.length > 0 && pendingCount === 0 && !anyRefining);
  const applicable = accepted.filter((f) => f.decision === "accepted" && f.operation && !f.refining);
  const applyVersion = applicable.map((f) => [f.id, f.revision]);
  const shared = [...new Set(applicable.flatMap((f) => f.sharedFrames ?? []))];
  const failed = session?.frames.filter((f) => f.error) ?? [];
  const more = actions.filter((a) => !ranked.some((r) => r.actionId === a.actionId && r.targetId === a.targetId));
  const copy = async () => {
    setClipboardFallback("");
    const text = reviewAPI(`/${id}/handoff`).then((j) => j.text as string);
    try {
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })) })]);
      } else {
        await navigator.clipboard.writeText(await text);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      try { setClipboardFallback(await text); }
      catch (e) { setError((e as Error).message); }
    }
  };

  const implementInChat = async () => {
    if (!id || !accepted.length || sending) return;
    setError("");
    setSending(true);
    try {
      const { text, notes: handed } = await reviewAPI(`/${id}/handoff`);
      if (typeof text === "string" && text.trim()) {
        // Closed first, so the chat can take over the notes this review held.
        await reviewAPI(`/${id}/close`, {});
        dispatchEvent(new CustomEvent("cd-send-prompt", { detail: { text, comments: handed } }));
        dismissReview();
      }
    } catch (e) { setError((e as Error).message); }
    finally { setSending(false); }
  };

  if (!inStepper) {
    if (!suggestSlot) return null;
    if (session) {
      if (allDecided) {
        return createPortal(<>
          <div className="review-complete" role="region" aria-label="Review complete">
            <div className="review-complete-top">
              <span className="review-ready-ic is-done" aria-hidden="true">
                <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4.2 9.4 7.5 12.6 13.8 5.6" />
                </svg>
              </span>
              <div className="review-ready-copy">
                <strong>Review complete</strong>
                <span className="review-ready-sub">
                  {accepted.length} accepted · {dismissed.length} rejected ·{" "}
                  <button type="button" className="review-link" onClick={() => { go(0); startStepping(); }}>Reopen</button>
                </span>
              </div>
              <button type="button" className="review-details-btn" aria-expanded={showDetails} onClick={() => setShowDetails((v) => !v)}>
                <span>Details</span>
                <svg className={showDetails ? "open" : undefined} aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4.5 6.5 8 10l3.5-3.5" />
                </svg>
              </button>
            </div>
            {showDetails && <div className="review-complete-details">
              <ul>
                {session.findings.map((f, i) => (
                  <li key={f.id}>
                    <button type="button" className="review-item-row" onClick={() => { go(i); startStepping(); }}>
                      <span className={`review-badge ${f.decision ?? "pending"}`}>{f.decision === "dismissed" ? "×" : "✓"}</span>
                      <span className="review-item-title">{f.correction}</span>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="review-complete-extra">
                {applicable.length > 0 && <button type="button" className="review-ready-dismiss" disabled={sending} onClick={() => shared.length ? setConfirming(true) : void update("apply", { findings: applyVersion })}>Apply to prototype</button>}
                <button type="button" className="review-ready-dismiss" onClick={dismissReview}>Dismiss</button>
              </div>
              {confirming && <div className="review-confirm" role="group" aria-label="Confirm shared source changes">
                <p>Changes will affect shared source used by {session.frames.filter((f) => shared.includes(f.id)).map(titleOf).join(", ")} and any other previews that use it.</p>
                <div className="review-handoff-acts">
                  <button type="button" className="review-ghost" onClick={() => setConfirming(false)}>Cancel</button>
                  <button type="button" className="review-primary" disabled={sending} onClick={() => void update("apply", { confirmShared: true, findings: applyVersion })}>Confirm shared edits</button>
                </div>
              </div>}
            </div>}
            <div className="review-complete-foot">
              <button type="button" className="review-copy-link" disabled={!accepted.length} onClick={copy}>
                {copied ? "Prompt copied!" : "Copy a prompt for your coding agent"}
              </button>
              <button type="button" className="review-implement-btn" disabled={!accepted.length || sending} onClick={() => void implementInChat()}>
                <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />
                </svg>
                <span>Implement</span>
              </button>
            </div>
          </div>
          {clipboardFallback && <label className="review-clipboard">Copy the implementation prompt
            <textarea aria-label="Implementation prompt" readOnly value={clipboardFallback} onFocus={(e) => e.currentTarget.select()} />
          </label>}
          {error && <p role="alert" className="review-error">{error}</p>}
          {notice && <small role="status">{notice}</small>}
        </>, suggestSlot);
      }
      const count = session.findings.length;
      const done = session.status === "complete";
      const failedStatus = session.status === "failed";
      const partial = done && count > 0 && pendingCount < count;
      const subtitle = running
        ? (session.status === "capturing"
          ? `Capturing frames (${session.frames.filter((f) => f.image || f.error).length}/${session.frames.length})…`
          : "Reviewing captured screens…")
        : failedStatus
          ? (session.error || "Review failed.")
          : partial
            ? `${pendingCount} of ${count} left to review`
            : count > 0
              ? `${count} ${count === 1 ? "change" : "changes"} ready`
              : "No actionable changes found";
      const previews = session.findings.filter((f) => f.generated);
      const previewsLeft = previews.filter(previewPending).length;
      const failedFrames = session.frames.filter((f) => f.error || f.captureStatus === "failed");
      return createPortal(<>
        <div className={`review-ready${running ? " is-running" : ""}${failedStatus ? " is-error" : ""}`} role="region" aria-label="Suggested changes">
          <span className="review-ready-ic" aria-hidden="true">
            <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="6.5" y="3.5" width="8.5" height="11" rx="1.8" />
              <path d="M4.2 5.2v7.6M2.2 6.8v4.4" />
            </svg>
          </span>
          <div className="review-ready-copy">
            <strong>Suggested changes</strong>
            <span className="review-ready-sub" role={running ? "status" : failedStatus ? "alert" : undefined}>
              {running && <i className="review-dot" aria-hidden="true" />}
              {subtitle}
            </span>
          </div>
          <div className="review-ready-acts">
            {running && <button type="button" className="review-ready-dismiss" onClick={() => void cancelRunning()}>Cancel</button>}
            {!running && failedFrames.length > 0 && <button type="button" className="review-ready-dismiss" disabled={retryingCaptures} onClick={() => void retryFailedCaptures()}>{retryingCaptures ? "Retrying…" : `Retry failed (${failedFrames.length})`}</button>}
            {!running && <button type="button" className="review-ready-dismiss" onClick={dismissReview}>Dismiss</button>}
            {done && count > 0 && <button type="button" className="review-ready-start" onClick={startStepping}>{partial ? "Resume review" : "Start review"}</button>}
          </div>
        </div>
        {session.stale && <small role="status" className="review-error">Source files changed since capture. Re-run review to refresh stale findings.</small>}
        {failedFrames.length > 0 && (
          <ul className="review-frame-status" aria-label="Frame capture status">
            {failedFrames.map((f) => <li key={f.id}>{f.title || f.page.split("/").pop()}: {f.error || "Capture failed"}</li>)}
          </ul>
        )}
        {running && <ReviewActivity session={session} offline={offline} />}
        {done && previewsLeft > 0 && <small role="status">{offline ? "Lost contact with cdesign." : `Generating previews: ${previews.length - previewsLeft} of ${previews.length} finished…`}</small>}
        {done && session.warnings.length > 0 && <small className="review-error">{session.warnings.length} {session.warnings.length === 1 ? "problem" : "problems"} during the review: {session.warnings.at(-1)}</small>}
        {error && <p role="alert" className="review-error">{error}</p>}
        {notice && <small role="status">{notice}</small>}
      </>, suggestSlot);
    }
    const canReview = flowId ? frameCount > 0 : !!page;
    const signature = [...notes.ids].sort().join(" ");
    const noteWord = notes.ids.length === 1 ? "note" : "notes";
    return createPortal(<>
      {canReview && notes.ids.length > 0 && signature !== dismissedNotes && <div className="review-ready review-notes" role="region" aria-label="Review your notes">
        <div className="review-ready-copy">
          <strong>Turn your {notes.ids.length === 1 ? "note" : `${notes.ids.length} notes`} into a review?</strong>
          <span className="review-ready-sub">We'll propose changes based on your {noteWord}. Accept or reject each one to resolve it.</span>
          <div className="review-ready-acts">
            <button type="button" className="review-ready-start" disabled={starting} onClick={() => void start(notes.ids)}>{starting ? "Starting review…" : "Start a review"}</button>
            <button type="button" className="review-ready-dismiss" onClick={() => { setDismissedNotes(signature); lsSet(dismissKey, signature); }}>Not now</button>
          </div>
          {notes.frames > 0 && <small>On {notes.frames} {notes.frames === 1 ? "frame" : "frames"}</small>}
        </div>
      </div>}
      {canReview ? <div role="list" aria-label="Suggestions" className="review-actions">
        <button type="button" role="listitem" disabled={starting} onClick={() => void start()}>
          {starting ? "Starting review…" : picks.length ? "Review selection" : flowId ? "Review this flow" : "Review this page"}
        </button>
        {flowFrames && flowFrames.length > 0 && !picks.length && <details className="review-setup">
          <summary>Review setup ({frameSubset ? flowFrames.filter((f) => frameSubset.has(f.id)).length : flowFrames.length}/{flowFrames.length} frames{notes.ids.length ? ` · ${notes.ids.length} notes` : ""})</summary>
          <label>Focus category
            <select aria-label="Focus category" value={category} onChange={(e) => setCategory(e.currentTarget.value as ReviewCategory | "")}>
              <option value="">All areas</option>
              {REVIEW_CATEGORIES.map((c) => <option key={c} value={c}>{c[0].toUpperCase() + c.slice(1)}</option>)}
            </select>
          </label>
          <div className="review-frame-picks" role="group" aria-label="Frames to capture">
            {flowFrames.map((f) => {
              const checked = !frameSubset || frameSubset.has(f.id);
              return (
                <label key={f.id}>
                  <input type="checkbox" checked={checked} onChange={() => {
                    setFrameSubset((prev) => {
                      const next = new Set(prev ?? flowFrames.map((x) => x.id));
                      if (next.has(f.id)) { if (next.size > 1) next.delete(f.id); }
                      else next.add(f.id);
                      return next.size === flowFrames.length ? null : next;
                    });
                  }} />
                  <span>{f.title || f.page.split("/").pop()}</span>
                </label>
              );
            })}
          </div>
        </details>}
        {ranked.map((action) => <button type="button" role="listitem" key={action.actionId + action.targetId} disabled={starting} onClick={() => void runAction(action)}>{action.label}</button>)}
        {actions.some(a => a.actionId === "duplicate") && <details className="review-settings">
          <summary>Design options</summary>
          <label>Duplicate and improve
            <select value={intensity} onChange={e => setIntensity(e.target.value)}>
              <option value="polish">Polish</option><option value="improve">Improve</option><option value="reimagine">Reimagine</option>
            </select>
          </label>
          {actions.some(a => a.actionId === "takes") && <label>5 takes
            <select value={exploration} onChange={e => setExploration(e.target.value)}>
              <option value="mixed">Mixed</option><option value="visual">Visual</option><option value="ux">UX</option>
            </select>
          </label>}
          <small>Type a focus or direction in the composer before choosing an action.</small>
        </details>}
        {more.length > 0 && <button type="button" role="listitem" aria-expanded={showMore} onClick={() => setShowMore((v) => !v)}>More…</button>}
        {showMore && more.map((action) => <button type="button" role="listitem" key={action.actionId + action.targetId} disabled={starting} onClick={() => void runAction(action)}>{action.label}</button>)}
      </div> : <small>Add a page to a flow to start reviewing.</small>}
      {error && <p role="alert" className="review-error">{error}</p>}
      {notice && <small role="status">{notice}</small>}
    </>, suggestSlot);
  }

  const exploring = !!finding?.exploring;
  const generate = async () => {
    if (!finding || sending || exploring) return;
    const next = await update("alternatives", { findingId: finding.id, revision: finding.revision, count: versionCount, direction: feedbackText });
    if (next) setFeedbackText("");
  };
  const setCount = (n: number) => { setVersionCount(n); lsSet("cd-review-versions", String(n)); };
  const versions = finding?.decision === "applied" ? undefined : finding?.versions;
  const viewing = viewedVersion?.id ?? finding?.activeVersion;
  const versionName = (v: ReviewVersion) => v.id === "original" ? "Original proposal" : `Version ${versions!.indexOf(v) + (versions![0]?.id === "original" ? 0 : 1)}`;
  const versionKeys = (e: React.KeyboardEvent<HTMLElement>) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step || !versions) return;
    e.preventDefault();
    const at = versions.findIndex((v) => v.id === viewing);
    const next = versions[(at + step + versions.length) % versions.length];
    if (next.status === "ready") setViewed(next.id);
    e.currentTarget.querySelector<HTMLElement>(`[data-version="${next.id}"]`)?.focus();
  };
  const noteText = finding?.noteIds?.flatMap((n) => session?.notes?.find((x) => x.id === n)?.text ?? []) ?? [];
  const shownFrames = finding ? new Set([finding.frameId, ...finding.relatedFrameIds]).size : 0;

  const submitFeedback = () => {
    const text = feedbackText.trim();
    if (!finding || !text || sending || finding.refining || finding.decision === "applied") return;
    void update("refine", { findingId: finding.id, revision: finding.revision, feedback: text });
  };

  return <section className="review-surface has-review" aria-label="Design review">
    <div className="review-shell">
      <div className="review-card review-detail">
        <div className="review-head">
          <div className="review-head-left">
            <span className="review-kicker">{match ? "Compatible call sites" : session?.notes ? "From your notes" : "Suggested changes"}</span>
            {finding && frame && (
              <button type="button" className="review-reference" onClick={() => setFocusTurn((n) => n + 1)} title="Jump to element in preview">
                {titleOf(frame)}{shownFrames > 1 && ` · ${shownFrames} frames`}
              </button>
            )}
          </div>
          <div className="review-head-right">
            {session && !match && <button type="button" className="review-end" onClick={dismissReview}>End review</button>}
            {finding && frame && session && <>
              <span className="review-count" aria-live="polite">{index + 1} of {session.findings.length}</span>
              <button type="button" className="review-ic" disabled={index === 0} aria-label="Previous" title="Previous (←)" onClick={() => go(index - 1)}>
                <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3.5 5.5 8 10 12.5" /></svg>
              </button>
              <button type="button" className="review-ic" disabled={index + 1 >= session.findings.length} aria-label="Next" title="Next (→)" onClick={() => go(index + 1)}>
                <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M6 3.5 10.5 8 6 12.5" /></svg>
              </button>
            </>}
            <button type="button" className="review-ic" disabled={running} aria-label="Close review" title="Close review" onClick={exitStepping}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
            </button>
          </div>
        </div>

        {match && <div className="review-match-list" aria-label="Compatible call sites">
          <h2>{match.correction}</h2>
          <p className="review-desc">Choose which compatible call sites to update.</p>
          {match.matches.map((item, i) => <label className="review-match" key={item.frameId + item.elementId}>
            <input type="checkbox" checked={selectedMatches.includes(i)} onChange={(e) => setSelectedMatches((previous) => e.target.checked ? [...previous, i] : previous.filter((x) => x !== i))} />
            <span>{item.title}<small>{item.callSite}</small></span>
          </label>)}
          <div className="review-foot">
            <span />
            <div className="review-decisions">
              <button type="button" className="review-ghost" disabled={sending} onClick={() => setMatch(null)}>Cancel</button>
              <button type="button" className="review-primary" disabled={sending || !selectedMatches.length} onClick={() => void applyMatches()}>Apply to selected call sites</button>
            </div>
          </div>
        </div>}

        {session && <>
          {running && <div className="review-running" role="status">
            <span className="review-dot" aria-hidden="true" />
            <span>{session.status === "capturing" ? `Capturing frames (${session.frames.filter((f) => f.image || f.error).length}/${session.frames.length})…` : "Reviewing captured screens…"}</span>
          </div>}
          {session.status === "failed" && <p role="alert" className="review-error">{session.error}</p>}
          {session.status === "complete" && !finding && <p role="status" className="review-desc">No actionable findings in the captured screens.</p>}
          {finding && session.findings.length > 1 && <div className="review-dots" aria-hidden="true">
            {session.findings.map((f, i) => <i key={f.id} className={`${i === safeIndex ? "is-current" : ""} ${f.decision ?? ""}`} />)}
          </div>}

          {finding && frame && <>
            {finding.kind && <small className="review-kind">{finding.kind === "experience" ? "Task flow" : finding.kind === "structural" ? "Structure" : "Visual detail"}</small>}
            <h2>{shown!.correction}</h2>
            <p className="review-desc">{shown!.evidence}</p>
            {noteText.map((text, i) => <p className="review-note-quote" key={i}>From your note: “{text}”</p>)}
            {shown!.limitation && <small className="review-limit">{shown!.limitation}</small>}
            <details className="review-more-info">
              <summary>Details</summary>
              <p className="review-impact">{shown!.impact}</p>
              <p>{shown!.verification}</p>
              {!!finding.relatedFrameIds.length && <p>Related frames: {session.frames.filter((f) => finding.relatedFrameIds.includes(f.id)).map(titleOf).join(", ")}</p>}
              {finding.sharedFrames && <p>This change can affect other occurrences of the shared source.</p>}
              {frame.image && <a href={`/__cd/chat/image/${frame.image}`} target="_blank" rel="noreferrer">Captured frame</a>}
            </details>

            {versions && <div className="review-versions">
              <div role="radiogroup" aria-label="Versions" onKeyDown={versionKeys}>
                {versions.map((v) => {
                  const isAccepted = finding.decision === "accepted" && v.id === finding.activeVersion;
                  const genStatus = v.id === finding.activeVersion ? finding.generated?.status : v.generated?.status;
                  const genRetryable = v.id === finding.activeVersion ? finding.generated?.retryable : v.generated?.retryable;
                  const previewLabel = genStatus === "failed" ? (genRetryable === false ? "preview unavailable" : "preview failed")
                    : genStatus === "queued" || genStatus === "running" ? "generating preview"
                      : genStatus === "ready" ? "preview ready" : "";
                  return <button type="button" role="radio" key={v.id} data-version={v.id} data-status={v.status}
                    data-accepted={isAccepted ? "true" : undefined}
                    aria-checked={v.id === viewing} aria-disabled={v.status !== "ready"} tabIndex={v.id === viewing ? 0 : -1}
                    title={[v.status === "failed" ? v.error : v.direction, previewLabel].filter(Boolean).join(" · ") || undefined}
                    onClick={() => { if (v.status === "ready") { setViewed(v.id); setOriginal(false); } }}>
                    {v.id === "original" ? "Original" : versionName(v).replace("Version ", "")}
                    {isAccepted ? " ✓" : ""}
                    {v.status === "proposing" ? "…" : v.status === "failed" ? " !" : genStatus === "failed" ? " (no preview)" : ""}
                  </button>;
                })}
              </div>
              {viewedVersion && <button type="button" className="review-ghost" disabled={sending || finding.refining} onClick={() => void selectVersion(viewedVersion.id)}>Use this version</button>}
              {exploring && <span className="review-gen" role="status"><i className="review-dot" aria-hidden="true" />Writing versions…</span>}
              {versions.filter((v) => v.status === "failed").map((v) => <div className="review-gen-error" role="alert" key={v.id}>
                <span>{versionName(v)} failed: {v.error}</span>
                <button type="button" className="review-primary" disabled={sending || exploring || finding.refining} onClick={() => void update("alternatives", { findingId: finding.id, revision: finding.revision, retry: v.id })}>Retry</button>
              </div>)}
            </div>}

            {compareOpen && frame.image && variantImage && (
              <div className="review-compare-panel" role="region" aria-label="Side-by-side comparison">
                <div className="review-compare-bar">
                  <label>Zoom <input type="range" min={50} max={200} step={10} value={compareZoom} onChange={(e) => setCompareZoom(Number(e.currentTarget.value))} /> {compareZoom}%</label>
                  <button type="button" className="review-ghost" onClick={() => setCompareOpen(false)}>Close compare</button>
                </div>
                <div className="review-compare-grid">
                  <div ref={origPaneRef} className="review-compare-pane" onScroll={(e) => {
                    if (syncScrollLock.current || !varPaneRef.current) return;
                    syncScrollLock.current = true;
                    varPaneRef.current.scrollTop = e.currentTarget.scrollTop;
                    varPaneRef.current.scrollLeft = e.currentTarget.scrollLeft;
                    requestAnimationFrame(() => { syncScrollLock.current = false; });
                  }}>
                    <small>Original</small>
                    <img src={`/__cd/chat/image/${frame.image}`} alt="Original frame" style={{ width: `${compareZoom}%` }} />
                  </div>
                  <div ref={varPaneRef} className="review-compare-pane" onScroll={(e) => {
                    if (syncScrollLock.current || !origPaneRef.current) return;
                    syncScrollLock.current = true;
                    origPaneRef.current.scrollTop = e.currentTarget.scrollTop;
                    origPaneRef.current.scrollLeft = e.currentTarget.scrollLeft;
                    requestAnimationFrame(() => { syncScrollLock.current = false; });
                  }}>
                    <small>{viewedVersion ? versionName(viewedVersion) : "Active proposal"}</small>
                    <img src={`/__cd/chat/image/${variantImage}`} alt="Proposed variant" style={{ width: `${compareZoom}%` }} />
                  </div>
                </div>
              </div>
            )}

            <div className="review-foot">
              <div className="review-foot-left">
                {canPreview && <div className="review-compare" role="group" aria-label="Compare with the original">
                  <button type="button" aria-pressed={!original} title={variantImage && !variantLive ? "Screenshot of a generated copy of this frame" : "Live preview of this change"} onClick={() => setOriginal(false)}>
                    {variantImage && !variantLive ? "Preview copy" : "Preview"}
                  </button>
                  <button type="button" aria-pressed={original} title="Hold O to peek at the original" onClick={() => setOriginal(true)}>
                    Original <kbd>O</kbd>
                  </button>
                  {frame.image && variantImage && (
                    <button type="button" aria-pressed={compareOpen} title="Compare original and variant side by side with synchronized scroll and zoom" onClick={() => setCompareOpen((v) => !v)}>
                      Side by side
                    </button>
                  )}
                </div>}
                {!variantImage && (generated?.status === "queued" || generated?.status === "running") &&
                  <span className="review-gen" role="status">
                    <i className="review-dot" aria-hidden="true" />
                    {generated.status === "queued" ? "Preview queued…" : "Generating a preview copy…"}
                  </span>}
              </div>
              <div className="review-decisions">
                {finding.decision === "applied" ? <span className="review-applied">Applied to prototype</span> : <>
                  <button type="button" className="review-ghost" aria-pressed={finding.decision === "dismissed"} disabled={sending || finding.refining} onClick={() => decide(finding.decision === "dismissed" ? "pending" : "dismissed")}>
                    <span>{finding.decision === "dismissed" ? "Rejected" : "Reject"}</span>
                    <kbd>R</kbd>
                  </button>
                  <button type="button" className="review-ghost" disabled={sending || pendingCount - (finding.decision || finding.refining ? 0 : 1) < 1} onClick={skip}>
                    <span>Skip</span>
                    <kbd>S</kbd>
                  </button>
                  <button type="button" className="review-primary" aria-pressed={finding.decision === "accepted" && !viewedVersion} disabled={sending || finding.refining} onClick={() => decide(finding.decision === "accepted" && !viewedVersion ? "pending" : "accepted")}>
                    <span>{finding.decision === "accepted" && !viewedVersion ? "Accepted" : "Accept"}</span>
                    <kbd>↵</kbd>
                  </button>
                </>}
              </div>
            </div>
          </>}

          {finding && !generated && inlineFailure?.key === `${id}:${finding.id}:${finding.revision}` && <div className="review-gen-error" role="alert">
            <span>Preview failed: {inlineFailure.error}</span>
            <span className="review-handoff-acts">
              <button type="button" className="review-primary" disabled={sending || finding.refining} onClick={() => { setInlineFailure(null); reportInline.current(false); }}>Retry preview</button>
            </span>
          </div>}

          {finding && generated?.status === "failed" && finding.decision !== "applied" && <div className="review-gen-error" role="alert">
            <span>{generated.retryable === false ? "No preview" : "Preview failed"}: {generated.error || "no details"}</span>
            {/* A page beyond the preview prompt budget fails the same way every time, so Retry is not offered. */}
            {generated.retryable !== false && <span className="review-handoff-acts">
              <button type="button" className="review-primary" disabled={sending || finding.refining} onClick={() => void (viewedVersion ? update("alternatives", { findingId: finding.id, revision: finding.revision, retry: viewedVersion.id })
                : update("preview", { findingId: finding.id, revision: finding.revision, reason: "retry" }))}>Retry preview</button>
            </span>}
          </div>}

          {accepted.length > 0 && <div className="review-handoff">
            <span>{accepted.length} accepted</span>
            <div className="review-handoff-acts">
              <button type="button" className="review-ghost" onClick={copy}>Copy implementation prompt</button>
              <button type="button" className="review-ghost" disabled={sending} onClick={() => {
                void reviewAPI(`/${id}/apply-plan`).then((p: ApplyPlan) => { setApplyPlan(p); setConfirming(true); }).catch((e) => setError((e as Error).message));
              }}>Review plan</button>
              <button type="button" className="review-primary" disabled={!applicable.length || sending} onClick={() => {
                if (shared.length) {
                  void reviewAPI(`/${id}/apply-plan`).then((p: ApplyPlan) => setApplyPlan(p)).catch(() => {});
                  setConfirming(true);
                } else {
                  void update("apply", { findings: applyVersion });
                }
              }}>Apply to prototype</button>
            </div>
          </div>}

          {session.lastApplyReport && <div className="review-apply-report" role="status">
            <strong>Apply report:</strong> {session.lastApplyReport.applied.length} applied
            {session.lastApplyReport.skipped.length > 0 ? `, ${session.lastApplyReport.skipped.length} kept for handoff` : ""}
            {session.lastApplyReport.failed.length > 0 ? `, ${session.lastApplyReport.failed.length} failed` : ""}
            {session.lastApplyReport.files.length > 0 ? ` (${session.lastApplyReport.files.map((f) => f.split("/").pop()).join(", ")})` : ""}
          </div>}

          {clipboardFallback && <label className="review-clipboard">Copy the implementation prompt
            <textarea aria-label="Implementation prompt" readOnly value={clipboardFallback} onFocus={(e) => e.currentTarget.select()} />
          </label>}

          {confirming && <div className="review-confirm" role="group" aria-label="Confirm shared source changes">
            {applyPlan && (
              <div className="review-plan-summary">
                <p>
                  {applyPlan.counts.accepted} accepted ({applyPlan.counts.applicable} direct) · {applyPlan.counts.deferred} deferred · {applyPlan.counts.rejected} rejected
                </p>
                {applyPlan.files.length > 0 && <p>Files: {applyPlan.files.join(", ")}</p>}
                {applyPlan.notes.length > 0 && <p>Notes: {applyPlan.notes.length}</p>}
                {applyPlan.conflicts.length > 0 && (
                  <ul className="review-error" role="alert">
                    {applyPlan.conflicts.map((c, i) => <li key={i}>{c.file}: {c.reason}</li>)}
                  </ul>
                )}
              </div>
            )}
            {shared.length > 0 && <p>Changes will affect shared source used by {session.frames.filter((f) => shared.includes(f.id)).map(titleOf).join(", ")} and any other previews that use it.</p>}
            <div className="review-handoff-acts">
              <button type="button" className="review-ghost" onClick={() => setConfirming(false)}>Cancel</button>
              <button type="button" className="review-primary" disabled={sending || !applicable.length || (applyPlan?.conflicts.length ?? 0) > 0} onClick={() => void update("apply", { ...(shared.length ? { confirmShared: true } : {}), findings: applyVersion })}>{shared.length ? "Confirm shared edits" : "Apply changes"}</button>
            </div>
          </div>}

          {failed.length + session.warnings.length > 0 && <details className="review-more-info">
            <summary>{failed.length + session.warnings.length} capture or review notices</summary>
            <ul>{failed.map((f) => <li key={f.id}>{titleOf(f)}: {f.error}</li>)}{session.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
          </details>}
        </>}

        {error && <p role="alert" className="review-error">{error}</p>}
        {notice && <p role="status" className="review-notice">{notice}</p>}
      </div>

      {finding && frame && finding.decision !== "applied" && (
        <form className="review-feedback review-ask" onSubmit={(event) => {
          event.preventDefault();
          submitFeedback();
        }}>
          <svg className="review-ask-ic" aria-hidden="true" viewBox="0 0 16 16" fill="currentColor">
            <path d="M8 2.25c-3.45 0-6.25 2.35-6.25 5.25 0 1.4.66 2.68 1.74 3.62-.15.92-.57 1.76-1.1 2.35a.3.3 0 0 0 .22.5c1.22 0 2.37-.37 3.25-.94.68.18 1.4.27 2.14.27 3.45 0 6.25-2.35 6.25-5.25S11.45 2.25 8 2.25Z" />
          </svg>
          <textarea
            name="feedback"
            rows={1}
            aria-label="Feedback for this finding"
            placeholder={finding.refining ? "Revision queued…" : "Request a change, or a direction for versions..."}
            maxLength={2000}
            value={feedbackText}
            disabled={finding.refining}
            onChange={(e) => setFeedbackText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submitFeedback();
              }
            }}
          />
          <div className="review-count-control" role="group" aria-label="Number of versions">
            <button type="button" aria-label="Fewer versions" disabled={versionCount <= 1} onClick={() => setCount(versionCount - 1)}>−</button>
            <output aria-live="polite">{versionCount}</output>
            <button type="button" aria-label="More versions" disabled={versionCount >= MAX_ALTERNATIVES} onClick={() => setCount(versionCount + 1)}>+</button>
          </div>
          <button type="button" className="review-ghost review-generate" disabled={sending || exploring || finding.refining || running} onClick={() => void generate()}>{exploring ? "Writing…" : "Versions"}</button>
          <button type="submit" className="review-ask-send" aria-label="Send feedback" title="Send" disabled={sending || finding.refining || !feedbackText.trim()}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8 12.5V3.5M4 7.5 8 3.5l4 4" />
            </svg>
          </button>
        </form>
      )}
    </div>
  </section>;
}
