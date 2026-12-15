import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  AttachmentPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  useThreadViewport,
  type AppendMessage,
  type Attachment,
  type AttachmentAdapter,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import remarkGfm from "remark-gfm";

/** One transcript entry as the chat server stores it (`conv.items`). */
export type ChatItem = { id: string; kind: string; text?: string; output?: string; status?: string; context?: unknown; images?: string[] };

export const imageUrl = (id: string) => "/__cd/chat/image/" + encodeURIComponent(id);
/** The upload id a sent attachment carries in its image part; it survives a refused send that hands the image back. */
export const imageIdOf = (content: readonly { type: string; image?: string }[] | undefined) => {
  const url = content?.find((p) => p.type === "image")?.image;
  return url?.startsWith("/__cd/chat/image/") ? decodeURIComponent(url.slice("/__cd/chat/image/".length)) : undefined;
};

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
  const custom = { kind: it.kind, status: it.status ?? "", images: it.images ?? [] };
  const text = it.text ?? "";
  if (it.kind === "user") return { id: it.id, role: "user", content: [{ type: "text", text }], metadata: { custom } };
  if (it.kind === "notice") return { id: it.id, role: "system", content: [{ type: "text", text }], metadata: { custom } };
  return {
    id: it.id,
    role: "assistant",
    content: [it.kind === "thinking" ? { type: "reasoning", text } : { type: "text", text }],
    status: live ? { type: "running" } : { type: "complete", reason: "stop" },
    metadata: { custom },
  };
}

function Row({ message, liveId }: { message: { id: string; metadata: { custom: Record<string, unknown> } }; liveId: string | null }) {
  const { kind, status, images } = message.metadata.custom as { kind: string; status: string; images: string[] };
  const live = message.id === liveId;
  if (kind === "thinking") {
    return (
      <details className={`cc-thinking${live ? " live" : ""}`} open={live}>
        <summary>{live ? "Thinking…" : "Thought process"}</summary>
        <div className="cc-thinking-body">
          <MessagePrimitive.Parts components={{ Reasoning: PlainText }} />
        </div>
      </details>
    );
  }
  return (
    <div className={`cc-msg ${kind}${live ? " live" : ""}`} data-status={kind === "notice" ? status : undefined}>
      <MessagePrimitive.Parts components={{ Text: kind === "message" ? MarkdownText : PlainText }} />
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
}

function JumpToLatest() {
  const atBottom = useThreadViewport((s) => s.isAtBottom);
  return (
    <ThreadPrimitive.ScrollToBottom className="cc-jump" behavior="instant" hidden={atBottom} title="Scroll to the newest message">
      ↓ Latest
    </ThreadPrimitive.ScrollToBottom>
  );
}

const visibleOf = (items: ChatItem[]) =>
  items.filter((it) => it.kind === "user" || it.kind === "message" || it.kind === "thinking" || it.kind === "notice");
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
  const adapter: AttachmentAdapter = {
    accept: IMAGE_TYPES.join(","),
    async *add({ file }) {
      const base = { id: Math.random().toString(36).slice(2), type: "image", name: file.name || "pasted image", contentType: file.type, file };
      yield { ...base, status: { type: "running", reason: "uploading", progress: 0 } };
      let error = "Could not reach cdesign";
      try {
        const r = await fetch("/__cd/chat/image", { method: "POST", headers: { "content-type": file.type }, body: file });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.id) {
          ids.set(base.id, j.id);
          yield { ...base, status: { type: "requires-action", reason: "composer-send" } };
          return;
        }
        error = j.error || "Upload failed";
      } catch {}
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
  const st = attachment.status;
  const error = st.type === "incomplete" ? st.message || "Upload failed" : "";
  return (
    <span className={`cc-att${error ? " err" : st.type === "running" ? " up" : ""}`} title={error || (st.type === "running" ? "Uploading…" : attachment.name)}>
      {url && <img src={url} alt={attachment.name} />}
      <AttachmentPrimitive.Remove type="button" aria-label={"Remove " + attachment.name}>×</AttachmentPrimitive.Remove>
    </span>
  );
}

export function ComposerImages() {
  return (
    <div className="cc-atts" aria-label="Images sent with your message">
      <ComposerPrimitive.Attachments>{({ attachment }) => <ImageChip attachment={attachment} />}</ComposerPrimitive.Attachments>
    </div>
  );
}

/** The transcript, rendered by assistant-ui; it reads the runtime `ChatPane` provides. */
export function ChatThread({
  items,
  running,
  onSuggestSlot,
}: {
  items: ChatItem[];
  running: boolean;
  onSuggestSlot?: (el: HTMLDivElement | null) => void;
}) {
  const empty = !visibleOf(items).length;
  const liveId = liveIdOf(items, running);
  return (
    <div className="cc-logwrap">
      {/* A new turn does not pull a reader away from older output; "Latest" brings them back. */}
      <ThreadPrimitive.Viewport className="cc-log" scrollToBottomOnRunStart={false} aria-live="polite" tabIndex={0} aria-label="Conversation">
        {empty ? (
          <div className="cc-empty">
            Ask the agent to change this design. Your project&apos;s files are edited directly and the preview reloads.
          </div>
        ) : (
          <ThreadPrimitive.Messages>
            {({ message }) => <Row message={message as never} liveId={liveId} />}
          </ThreadPrimitive.Messages>
        )}
        <div className="cc-suggest" ref={onSuggestSlot} />
      </ThreadPrimitive.Viewport>
      <JumpToLatest />
    </div>
  );
}
