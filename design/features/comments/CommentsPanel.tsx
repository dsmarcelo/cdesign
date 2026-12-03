/**
 * Purpose: the sidebar Comments tab: element comments grouped by lifecycle (draft → queued → sent → done).
 * Props: comments (default sample), empty (show empty state).
 * Change from the shipped viewer: drafts are grouped at the top with one "Send N to agent" action;
 *   each card shows a status badge with text, the page and element it targets, and done items fold away.
 */
import { Badge, type Tone } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Icon } from "../../components/ui/Icon";
import { comments as all, type Comment, type Status } from "../../components/shared/sample";

export type CommentsPanelProps = { comments?: Comment[]; empty?: boolean };

const STATUS: Record<Status, { tone: Tone; label: string }> = {
  draft: { tone: "draft", label: "Draft" }, queued: { tone: "warn", label: "Queued" }, sent: { tone: "neutral", label: "With agent" }, done: { tone: "ok", label: "Done" },
};

export function CommentCard({ c }: { c: Comment }) {
  const s = STATUS[c.status];
  return (
    <article className={`rounded-card border border-line bg-app p-3 ${c.status === "done" ? "opacity-60" : ""}`}>
      <div className="flex items-center gap-2">
        <Badge tone={s.tone}>{s.label}</Badge>
        <span className="ml-auto type-caption text-faint">{c.when}</span>
      </div>
      <p className="mt-2 type-body">{c.text}</p>
      <button type="button" className="mt-2 flex max-w-full items-center gap-1 type-caption text-muted hover:text-fg">
        <Icon name="target" size={12} className="text-pick" /><span className="truncate font-mono">{c.page.split("/").pop()} › {c.element}</span>
      </button>
      {c.status === "draft" && (
        <div className="mt-2 flex gap-1"><Button size="sm" variant="secondary">Edit</Button><Button size="sm">Delete</Button></div>
      )}
    </article>
  );
}

export function CommentsPanel({ comments = all, empty = false }: CommentsPanelProps) {
  const list = empty ? [] : comments;
  const drafts = list.filter((c) => c.status === "draft");
  const open = list.filter((c) => c.status === "queued" || c.status === "sent");
  const done = list.filter((c) => c.status === "done");
  if (!list.length) return (
    <div className="m-auto max-w-56 py-16 text-center">
      <span className="mx-auto grid size-10 place-items-center rounded-full bg-subtle text-muted"><Icon name="comment" /></span>
      <p className="mt-3 type-title">No comments yet</p>
      <p className="mt-1 type-body text-muted">Press <kbd className="rounded border border-line px-1 font-mono type-caption">C</kbd> and click any element on the canvas to leave one.</p>
    </div>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 space-y-5 overflow-y-auto px-3 pb-3">
        {drafts.length > 0 && <section className="space-y-2"><h3 className="type-caption font-medium text-muted">Drafts · not sent</h3>{drafts.map((c) => <CommentCard key={c.id} c={c} />)}</section>}
        {open.length > 0 && <section className="space-y-2"><h3 className="type-caption font-medium text-muted">In progress</h3>{open.map((c) => <CommentCard key={c.id} c={c} />)}</section>}
        {done.length > 0 && (
          <details className="group"><summary className="flex cursor-pointer list-none items-center gap-1 type-caption font-medium text-muted"><Icon name="chevronDown" size={12} className="-rotate-90 group-open:rotate-0" />Done ({done.length})</summary>
            <div className="mt-2 space-y-2">{done.map((c) => <CommentCard key={c.id} c={c} />)}</div></details>
        )}
      </div>
      {drafts.length > 0 && (
        <div className="border-t border-line p-2"><Button variant="primary" size="lg" icon="send" className="w-full">Send {drafts.length} to agent</Button></div>
      )}
    </div>
  );
}

export function Preview() {
  return (
    <div className="grid grid-cols-2 gap-4 bg-app p-4">
      <div className="flex h-[600px] flex-col rounded-card border border-line bg-surface pt-3"><CommentsPanel /></div>
      <div className="flex h-[600px] flex-col rounded-card border border-line bg-surface pt-3"><CommentsPanel empty /></div>
    </div>
  );
}
