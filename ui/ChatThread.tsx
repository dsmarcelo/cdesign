import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AttachmentPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
  ActionBarPrimitive,
  ThreadPrimitive,
  useAuiState,
  useExternalStoreRuntime,
  useThreadViewport,
  type AppendMessage,
  type Attachment,
  type AttachmentAdapter,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import remarkGfm from "remark-gfm";

/** Derived turn-level result summary (see src/chat-summary.ts). */
export type TurnSummary = {
  status: "completed" | "interrupted" | "failed";
  files: string[];
  externalFiles?: string[];
  affected: { file: string; flowId?: string; frameId?: string; via?: string; missing?: boolean }[];
  comments?: { attached: number; resolved: number };
  comparisons?: { label: string; flowId: string; original: string; variant: string }[];
  warnings?: string[];
};

/** One transcript entry as the chat server stores it (`conv.items`). */
export type ChatItem = { id: string; kind: string; title?: string; text?: string; output?: string; status?: string; context?: unknown; images?: string[]; summary?: TurnSummary };

/** A design target a message or chip can jump back to. */
export type Target = { file: string; cdId?: string; flowId?: string; frameId?: string };
/** The parts of a recorded context reference the transcript shows (see src/chat-context.ts). */
export type SentRef = { kind: string; file: string; cdId?: string; tag?: string; name?: string; text?: string };

const fileName = (f: string) => f.split("/").pop()!;
export const refLabel = (r: SentRef) =>
  r.kind === "page" ? fileName(r.file) : r.kind === "component" ? r.name || fileName(r.file) : r.kind === "comment" ? `Comment: ${r.text ?? ""}` : `${r.tag || "element"} in ${fileName(r.file)}`;
const JumpContext = createContext<(t: Target) => void>(() => {});
const RetryContext = createContext<(id: string) => void>(() => {});
export const JumpProvider = JumpContext.Provider;

export const imageUrl = (id: string) => "/__cd/chat/image/" + encodeURIComponent(id);
/** The upload id a sent attachment carries in its image part; it survives a refused send that hands the image back. */
export const imageIdOf = (content: readonly { type: string; image?: string }[] | undefined) => {
  const url = content?.find((p) => p.type === "image")?.image;
  return url?.startsWith("/__cd/chat/image/") ? decodeURIComponent(url.slice("/__cd/chat/image/".length)) : undefined;
};

/** Lucide-style stroke icons, as assistant-ui's default thread uses. */
const ICON: Record<string, string> = {
  copy: "M8 8h12v12H8zM16 8V4H4v12h4",
  check: "M20 6 9 17l-5-5",
  down: "M12 5v14M19 12l-7 7-7-7",
  chevron: "m9 18 6-6-6-6",
};
const Svg = ({ name, size = 16 }: { name: keyof typeof ICON; size?: number }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={ICON[name]} />
  </svg>
);

/** A code block's header: its language and a copy button, outside the `pre` so the block holds only the code. */
function CodeHeader({ language, code }: { language: string | undefined; code: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="cc-code-head">
      <span>{language || "code"}</span>
      <button
        type="button"
        className="cc-ghost"
        aria-label={copied ? "Copied" : "Copy code"}
        title="Copy code"
        onClick={() => void navigator.clipboard?.writeText(code.replace(/\n$/, "")).then(() => setCopied(true), () => {})}
      >
        <Svg name={copied ? "check" : "copy"} size={14} />
      </button>
    </div>
  );
}

const safeHref = (u: string | undefined) => {
  try {
    const x = new URL(u ?? "");
    return /^(https?:|mailto:)$/.test(x.protocol) ? x.href : null;
  } catch {
    return null;
  }
};

