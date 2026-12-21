import { useMemo, useState } from "react";
import { applyComment } from "./Canvas";
import { splitState, type CommentItem, type Flow } from "./lib";

export type ReattachCandidate = {
  file: string;
  cdId: string;
  selector: string;
  uses: string[];
  tag: string;
  text: string;
  page?: string;
};

type StatusFilter = "open" | "draft" | "queued" | "sent" | "done" | "detached" | "all";

const fileName = (f: string) => f.split("/").pop() || f;

/** Filterable feedback list with bulk send, inline draft editing, reopen, turn links and manual reattachment. */
export function FeedbackPane({
  comments,
  flows,
  reattachingId,
  reattachCandidate,
  onStartReattach,
  onCancelReattach,
  onJump,
  onOpenTurn,
  onRefresh,
  onToast,
}: {
  comments: CommentItem[];
  flows: Flow[];
  reattachingId: string | null;
  reattachCandidate: ReattachCandidate | null;
  onStartReattach: (id: string) => void;
  onCancelReattach: () => void;
  onJump: (target: { file: string; cdId?: string; page?: string }) => void;
  onOpenTurn: (conversationId: string) => void;
  onRefresh: () => Promise<unknown>;
  onToast?: (msg: string) => void;
}) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("open");
  const [pageFilter, setPageFilter] = useState("");
  const [flowFilter, setFlowFilter] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const flowPages = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const f of flows) {
      map.set(f.id, new Set(f.frames.map((fr) => splitState(fr.page)[0])));
    }
    return map;
  }, [flows]);

  const pages = useMemo(() => {
    const set = new Set<string>();
    for (const c of comments) set.add(splitState(c.page || c.file)[0]);
    return [...set].sort();
  }, [comments]);

  const filtered = useMemo(() => {
    const allowedPages = flowFilter ? flowPages.get(flowFilter) : null;
    return comments.filter((c) => {
      if (statusFilter === "open" && c.status === "done") return false;
      if (statusFilter === "draft" && c.status !== "draft") return false;
      if (statusFilter === "queued" && c.status !== "queued") return false;
      if (statusFilter === "sent" && c.status !== "sent") return false;
      if (statusFilter === "done" && c.status !== "done") return false;
      if (statusFilter === "detached" && !c.detached) return false;
      const pageFile = splitState(c.page || c.file)[0];
      if (pageFilter && pageFile !== pageFilter) return false;
      if (allowedPages && !allowedPages.has(pageFile)) return false;
      return true;
    });
  }, [comments, statusFilter, pageFilter, flowFilter, flowPages]);

  const sendableIds = useMemo(
    () => filtered.filter((c) => c.status === "draft" && !c.claim && selected.has(c.id)).map((c) => c.id),
    [filtered, selected]
  );

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const act = async (fn: () => Promise<Response>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      const r = await fn();
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        setError(j.error || "Action failed");
        return false;
      } else {
        await onRefresh();
        return true;
      }
    } catch {
      setError("Could not reach cdesign");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const bulkSend = async () => {
    if (!sendableIds.length) return;
    await act(() =>
      fetch("/__cd/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: sendableIds }),
      })
    );
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of sendableIds) next.delete(id);
      return next;
    });
  };

  const saveEdit = async (id: string) => {
    const trimmed = editText.trim();
    if (!trimmed) { setError("Enter a comment."); return; }
    await act(() =>
      fetch(`/__cd/comments/${encodeURIComponent(id)}/edit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: trimmed }),
      })
    );
    setEditingId(null);
  };

  const confirmReattach = async () => {
    if (!reattachingId || !reattachCandidate) return;
    await act(() =>
      fetch(`/__cd/comments/${encodeURIComponent(reattachingId)}/reattach`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          file: reattachCandidate.file,
          cdId: reattachCandidate.cdId,
          selector: reattachCandidate.selector,
          uses: reattachCandidate.uses,
          tag: reattachCandidate.tag,
          targetText: reattachCandidate.text,
          ...(reattachCandidate.page ? { page: reattachCandidate.page } : {}),
        }),
      })
    );
    onCancelReattach();
  };

  const detachedCount = comments.filter((c) => c.detached && c.status !== "done").length;

  return (
    <div id="feedback" role="region" aria-label="Feedback">
      <div className="fb-head">
        <strong>Feedback</strong>
        <span className="fb-count">{filtered.length}</span>
        {sendableIds.length > 0 && (
          <button type="button" className="fb-bulk" disabled={busy} onClick={() => void bulkSend()}>
            Send selected ({sendableIds.length})
          </button>
        )}
      </div>

      <div className="fb-filters">
        <select aria-label="Filter by status" value={statusFilter} onChange={(e) => setStatusFilter(e.currentTarget.value as StatusFilter)}>
          <option value="open">Open</option>
          <option value="draft">Draft</option>
          <option value="queued">Queued</option>
          <option value="sent">Sent</option>
          <option value="done">Resolved</option>
          <option value="detached">Detached{detachedCount ? ` (${detachedCount})` : ""}</option>
          <option value="all">All</option>
        </select>
        {flows.length > 0 && (
          <select aria-label="Filter by flow" value={flowFilter} onChange={(e) => setFlowFilter(e.currentTarget.value)}>
            <option value="">All flows</option>
            {flows.map((f) => <option key={f.id} value={f.id}>{f.title}</option>)}
          </select>
        )}
        {pages.length > 0 && (
          <select aria-label="Filter by page" value={pageFilter} onChange={(e) => setPageFilter(e.currentTarget.value)}>
            <option value="">All pages</option>
            {pages.map((p) => <option key={p} value={p}>{fileName(p)}</option>)}
          </select>
        )}
      </div>

      {reattachingId && (
        <div className="fb-reattach" role="status">
          <div className="fb-reattach-title">Select a target element to reattach this comment</div>
          {reattachCandidate ? (
            <div className="fb-reattach-preview">
              <code>&lt;{reattachCandidate.tag}&gt; {fileName(reattachCandidate.file)}:{reattachCandidate.cdId}</code>
              {reattachCandidate.text && <span>“{reattachCandidate.text.slice(0, 60)}”</span>}
            </div>
          ) : (
            <div className="fb-reattach-hint">Click any element in the preview to preview the new target.</div>
          )}
          <div className="fb-actions">
            <button type="button" disabled={busy || !reattachCandidate} onClick={() => void confirmReattach()}>Confirm reattach</button>
            <button type="button" onClick={onCancelReattach}>Cancel</button>
          </div>
        </div>
      )}

      {error && <div className="fb-err" role="alert">{error}</div>}

      <div className="fb-list">
        {!filtered.length ? (
          <div className="fb-empty">No matching comments.</div>
        ) : (
          filtered.map((c) => {
            const canEdit = (c.status === "draft" || c.status === "queued") && !c.claim;
            const canBulk = c.status === "draft" && !c.claim;
            const isEditing = editingId === c.id;
            return (
              <article key={c.id} className={`fb-item${c.detached ? " detached" : ""}`} data-id={c.id} data-status={c.status}>
                <div className="fb-row">
                  {canBulk && (
                    <input
                      type="checkbox"
                      aria-label={`Select comment: ${c.text}`}
                      checked={selected.has(c.id)}
                      onChange={() => toggleSelect(c.id)}
                    />
                  )}
                  <span className={`fb-pill ${c.status}`}>{c.status}</span>
                  {c.detached && <span className="fb-pill warn" title={c.detachedReason}>detached</span>}
                  {c.claim && <span className="fb-pill claim">in review</span>}
                  <span className="fb-loc" title={`${c.file}:${c.cdId}`}>{fileName(c.file)}:{c.cdId}</span>
                </div>

                {c.detached && c.detachedReason && <div className="fb-reason">{c.detachedReason}</div>}

                {isEditing ? (
                  <div className="fb-edit">
                    <textarea
                      rows={2}
                      aria-label="Edit comment"
                      value={editText}
                      onChange={(e) => setEditText(e.currentTarget.value)}
                    />
                    <div className="fb-actions">
                      <button type="button" disabled={busy} onClick={() => void saveEdit(c.id)}>Save</button>
                      <button type="button" onClick={() => setEditingId(null)}>Cancel</button>
                    </div>
                  </div>
                ) : (
                  <div className="fb-text">{c.text}</div>
                )}

                <div className="fb-actions">
                  {!c.detached && (
                    <button type="button" onClick={() => onJump({ file: c.file, cdId: c.cdId, page: c.page })}>Jump</button>
                  )}
                  {c.detached && !c.claim && c.status !== "done" && (
                    <button type="button" onClick={() => onStartReattach(c.id)}>Reattach</button>
                  )}
                  {canEdit && !c.detached && (
                    <button type="button" onClick={() => applyComment(c.id, c.text, c.page)}>Apply</button>
                  )}
                  {canEdit && !isEditing && (
                    <button type="button" onClick={() => { setEditingId(c.id); setEditText(c.text); }}>Edit</button>
                  )}
                  {canEdit && (
                    <button type="button" disabled={busy} onClick={() => void act(() => fetch(`/__cd/comments/${encodeURIComponent(c.id)}/delete`, { method: "POST" })).then((ok) => ok && onToast?.("Deleted comment"))}>Delete</button>
                  )}
                  {c.status === "done" && !c.claim && (
                    <button type="button" disabled={busy} onClick={() => void act(() => fetch(`/__cd/comments/${encodeURIComponent(c.id)}/open`, { method: "POST" })).then((ok) => ok && onToast?.("Reopened comment"))}>Reopen</button>
                  )}
                  {c.turn?.conversationId && (
                    <button type="button" onClick={() => onOpenTurn(c.turn!.conversationId)}>View turn</button>
                  )}
                </div>
              </article>
            );
          })
        )}
      </div>
    </div>
  );
}
