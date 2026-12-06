import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Change } from "../src/edit";
import type { Compatible } from "../src/design-review";
import type { LiveReviewState, ReviewAction, ReviewFrame, ReviewSession } from "../src/review-contract";
import type { ReviewPick } from "../src/review-dom";
import { ssGet, ssSet } from "./lib";

export type ReviewFocus = { frameId: string; page?: string; elementId?: string; changes?: Change[]; original: boolean; turn: number };

export function showProposal(el: HTMLElement, focus: ReviewFocus) {
  if (focus.original || !focus.changes?.length) return;
  const previous = focus.changes.map(({ prop }) => ({ prop, value: el.style.getPropertyValue(prop), priority: el.style.getPropertyPriority(prop) }));
  for (const { prop, value } of focus.changes) {
    if (el.ownerDocument.defaultView?.CSS.supports(prop, value)) el.style.setProperty(prop, value, "important");
  }
  return () => previous.forEach(({ prop, value, priority }) => {
    if (value) el.style.setProperty(prop, value, priority);
    else el.style.removeProperty(prop);
  });
}

export async function reviewAPI(path = "", body?: unknown) {
  const response = await fetch("/__cd/design-review" + path, body === undefined ? undefined : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "The review request failed.");
  return data;
}

type ReviewProps = {
  visible: boolean;
  scopeKey: string;
  scopeTitle: string;
  flowId?: string;
  page?: string;
  frameCount: number;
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

const PINNED_ACTIONS = new Set(["duplicate", "takes"]);
const primaryActions = (all: ReviewAction[], rankedList: ReviewAction[]) => {
  const pinned = all.filter((a) => PINNED_ACTIONS.has(a.actionId));
  const extra = rankedList.filter((a) => !PINNED_ACTIONS.has(a.actionId));
  const rest = all.filter((a) => !PINNED_ACTIONS.has(a.actionId) && !extra.some((e) => e.actionId === a.actionId && e.targetId === a.targetId));
  return [...pinned, ...[...extra, ...rest].slice(0, Math.max(0, 3 - pinned.length))];
};

export function Review({ visible, scopeKey, scopeTitle, flowId, page, frameCount, getFrameStates, getViewport, theme, picks, clearPicks, agent, onFocus, onActive, onNewFrames, getIntent, suggestSlot, onMinimize }: ReviewProps) {
  const [showMore, setShowMore] = useState(false);
  const storage = "cd-review:" + scopeKey;
  const [id, setId] = useState(() => ssGet(storage) || "");
  const [index, setIndex] = useState(() => Number(ssGet(storage + ":index")) || 0);
  const [session, setSession] = useState<ReviewSession | null>(null);
  const [starting, setStarting] = useState(false);
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState(false);
  const [original, setOriginal] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [clipboardFallback, setClipboardFallback] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [focusTurn, setFocusTurn] = useState(0);
  const [suggestions, setSuggestions] = useState<{ key: string; pickKey: string; actions: ReviewAction[]; ranked: ReviewAction[] } | null>(null);
  const [frameStateKey, setFrameStateKey] = useState(() => JSON.stringify(getFrameStates?.() ?? []));
  const [changeVersion, setChangeVersion] = useState("");
  const [match, setMatch] = useState<{ matchId: string; matches: Compatible[]; correction: string } | null>(null);
  const [selectedMatches, setSelectedMatches] = useState<number[]>([]);
  const sequence = useRef(0);
  const finding = session?.findings[index];
  const frame = session?.frames.find((f) => f.id === finding?.frameId);
  const live = visible && !!finding && session?.status === "complete";

  useEffect(() => {
    if (!id || !visible) return;
    let current = true;
    let request = false;
    const read = async () => {
      if (request) return;
      request = true;
      const version = sequence.current;
      try {
        const next: ReviewSession = await reviewAPI("/" + id);
        if (current && version === sequence.current) setSession((prev) => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
      } catch (e) {
        if (current) { setError((e as Error).message); setSession(null); setId(""); ssSet(storage, ""); }
      } finally { request = false; }
    };
    void read();
    const timer = setInterval(read, 750);
    return () => { current = false; clearInterval(timer); };
  }, [id, storage, visible]);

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
    const liveStates = getFrameStates?.() ?? [];
    const current = JSON.stringify(liveStates);
    if ((!currentSuggestions && !PINNED_ACTIONS.has(action.actionId)) || current !== frameStateKey) {
      setFrameStateKey(current);
      return;
    }
    setStarting(true);
    setError("");
    try {
      const result = await reviewAPI(`/${flowId}/action`, { ...action, picks, agent, theme, liveStates });
      if (result.added) onNewFrames(result.added);
      if (result.review) openReview(result.review);
      if (result.conversationId) setNotice("The agent is redesigning each take. Follow it in Chat; discard a take with its trash button.");
      if (result.focus) onFocus({ frameId: result.focus, page: result.focusPage, original: true, turn: Date.now() });
      if (result.matches) { setMatch(result); setSelectedMatches(result.matches.map((_: Compatible, i: number) => i)); }
    } catch (e) { setError((e as Error).message); }
    finally { setStarting(false); }
  }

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

  const canPreview = !!finding?.operation && finding.decision !== "applied";
  const changes = canPreview ? finding?.operation?.changes : undefined;
  useEffect(() => {
    onActive(live);
    return () => onActive(false);
  }, [live, onActive]);
  useEffect(() => {
    onFocus(live && finding ? { frameId: finding.frameId, page: frame?.page, elementId: finding.elementId, changes, original, turn: focusTurn } : null);
    return () => onFocus(null);
  }, [live, finding?.id, finding?.elementId, finding?.frameId, frame?.page, changes, original, focusTurn, onFocus]);

  async function start() {
    setError("");
    setNotice("");
    setStarting(true);
    sequence.current++;
    try {
      const next: ReviewSession = await reviewAPI("", { flowId, page, ...getViewport?.(), theme, picks, agent, liveStates: getFrameStates?.() });
      openReview(next);
    } catch (e) { setError((e as Error).message); }
    finally { setStarting(false); }
  }

  function openReview(next: ReviewSession) {
    setSession(next);
    setId(next.id);
    go(0);
    ssSet(storage, next.id);
  }

  function go(next: number) {
    setIndex(next);
    ssSet(storage + ":index", String(next));
    setConfirming(false);
    setClipboardFallback("");
    setOriginal(false);
    setFeedback(false);
    setFocusTurn((n) => n + 1);
  }

  async function update(action: string, body: unknown) {
    if (sending) return;
    setError("");
    setNotice("");
    setSending(true);
    sequence.current++;
    try {
      setSession(await reviewAPI(`/${id}/${action}`, body));
      setFeedback(false);
      setConfirming(false);
    } catch (e) { setError((e as Error).message); }
    finally { setSending(false); }
  }

  const decide = (decision: "accepted" | "dismissed" | "pending") => {
    if (finding && !finding.refining && finding.decision !== "applied") void update("decide", { findingId: finding.id, revision: finding.revision, decision });
  };

  useEffect(() => {
    if (!live) return;
    const down = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || document.querySelector("dialog[open]")) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("textarea,input,select,[contenteditable]"))) return;
      const key = e.key.toLowerCase();
      if (key === "o" && canPreview) setOriginal(true);
      else if (key === "enter" && !(target instanceof Element && target.closest("button,a,[role=button]")) && !e.repeat) decide("accepted");
      else if (key === "d" && !e.repeat) decide("dismissed");
      else return;
      e.preventDefault();
    };
    const up = (e: KeyboardEvent) => { if (e.key.toLowerCase() === "o") setOriginal(false); };
    const release = () => setOriginal(false);
    addEventListener("keydown", down);
    addEventListener("keyup", up);
    addEventListener("blur", release);
    return () => { removeEventListener("keydown", down); removeEventListener("keyup", up); removeEventListener("blur", release); };
  });

  if (!visible) return null;
  const running = session?.status === "capturing" || session?.status === "reviewing";
  const accepted = session?.findings.filter((f) => !f.refining && (f.decision === "accepted" || f.decision === "applied")) ?? [];
  const applicable = accepted.filter((f) => f.decision === "accepted" && f.operation && !f.refining);
  const applyVersion = applicable.map((f) => [f.id, f.revision]);
  const shared = [...new Set(applicable.flatMap((f) => f.sharedFrames ?? []))];
  const failed = session?.frames.filter((f) => f.error) ?? [];
  const more = actions.filter((a) => !ranked.some((r) => r.actionId === a.actionId));
  const label = session?.scopeLabel ?? (picks.length ? picks.length === 1 ? picks[0].label : `${picks.length} selected` : scopeTitle);
  const copy = async () => {
    setClipboardFallback("");
    const text = reviewAPI(`/${id}/handoff`).then((j) => j.text as string);
    try {
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })) })]);
      } else {
        await navigator.clipboard.writeText(await text);
      }
      setNotice("Implementation prompt copied.");
    } catch {
      try { setClipboardFallback(await text); }
      catch (e) { setError((e as Error).message); }
    }
  };

  if (!session && !match) {
    if (!suggestSlot) return null;
    const canReview = flowId ? frameCount > 0 : !!page;
    return createPortal(<>
      {canReview ? <div role="list" aria-label="Suggestions" className="review-actions">
        <button type="button" role="listitem" disabled={starting} onClick={start}>
          {starting ? "Starting review…" : picks.length ? "Review selection" : flowId ? "Review this flow" : "Review this page"}
        </button>
        {ranked.map((action) => <button type="button" role="listitem" key={action.actionId + action.targetId} disabled={starting} onClick={() => void runAction(action)}>{action.label}</button>)}
        {more.length > 0 && <button type="button" role="listitem" aria-expanded={showMore} onClick={() => setShowMore((v) => !v)}>More…</button>}
        {showMore && more.map((action) => <button type="button" role="listitem" key={action.actionId + action.targetId} disabled={starting} onClick={() => void runAction(action)}>{action.label}</button>)}
      </div> : <small>Add a page to a flow to start reviewing.</small>}
      {error && <p role="alert" className="review-error">{error}</p>}
      {notice && <small role="status">{notice}</small>}
    </>, suggestSlot);
  }

  return <section className="review-surface has-review" aria-label="Design review">
    <div className="review-scope"><span title={label}>{label}</span>
      {picks.length > 0 && <button type="button" onClick={clearPicks}>Clear selection</button>}
      {session && <button type="button" disabled={running} onClick={() => { setSession(null); setId(""); ssSet(storage, ""); setError(""); }}>Close review</button>}
      {onMinimize && <button type="button" className="review-launch" aria-controls="lside" aria-expanded={true} aria-label="Minimize panel" title="Minimize panel" onClick={onMinimize}>−</button>}
    </div>
    {match && <div className="review-detail" aria-label="Compatible call sites">
      <h2>{match.correction}</h2>
      <p>Choose which compatible call sites to update.</p>
      {match.matches.map((item, i) => <label className="review-match" key={item.frameId + item.elementId}>
        <input type="checkbox" checked={selectedMatches.includes(i)} onChange={(e) => setSelectedMatches((previous) => e.target.checked ? [...previous, i] : previous.filter((x) => x !== i))} />
        <span>{item.title}<small>{item.callSite}</small></span>
      </label>)}
      <button type="button" disabled={sending || !selectedMatches.length} onClick={() => void applyMatches()}>Apply to selected call sites</button>
      <button type="button" disabled={sending} onClick={() => setMatch(null)}>Cancel</button>
    </div>}
    {session && <div className="review-detail">
      {running && <p role="status">{session.status === "capturing" ? `Capturing frames (${session.frames.filter((f) => f.image || f.error).length}/${session.frames.length})…` : "Reviewing captured screens…"}</p>}
      {session.status === "failed" && <p role="alert">{session.error}</p>}
      {session.status === "complete" && !finding && <p role="status">No actionable findings in the captured screens.</p>}
      {finding && frame && <>
        <div className="review-nav">
          <button type="button" disabled={index === 0} onClick={() => go(index - 1)}>Previous</button>
          <span aria-live="polite">{index + 1} of {session.findings.length}</span>
          <button type="button" disabled={index + 1 >= session.findings.length} onClick={() => go(index + 1)}>Next</button>
        </div>
        <button type="button" className="review-reference" onClick={() => setFocusTurn((n) => n + 1)} title="Focus in preview">{titleOf(frame)}</button>
        <h2>{finding.correction}</h2>
        <p>{finding.evidence}</p>
        <p className="review-impact">{finding.impact}</p>
        {finding.limitation && <small>{finding.limitation}</small>}
        <details><summary>Verification and scope</summary>
          <p>{finding.verification}</p>
          {!!finding.relatedFrameIds.length && <p>Related frames {session.frames.filter((f) => finding.relatedFrameIds.includes(f.id)).map(titleOf).join(", ")}</p>}
          {finding.sharedFrames && <p>This change can affect other occurrences of the shared source.</p>}
          {frame.image && <a href={`/__cd/chat/image/${frame.image}`} target="_blank" rel="noreferrer">Captured frame</a>}
        </details>
        {canPreview && <button type="button" aria-pressed={original} title="Hold O to see the original" onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); setOriginal(true); }}
          onLostPointerCapture={() => setOriginal(false)} onPointerUp={() => setOriginal(false)} onPointerCancel={() => setOriginal(false)}
          onKeyDown={(e) => { if (e.code === "Space") { e.preventDefault(); setOriginal(true); } }}
          onKeyUp={(e) => { if (e.code === "Space") setOriginal(false); }} onBlur={() => setOriginal(false)}
        >{original ? "Viewing original" : "Hold to see original"}</button>}
        <div className="review-decisions">
          {finding.decision === "applied" ? <span>Applied to prototype</span> : <>
            <button type="button" aria-pressed={finding.decision === "accepted"} disabled={sending || finding.refining} onClick={() => decide(finding.decision === "accepted" ? "pending" : "accepted")}>{finding.decision === "accepted" ? "Accepted" : "Accept"}</button>
            <button type="button" aria-pressed={finding.decision === "dismissed"} disabled={sending || finding.refining} onClick={() => decide(finding.decision === "dismissed" ? "pending" : "dismissed")}>{finding.decision === "dismissed" ? "Dismissed" : "Dismiss"}</button>
            <button type="button" disabled={finding.refining} aria-expanded={feedback} onClick={() => setFeedback(!feedback)}>{finding.refining ? "Revision queued…" : "Give feedback"}</button>
          </>}
        </div>
        {feedback && <form className="review-feedback" onSubmit={(event) => {
          event.preventDefault();
          void update("refine", { findingId: finding.id, revision: finding.revision, feedback: new FormData(event.currentTarget).get("feedback") });
        }}>
          <textarea name="feedback" aria-label="Feedback for this finding" placeholder="What should the agent reconsider?" maxLength={2000} required />
          <button type="submit" disabled={sending}>Queue revision</button>
        </form>}
      </>}
      {accepted.length > 0 && <div className="review-handoff">
        <span>{accepted.length} accepted</span>
        <button type="button" disabled={!applicable.length || sending} onClick={() => shared.length ? setConfirming(true) : void update("apply", { findings: applyVersion })}>Apply to prototype</button>
        <button type="button" onClick={copy}>Copy implementation prompt</button>
      </div>}
      {clipboardFallback && <label className="review-feedback">Copy the implementation prompt
        <textarea aria-label="Implementation prompt" readOnly value={clipboardFallback} onFocus={(e) => e.currentTarget.select()} />
      </label>}
      {confirming && <div className="review-confirm" role="group" aria-label="Confirm shared source changes">
        <p>Changes will affect shared source used by {session.frames.filter((f) => shared.includes(f.id)).map(titleOf).join(", ")} and any other previews that use it.</p>
        <button type="button" disabled={sending} onClick={() => void update("apply", { confirmShared: true, findings: applyVersion })}>Confirm shared edits</button>
        <button type="button" onClick={() => setConfirming(false)}>Cancel</button>
      </div>}
      {failed.length + session.warnings.length > 0 && <details>
        <summary>{failed.length + session.warnings.length} capture or review notices</summary>
        <ul>{failed.map((f) => <li key={f.id}>{titleOf(f)}: {f.error}</li>)}{session.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
      </details>}
    </div>}
    {error && <p role="alert" className="review-error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