/** Agent replies are untrusted: no raw HTML (react-markdown shows it as text), no images, and only http(s)/mailto links, opened outside the viewer. */
const mdComponents = {
  h1: ({ children }: { children?: ReactNode }) => <p className="cc-h">{children}</p>,
  h2: ({ children }: { children?: ReactNode }) => <p className="cc-h">{children}</p>,
  h3: ({ children }: { children?: ReactNode }) => <p className="cc-h">{children}</p>,
  h4: ({ children }: { children?: ReactNode }) => <p className="cc-h">{children}</p>,
  h5: ({ children }: { children?: ReactNode }) => <p className="cc-h">{children}</p>,
  h6: ({ children }: { children?: ReactNode }) => <p className="cc-h">{children}</p>,
  CodeHeader,
  /** Fenced code arrives with its closing newline; drop it so the block holds exactly the code. */
  SyntaxHighlighter: ({ code }: { code: string }) => (
    <pre className="cc-code" tabIndex={0}>
      <code>{code.replace(/\n$/, "")}</code>
    </pre>
  ),
  table: ({ children }: { children?: ReactNode }) => (
    <div className="cc-tablewrap">
      <table className="cc-table">{children}</table>
    </div>
  ),
  a: ({ href, children }: { href?: string; children?: ReactNode }) => {
    const safe = safeHref(href);
    return safe ? <a href={safe} target="_blank" rel="noopener noreferrer nofollow">{children}</a> : <>{children}{href ? ` (${href})` : null}</>;
  },
  img: ({ alt }: { alt?: string }) => <>{alt ?? ""}</>,
};
const remarkPlugins = [remarkGfm];

/** Streaming text is shown as it arrives (no smoothing), so the transcript matches what the agent has said so far. */
const MarkdownText = () => <MarkdownTextPrimitive className="cc-md" smooth={false} remarkPlugins={remarkPlugins} components={mdComponents} />;
const PlainText = ({ text }: { text: string }) => <>{text}</>;

/** Each visible item becomes its own assistant-ui message, so ids stay the server's and the DOM keeps one `.cc-msg` per item. */
function toMessage(it: ChatItem, live: boolean): ThreadMessageLike {
  const custom = { kind: it.kind, status: it.status ?? "", images: it.images ?? [], context: it.context ?? [], steps: (it as ActivityItem).steps ?? [], summary: it.summary ?? null };
  const text = it.text ?? "";
  if (it.kind === "user") return { id: it.id, role: "user", content: [{ type: "text", text }], metadata: { custom } };
  if (it.kind === "notice" || it.kind === "summary") return { id: it.id, role: "system", content: [{ type: "text", text }], metadata: { custom } };
  return {
    id: it.id,
    role: "assistant",
    content: [it.kind === "thinking" ? { type: "reasoning", text } : { type: "text", text }],
    status: live ? { type: "running" } : { type: "complete", reason: "stop" },
    metadata: { custom },
  };
}

function CopyMessage() {
  const copied = useAuiState((s) => s.message.isCopied);
  return (
    <ActionBarPrimitive.Root hideWhenRunning autohide="not-last" className="cc-actions">
      <ActionBarPrimitive.Copy type="button" className="cc-ghost" aria-label={copied ? "Copied" : "Copy message"} title="Copy">
        <Svg name={copied ? "check" : "copy"} />
      </ActionBarPrimitive.Copy>
    </ActionBarPrimitive.Root>
  );
}

type ActivityItem = ChatItem & { steps?: ChatItem[] };
const STEP: Record<string, [string, string]> = { command: ["command", "commands"], file: ["file change", "file changes"], tool: ["tool call", "tool calls"] };
const STEP_STATE: Record<string, string> = { inProgress: "running", failed: "failed", interrupted: "stopped", declined: "declined" };

/** A run of tool work collapsed into one line; only titles and states, never their output. */
function Activity({ steps }: { steps: ChatItem[] }) {
  const count = (k: string) => steps.filter((s) => s.kind === k).length;
  const summary = Object.keys(STEP).flatMap((k) => (count(k) ? [`${count(k)} ${STEP[k][count(k) > 1 ? 1 : 0]}`] : [])).join(", ");
  const states = ["inProgress", "failed", "declined", "interrupted"].flatMap((s) => {
    const n = steps.filter((x) => x.status === s).length;
    return n ? [`${n} ${STEP_STATE[s]}`] : [];
  });
  return (
    <details className="cc-activity">
      <summary>
        {summary}{states.length ? ` · ${states.join(", ")}` : ""}
      </summary>
      <ul>
        {steps.map((s) => (
          <li key={s.id}><span>{s.title || s.kind}</span>{STEP_STATE[s.status ?? ""] ? <em>{STEP_STATE[s.status!]}</em> : null}</li>
        ))}
      </ul>
    </details>
  );
}

/** What the server recorded for this turn, which stays true after navigating or editing. */
function SentContext({ refs }: { refs: SentRef[] }) {
  const jump = useContext(JumpContext);
  const [open, setOpen] = useState(false);
  return (
    // the list exists only while open: closed `details` content cannot take focus
    <details className="cc-sent" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Sent with {refs.length} {refs.length === 1 ? "reference" : "references"}</summary>
      {open && <ul>
        {refs.map((r, i) => (
          <li key={i}>
            <button type="button" title={r.cdId ? `${r.file}:${r.cdId}` : r.file} onClick={() => jump({ file: r.file, cdId: r.cdId })}>{refLabel(r)}</button>
          </li>
        ))}
      </ul>}
    </details>
  );
}

const MAX_SUMMARY_LINKS = 4;

/** Compact completion card derived from confirmed edits, shared-component usage and concurrent writes. */
function TurnSummaryCard({ summary }: { summary: TurnSummary }) {
  const jump = useContext(JumpContext);
  const n = summary.files.length;
  const baseTitle = n > 0 ? `Updated ${n} ${n === 1 ? "file" : "files"}` : "No files changed";
  const head =
    summary.status === "interrupted" ? (n > 0 ? `Stopped · ${baseTitle}` : "Stopped · No files changed")
      : summary.status === "failed" ? (n > 0 ? `Failed · ${baseTitle}` : "Failed · No files changed")
        : baseTitle;
  const shown = summary.affected.slice(0, MAX_SUMMARY_LINKS);
  const extra = summary.affected.slice(MAX_SUMMARY_LINKS);
  const renderDesign = (a: TurnSummary["affected"][number]) => (
    <li key={a.file} className="cc-sum-design">
      {a.missing ? (
        <span className="cc-sum-missing" title={a.file}>{fileName(a.file)} (removed)</span>
      ) : (
        <button type="button" className="cc-sum-link" title={a.file} onClick={() => jump({ file: a.file })}>{fileName(a.file)}</button>
      )}
      {a.via && <span className="cc-sum-via">via {a.via}</span>}
      {!a.missing && a.flowId && (
        <button type="button" className="cc-sum-board" title={`Open on board ${a.flowId}`} onClick={() => jump({ file: "", flowId: a.flowId, frameId: a.frameId })}>
          Board
        </button>
      )}
    </li>
  );
  return (
    <div className="cc-summary" data-status={summary.status}>
      <div className="cc-sum-head">{head}</div>
      {shown.length > 0 && (
        <ul className="cc-sum-list">
          {shown.map(renderDesign)}
        </ul>
      )}
      {extra.length > 0 && (
        <details className="cc-sum-more">
          <summary>+{extra.length} more affected {extra.length === 1 ? "design" : "designs"}</summary>
          <ul className="cc-sum-list">{extra.map(renderDesign)}</ul>
        </details>
      )}
      {summary.comparisons && summary.comparisons.length > 0 && (
        <div className="cc-sum-cmp">
          {summary.comparisons.map((c, i) => (
            <button key={i} type="button" className="cc-sum-link" title={`${c.original} vs ${c.variant}`} onClick={() => jump({ file: "", flowId: c.flowId })}>
              {c.label}
            </button>
          ))}
        </div>
      )}
      {summary.comments && summary.comments.attached > 0 && (
        <div className="cc-sum-meta">
          {summary.comments.attached} {summary.comments.attached === 1 ? "comment" : "comments"} attached
          {summary.comments.resolved > 0 ? ` · ${summary.comments.resolved} resolved` : ""}
        </div>
      )}
      {summary.files.length > 0 && (
        <details className="cc-sum-files">
          <summary>{summary.files.length} confirmed {summary.files.length === 1 ? "file" : "files"}</summary>
          <ul>
            {summary.files.map((f) => <li key={f} title={f}>{f}</li>)}
          </ul>
        </details>
      )}
      {summary.externalFiles && summary.externalFiles.length > 0 && (
        <details className="cc-sum-ext">
          <summary>{summary.externalFiles.length} concurrent {summary.externalFiles.length === 1 ? "change" : "changes"} (unconfirmed origin)</summary>
          <ul>
            {summary.externalFiles.map((f) => <li key={f} title={f}>{f}</li>)}
          </ul>
        </details>
      )}
      {summary.warnings && summary.warnings.length > 0 && (
        <ul className="cc-sum-warn">
          {summary.warnings.map((w, i) => <li key={i}>{w}</li>)}
        </ul>
      )}
    </div>
  );
}

function Row({ message, liveId }: { message: { id: string; metadata: { custom: Record<string, unknown> } }; liveId: string | null }) {
  const { kind, status, images, context, steps, summary } = message.metadata.custom as { kind: string; status: string; images: string[]; context: SentRef[]; steps: ChatItem[]; summary: TurnSummary | null };
  const live = message.id === liveId;
  if (kind === "summary") return summary ? <TurnSummaryCard summary={summary} /> : null;
  if (kind === "thinking") {
    return (
      <details className={`cc-thinking${live ? " live" : ""}`} open={live}>
        <summary>
          <Svg name="chevron" size={14} />
          {live ? "Thinking…" : "Thought process"}
        </summary>
        <div className="cc-thinking-body">
          <MessagePrimitive.Parts components={{ Reasoning: PlainText }} />
        </div>
      </details>
    );
  }
  if (kind === "activity") return <Activity steps={steps} />;
  if (kind === "message") {
    return (
      <MessagePrimitive.Root className="cc-amsg">
        <div className={`cc-msg message${live ? " live" : ""}`}>
          <MessagePrimitive.Parts components={{ Text: MarkdownText }} />
        </div>
        <CopyMessage />
      </MessagePrimitive.Root>
    );
  }
  const bubble = (
    <div className={`cc-msg ${kind}`} data-status={kind === "notice" ? status : undefined}>
      <MessagePrimitive.Parts components={{ Text: PlainText }} />
      {kind === "user" && images.length ? (
        <div className="cc-imgs">
          {images.map((id) => (
            <a key={id} href={imageUrl(id)} target="_blank" rel="noreferrer" title="Open the image">
              <img src={imageUrl(id)} alt="Attached image" loading="lazy" />
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
  // outside the bubble, which holds only what the user wrote
  return kind === "user" && context.length ? <>{bubble}<SentContext refs={context} /></> : bubble;
}

function JumpToLatest() {
  const atBottom = useThreadViewport((s) => s.isAtBottom);
  return (
    <ThreadPrimitive.ScrollToBottom className="cc-jump" behavior="instant" hidden={atBottom} title="Scroll to bottom" aria-label="Scroll to the newest message">
      <Svg name="down" />
    </ThreadPrimitive.ScrollToBottom>
  );
}

/** Messages as they are; consecutive tool work becomes one "activity" entry. */
const visibleOf = (items: ChatItem[]) => {
  const out: ActivityItem[] = [];
  for (const it of items) {
    if (it.kind === "user" || it.kind === "message" || it.kind === "thinking" || it.kind === "notice" || it.kind === "summary") out.push(it);
    else if (STEP[it.kind]) {
      const last = out.at(-1);
      if (last?.kind === "activity") last.steps!.push(it);
      else out.push({ id: "act-" + it.id, kind: "activity", steps: [it] });
    }
  }
  return out;
};
/** The streaming item: the last one, while this tab's turn runs. */
const liveIdOf = (items: ChatItem[], running: boolean) => {
  const last = items.at(-1);
  return running && last && (last.kind === "message" || last.kind === "thinking") ? last.id : null;
};

/**
 * The chat's assistant-ui runtime over its own store: `ChatPane` keeps the server protocol
 * (SSE, scopes, retries) and the conversation; this maps its items onto an external-store runtime.
 */
export function useChatRuntime({
  items,
  running,
  sendDisabled,
  onNew,
  onCancel,
  attachments,
}: {
  items: ChatItem[];
  /** This tab's turn is running: the last item streams and Stop is offered. */
  running: boolean;
  sendDisabled: boolean;
  /** Throw `MessageNotSentError` to hand the draft back to the composer. */
  onNew: (message: AppendMessage) => Promise<void>;
  onCancel: () => Promise<void>;
  attachments: AttachmentAdapter;
}) {
  const visible = useMemo(() => visibleOf(items), [items]);
  const liveId = liveIdOf(items, running);
  /** The reducer keeps unchanged items' identity, so finished messages are converted (and their markdown parsed) once. */
  const cache = useMemo(() => new WeakMap<ChatItem, ThreadMessageLike>(), []);
  const messages = useMemo(
    () =>
      visible.map((it) => {
        if (it.id === liveId) return toMessage(it, true);
        let m = cache.get(it);
        if (!m) cache.set(it, (m = toMessage(it, false)));
        return m;
      }),
    [visible, liveId, cache]
  );
  return useExternalStoreRuntime<ThreadMessageLike>({
    messages,
    isRunning: running,
    isSendDisabled: sendDisabled,
    convertMessage: (m) => m,
    onNew,
    onCancel,
    adapters: { attachments },
  });
}

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/**
 * Images upload as soon as they are added, so Send only names the server's ids (carried in each sent
 * attachment's image part). A failed upload stays in the composer, marked, until removed.
 */
export function createImageAdapter() {
  const ids = new Map<string, string>();
  /** One upload per file: a chat switch takes the file out of the composer and adds it back on return. */
  const uploads = new WeakMap<File, Promise<{ id?: string; error?: string }>>();
  const upload = async (file: File) => {
    try {
      const r = await fetch("/__cd/chat/image", { method: "POST", headers: { "content-type": file.type }, body: file });
      const j = await r.json().catch(() => ({}));
      return r.ok && j.id ? { id: j.id as string } : { error: (j.error as string) || "Upload failed" };
    } catch {
      return { error: "Could not reach cdesign" };
    }
  };
  const adapter: AttachmentAdapter = {
    accept: IMAGE_TYPES.join(","),
    async *add({ file }) {
      const base = { id: Math.random().toString(36).slice(2), type: "image", name: file.name || "pasted image", contentType: file.type, file };
      yield { ...base, status: { type: "running", reason: "uploading", progress: 0 } };
      let done = uploads.get(file);
      // a failed upload is forgotten, so adding the same file again (Retry) uploads it again
      if (!done) uploads.set(file, (done = upload(file).then((r) => (r.id ? r : (uploads.delete(file), r)))));
      const { id, error = "Upload failed" } = await done;
      if (id) {
        ids.set(base.id, id);
        yield { ...base, status: { type: "requires-action", reason: "composer-send" } };
        return;
      }
      yield { ...base, status: { type: "incomplete", reason: "error", message: error } };
    },
    async remove(a) {
      ids.delete(a.id);
    },
    async send(a) {
      const id = ids.get(a.id);
      if (!id) throw new Error(`${a.name} was not uploaded`);
      return { ...a, status: { type: "complete" }, content: [{ type: "image", image: imageUrl(id) }] };
    },
  };
  return { adapter };
}

/** Composer image thumbnails, shown from the local file while (and after) it uploads. */
function ImageChip({ attachment }: { attachment: Attachment }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!attachment.file) return;
    const u = URL.createObjectURL(attachment.file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [attachment.file]);
  const retry = useContext(RetryContext);
  const st = attachment.status;
  const error = st.type === "incomplete" ? st.message || "Upload failed" : "";
  return (
    <span className={`cc-att${error ? " err" : st.type === "running" ? " up" : ""}`} title={error || (st.type === "running" ? "Uploading…" : attachment.name)}>
      {url && <img src={url} alt={attachment.name} />}
      {error && <button type="button" className="cc-retry" aria-label={"Retry " + attachment.name} onClick={() => retry(attachment.id)}>Retry</button>}
      <AttachmentPrimitive.Remove type="button" aria-label={"Remove " + attachment.name}>×</AttachmentPrimitive.Remove>
    </span>
  );
}

export function ComposerImages({ onRetry }: { onRetry: (id: string) => void }) {
  return (
    <RetryContext.Provider value={onRetry}>
      <div className="cc-atts" aria-label="Images sent with your message">
        <ComposerPrimitive.Attachments>{({ attachment }) => <ImageChip attachment={attachment} />}</ComposerPrimitive.Attachments>
      </div>
    </RetryContext.Provider>
  );
}

/** What the run is doing, from states the server reports; elapsed time shows once it is long. */
function RunStatus({ label, since }: { label: string; since?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!since) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [since]);
  const s = since ? Math.max(0, Math.floor((now - since) / 1000)) : 0;
  return (
    <div className="cc-run" role="status">
      {label}
      {s >= 10 ? <span aria-hidden="true"> · {s >= 60 ? `${Math.floor(s / 60)}m ` : ""}{s % 60}s</span> : null}
    </div>
  );
}

/** Scroll position of each chat left part-way up, for this page's lifetime. */
const scrollMemory = new Map<string, number>();

/** The transcript, rendered by assistant-ui; it reads the runtime `ChatPane` provides. */
export function ChatThread({
  items,
  running,
  onSuggestSlot,
  scrollKey,
  status,
}: {
  items: ChatItem[];
  running: boolean;
  onSuggestSlot?: (el: HTMLDivElement | null) => void;
  /** The conversation on screen; its scroll position is restored on return. */
  scrollKey?: string;
  status?: { label: string; since?: number } | null;
}) {
  const viewRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = viewRef.current, top = scrollKey ? scrollMemory.get(scrollKey) : undefined;
    if (!el || top === undefined) return;
    // after the viewport's own jump to the newest message
    const t = setTimeout(() => (el.scrollTop = top), 60);
    return () => clearTimeout(t);
  }, [scrollKey]);
  const empty = !visibleOf(items).length;
  const liveId = liveIdOf(items, running);
  return (
    <div className="cc-logwrap">
      {/* A new turn does not pull a reader away from older output; "Latest" brings them back. */}
      <ThreadPrimitive.Viewport ref={viewRef} onScroll={(e: React.UIEvent<HTMLDivElement>) => {
        const el = e.currentTarget;
        if (!scrollKey) return;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 8) scrollMemory.delete(scrollKey);
        else scrollMemory.set(scrollKey, el.scrollTop);
      }} className="cc-log" scrollToBottomOnRunStart={false} aria-live="polite" tabIndex={0} aria-label="Conversation">
        {empty ? (
          <div className="cc-empty">
            Ask the agent to change this design. Your project&apos;s files are edited directly and the preview reloads.
          </div>
        ) : (
          <ThreadPrimitive.Messages>
            {({ message }) => <Row message={message as never} liveId={liveId} />}
          </ThreadPrimitive.Messages>
        )}
        {status && <RunStatus {...status} />}
        <div className="cc-suggest" ref={onSuggestSlot} />
      </ThreadPrimitive.Viewport>
      <JumpToLatest />
    </div>
  );
}
