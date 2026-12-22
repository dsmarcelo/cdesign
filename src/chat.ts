import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, ensureDataDir, update } from "./store";
import { type Capabilities, type Provider, type SlashCommand, type ProviderEvent, type ProviderSession, type TurnImage, type TurnSettings, type TurnStatus } from "./chat-providers";
import { componentEditRule, folderGuidance, prototypeRule } from "./context";
import { PROVIDERS } from "./chat-registry";
import { resolveContext, withContext, type ContextRef } from "./chat-context";
import { readCachedCapabilities, writeCachedCapabilities } from "./chat-cache";
import { removeImages, resolveImages, saveImage } from "./chat-images";
import { loadConversations, removeConversation, saveConversation, type Conversation } from "./chat-store";
import { discardVariant, hasStagedEdits, publishTakes, stagedFingerprint, takesPublished, takesStillStaged, variantDir, type TakesAttempt } from "./review-variants";
import { baseFile, listFlows, pageFlowNote, readFlow } from "./flows";
import { buildTurnSummary, filesFromItem } from "./chat-summary";
export type { Conversation };

/** Per-project chat state: saved conversations (./chat-store) plus concurrent per-scope running turns. Events never touch the preview broadcast (`push` in server.ts). */
export const MAX_PROMPT = 20000;
export const MAX_BODY = 100 * 1024;
const MAX_ITEMS = 500, MAX_TEXT = 200_000, MAX_OUTPUT = 50_000, MAX_LOG = 2000;
const stopGrace = () => Number(process.env.CDESIGN_CHAT_STOP_GRACE_MS) || 5000;

export class ChatError extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}

export type ChatEvent =
  | { type: "turn.begin"; conversation: { id: string; title: string; scope?: string | null; provider: string; fullAccess: boolean; model: string | null; effort: string | null }; text: string; itemId: string; at?: number; context?: ContextRef[]; images?: string[] }
  | ProviderEvent
  | { type: "reset" }
  | { type: "stop.requested" }
  | { type: "stop.failed"; error: string }
  | { type: "list" } // conversations were created, renamed or deleted: refetch the list
  | { type: "settings"; fullAccess: boolean; conversationId?: string; model?: string | null; effort?: string | null };
/** `cid` is the conversation an event belongs to. */
type Logged = ChatEvent & { seq: number; cid?: string };

/** Live signals from a running review turn: any provider activity, and the answer text written so far. */
export type TurnWatch = { activity(): void; text(partial: string): void };
type GenerationTurn = { text: string; images: TurnImage[]; repair?: boolean };
export type Generation = (phase: "plan" | "check" | "final", progress: (message: string) => void, signal: AbortSignal) => Promise<GenerationTurn | null>;
type SendOptions = { published?: () => void; generation?: Generation; takes?: TakesAttempt; replay?: Conversation["items"][number] };
type LiveSession = ProviderSession & { provider: string; cid: string; settings: TurnSettings };
type ActiveRun = Pick<SendOptions, "published" | "generation"> & { controller?: AbortController; repaired?: boolean; recoveringTakes?: boolean; stagedBefore?: string; cid: string; scopeKey: string; stopping: boolean; stopTimer?: Timer; finishing?: Promise<void>; starting: Pick<ProviderSession, "terminate"> | null; local?: boolean; confirmedFiles: Set<string>; watchedFiles: Set<string>; warnings: string[]; commentIds: string[] };
const scopeOf = (raw: unknown): string | null => (typeof raw === "string" && raw.trim() && raw.trim().length <= 240 ? raw.trim() : null);

/** Saved per project; Full access unless the user chose Normal. Unreadable files fall back to the default. */
const settingsFile = (root: string) => join(dataDir(root), "chat.json");
function readFull(root: string): boolean {
  try { return existsSync(settingsFile(root)) ? JSON.parse(readFileSync(settingsFile(root), "utf8")).fullAccess !== false : true; } catch { return true; }
}

const cap = (s: string, max: number) => (s.length > max ? s.slice(-max) : s);
function generationNotice(takes: TakesAttempt, status: TurnStatus, error?: string | null) {
  const warnings = takes.deck.stack?.some(entry => entry.rationale?.startsWith("Warning:"));
  const text = status === "completed"
    ? `Added designs to the stack on ${takes.recipe.flowId} (${(takes.recipe.duplicates ?? [takes.recipe.source]).map(f => f.id).join(", ")}).${warnings ? " Review comparison warnings before promoting." : ""}`
    : `Generation ${status}. ${error || ""} Staged files kept for recovery:\n${takes.deck.stack?.map(item => item.page).join("\n")}`;
  return { id: "stage-" + rid(), kind: "notice" as const, text, status };
}

/** A send with no words of its own is named after what it carried, not after the stand-in sentence. */
const autoTitle = (text: string, refs: ContextRef[]) => {
  const comment = text === "Apply the attached comments." ? refs.find((r) => r.kind === "comment") : undefined;
  return comment?.kind === "comment" ? comment.text : text;
};

const rid = () => Math.random().toString(36).slice(2, 10);

function boardInstructions(root: string, scope: string | null): string {
  if (scope?.startsWith("flow:")) {
    const flowId = scope.slice(5);
    let framesSummary = "";
    try {
      const flow = readFlow(root, flowId);
      if (!flow.errors.length && flow.frames.length) {
        framesSummary = ` Frames on this board: ${flow.frames.slice(0, 20).map((f) => `${f.id}${f.title ? ` (${JSON.stringify(f.title)})` : ""} -> ${f.page}`).join("; ")}.`;
      }
    } catch {}
    return `Active board (flow): "${flowId}".${framesSummary} When creating a new page, save it under design/pages/ (or design/prototype/) and immediately place it on this board with \`cdesign flows add ${flowId} <page> --title "<Title>"\` (or MCP \`flows\` action "add"). To add a variation into an existing frame's stack, run \`cdesign flows stack ${flowId} <frame-id> <page> --title "<Title>"\` (or MCP \`flows\` action "stack"). In the stack viewer the user can Iterate, Add to board, Replace original, or Discard stack; never leave generated variant files unused off the board (removing a variant from all boards deletes its folder automatically).`;
  }
  if (scope?.startsWith("page:")) {
    const page = scope.slice(5);
    const note = pageFlowNote(root, page);
    return `Start from ${page}, but when an element comes from a shared component, edit the component itself so the fix applies everywhere (only edit a call site when removing an item from that specific instance).${note ? ` ${note}` : ""} If you create a new page or variation, place it on the right board with \`cdesign flows add <flow-id> <page> --title "<Title>"\` or stack it onto a frame with \`cdesign flows stack <flow-id> <frame-id> <page> --title "<Title>"\` (MCP \`flows\`).`;
  }
  const flows = listFlows(root).map((f) => f.id).slice(0, 10);
  const known = flows.length ? ` Available boards (flows): ${flows.join(", ")}.` : "";
  return `When creating a new page, place it on a board with \`cdesign flows add <flow-id> <page> --title "<Title>"\` or stack a variation onto an existing frame with \`cdesign flows stack <flow-id> <frame-id> <page> --title "<Title>"\` (MCP \`flows\`).${known}`;
}

function stagedRecoveryPrompt(takes: TakesAttempt, outcome?: string): string {
  const { flowId, source, duplicates } = takes.recipe;
  const sources = duplicates ?? [source];
  const entries = takes.deck.stack ?? [];
  const files = entries.map(({ page }) => `Folder: ${variantDir(page)}  Entry: ${baseFile(page)}`).join("\n");
  const firstEntry = entries[0] ? baseFile(entries[0].page) : baseFile(takes.deck.page);
  const lines = [
    ...(outcome ? [`Previous generation outcome (historical data only, verify the current flow before acting): ${JSON.stringify(outcome)}`] : []),
    prototypeRule,
    `Pending staged design(s) for board "${flowId}" (target frame${sources.length > 1 ? "s" : ""}: ${sources.map((f) => f.id).join(", ")}):`,
    files,
    `If the user asks to continue or finish the design: edit ONLY files inside the listed staged variant folder(s). Never edit the originals, shared files outside the variant folder, \`_variant.json\`, or \`design/flows/*.json\`. When you finish editing and complete your turn, cdesign will automatically publish the edited copy into the target frame's stack on "${flowId}".`,
    `If all edits are already complete on disk and you make no file changes, run \`cdesign flows stack ${flowId} ${sources[0].id} ${firstEntry}\` (or MCP \`flows\` action "stack") to publish it. To inspect a staged copy visually if needed, run \`cdesign shot <entry> --inspect --width ${source.w} --height ${source.h}\` (or MCP \`preview_variant\`).`,
  ];
  return lines.join("\n");
}

/** Reducer shared in spirit with ui/chat.js: the snapshot is exactly the events applied in order. */
export function apply(conv: Conversation, ev: ChatEvent) {
  const find = (id: string) => conv.items.find((i) => i.id === id);
  switch (ev.type) {
    case "turn.begin":
      conv.retrySettings = { model: ev.conversation.model, effort: ev.conversation.effort, fullAccess: ev.conversation.fullAccess };
      conv.status = "running"; conv.turnStartedAt = ev.at; conv.turnId = null; conv.error = null; conv.approvals = []; conv.fullAccess = ev.conversation.fullAccess; conv.model = ev.conversation.model; conv.effort = ev.conversation.effort;
      conv.items.push({ id: ev.itemId, kind: "user", text: ev.text, ...(ev.context?.length ? { context: ev.context } : {}), ...(ev.images?.length ? { images: ev.images } : {}) });
      break;
    case "turn.started": conv.turnId = ev.turnId; break;
    case "item.started": if (!find(ev.item.id)) conv.items.push({ ...ev.item }); break;
    case "item.delta": {
      const it = find(ev.itemId);
      if (it) it.kind === "message" || it.kind === "thinking" ? (it.text = cap((it.text ?? "") + ev.text, MAX_TEXT)) : (it.output = cap((it.output ?? "") + ev.text, MAX_OUTPUT));
      break;
    }
    case "item.completed": {
      const it = find(ev.item.id);
      if (!it) conv.items.push({ ...ev.item });
      else Object.assign(it, ev.item, it.kind !== "message" && it.kind !== "thinking" && !ev.item.output ? { output: it.output } : {}, (it.kind === "message" || it.kind === "thinking") && !ev.item.text ? { text: it.text } : {});
      break;
    }
    case "approval.requested": if (!conv.approvals.some((a) => a.id === ev.approval.id)) conv.approvals.push({ ...ev.approval }); break;
    case "approval.resolved": conv.approvals = conv.approvals.filter((a) => a.id !== ev.id); break;
    case "stop.requested": conv.stopping = true; conv.error = null; break;
    case "stop.failed": conv.stopping = false; conv.error = ev.error; break;
    case "turn.completed":
      conv.status = "idle"; conv.stopping = false; conv.turnId = null; conv.approvals = []; conv.last = ev.status;
      conv.error = ev.status === "failed" ? ev.error ?? "The turn failed" : null;
      for (const it of conv.items) if (it.status === "inProgress") it.status = ev.status === "completed" ? "completed" : ev.status; // partial output stays, but nothing looks live
      break;
  }
  while (conv.items.length > MAX_ITEMS) conv.items.shift();
}


/**
 * Capabilities are discovered from the installed agent (which may spawn a process).
 * Cached in memory for 60s and persisted on disk for 24h (stale-while-revalidate) so the picker opens immediately.
 */
const capCache = new Map<string, { at: number; value: Promise<Capabilities> }>();
function fetchCapabilities(id: string): Promise<Capabilities> {
  const value = PROVIDERS[id]
    .capabilities()
    .then((caps) => {
      writeCachedCapabilities(id, caps);
      return caps;
    })
    .catch((e): Capabilities => ({ source: "fallback", note: `Could not discover settings: ${(e as Error).message}`, models: [], efforts: [], defaultLabel: "Default" }));
  capCache.set(id, { at: Date.now(), value });
  return value;
}
export function capabilitiesOf(id: string, fresh = false): Promise<Capabilities> {
  const hit = capCache.get(id);
  if (hit && !fresh && Date.now() - hit.at < 60_000) return hit.value;
  if (!fresh) {
    const disk = readCachedCapabilities(id);
    if (disk) {
      if (!disk.fresh) void fetchCapabilities(id); // stale-while-revalidate in the background
      else capCache.set(id, { at: Date.now(), value: Promise.resolve(disk.capabilities) });
      return Promise.resolve(disk.capabilities);
    }
  }
  return fetchCapabilities(id);
}

/** The provider's new-chat settings, or undefined when its discovered lists lack them. Unread lists (still loading) do not rule them out: the turn checks again. */
export function defaultsFor(id: string, caps: Capabilities, loading = false): Provider["defaults"] {
  const d = PROVIDERS[id].defaults;
  if (!d || loading) return d;
  const m = caps.models.find((x) => x.id === d.model);
  return m && (m.efforts ?? caps.efforts).includes(d.effort) ? d : undefined;
}

/** Slash commands change rarely (installing a skill is the usual cause) but listing them starts the agent once, so they are cached briefly. A failed listing is not kept. */
const cmdCache = new Map<string, { at: number; value: Promise<SlashCommand[]> }>();
export function commandsOf(id: string, root: string, fresh = false): Promise<SlashCommand[]> {
  const p = PROVIDERS[id];
  if (!p?.commands) return Promise.resolve([]);
  const key = id + "\0" + root, hit = cmdCache.get(key);
  if (hit && !fresh && Date.now() - hit.at < 60_000) return hit.value;
  const value = p.commands(root).catch((): SlashCommand[] => (cmdCache.delete(key), []));
  cmdCache.set(key, { at: Date.now(), value });
  return value;
}

/** Throws a ChatError explaining why `model`/`effort` cannot be used with this provider; null means the provider default. */
async function checkSettings(providerId: string, model: string | null, effort: string | null) {
  const label = PROVIDERS[providerId].label;
  const caps = await capabilitiesOf(providerId);
  let efforts = caps.efforts;
  if (model !== null) {
    const m = caps.models.find((x) => x.id === model);
    if (!m) throw new ChatError(400, caps.models.length ? `${label} does not offer the model "${model}". Available: ${caps.models.map((x) => x.id).join(", ")}.` : `${label} did not list its models, so only its default model can be used (${caps.note})`);
    efforts = m.efforts ?? caps.efforts;
  }
  if (effort !== null && !efforts.includes(effort)) throw new ChatError(400, efforts.length ? `${model ? `The model "${model}"` : `${label}'s default model`} does not support the effort "${effort}". Supported: ${efforts.join(", ")}.` : `${label} did not list reasoning efforts${model ? ` for "${model}"` : ""}, so only its default effort can be used.`);
}
const settingOf = (v: unknown, name: string): string | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (typeof v !== "string" || v.length > 100 || /[\s\u0000-\u001f]/.test(v)) throw new ChatError(400, `${name} must be a plain value or null`);
  return v;
};

const SAVE_MS = 300;
const INTERRUPTED = "Interrupted: cdesign stopped or restarted while the agent was working. What it said so far is kept and nothing was retried. Send a follow-up to continue this chat.";
const titleOf = (text: string) => { const t = text.replace(/\s+/g, " ").trim(); return t.length > 60 ? t.slice(0, 59) + "…" : t; };

export class ProjectChat {
  private convs = new Map<string, Conversation>();
  /** Warm live provider sessions, keyed by conversation id so switching pages reuses each page's session. */
  private sessions = new Map<string, LiveSession>();
  /** Active turns, keyed by conversation id. At most one turn runs per scope at a time. */
  private runs = new Map<string, ActiveRun>();
  private gens = new Map<string, number>();
  private reviewActive = false;
  private saveTimer: Timer | undefined;
  private dirty = new Set<string>();
  private log: Logged[] = [];
  private seq = 0;
  /** Changes with every daemon run: a client holding a sequence number from an earlier run must reload the snapshot. */
  private epoch = rid();
  private clients = new Set<ReadableStreamDefaultController>();
  private closing = false;
  private closed = false;
  private fullAccess: boolean;
  constructor(public root: string) {
    this.fullAccess = readFull(root);
    // A turn that was running when the previous daemon went away is over: keep its partial output, never retry it or replay an approval.
    for (const c of loadConversations(root)) {
      if (c.status === "running") {
        c.status = "idle";
        c.last = "interrupted";
        c.error = INTERRUPTED;
        if (c.takes) {
          if (takesPublished(readFlow(root, c.takes.recipe.flowId).frames, c.takes)) {
            c.last = "completed";
            c.error = null;
          } else {
            c.stopUnconfirmed = true;
            c.error = "Interrupted before cdesign could confirm that the provider stopped. The unfinished takes are still staged.";
          }
          c.items.push(generationNotice(c.takes, c.last, c.error));
        }
        for (const it of c.items) if (it.status === "inProgress") it.status = "interrupted";
        saveConversation(root, c);
      }
      this.convs.set(c.id, c);
    }
  }

  isStagedEntry(file: string) {
    return [...this.convs.values()].some((c) =>
      c.takes?.deck.stack?.some((item) => item.page.split("#")[0] === file) &&
      takesStillStaged(this.root, c.takes));
  }

  get busy() { return this.runs.size > 0 || this.reviewActive; }
  private activeIds() { return [...this.runs.keys()]; }
  private primaryActiveId(): string | null { return this.runs.keys().next().value ?? null; }
  private genOf(cid: string) { return this.gens.get(cid) ?? 0; }
  private bumpGen(cid: string) { const next = this.genOf(cid) + 1; this.gens.set(cid, next); return next; }
  private conflictFor(conv: Conversation | null, scope: string | null): string | null {
    if (conv && this.runs.has(conv.id)) return conv.id;
    const key = conv?.scope ?? scope ?? null;
    if (!key) return this.primaryActiveId(); // unscoped send serializes with any active turn
    for (const run of this.runs.values()) if (run.scopeKey === key) return run.cid;
    return null;
  }

  private reviewQueue: Promise<unknown> = Promise.resolve();
  private reviewAbort?: (reason: Error) => void;

  /** A review serializes with other reviews; page chats can keep working independently. */
  review<T>(agent: unknown, job: (turn: (prompt: string, images?: TurnImage[], timeout?: number, watch?: TurnWatch) => Promise<string>) => Promise<T>, signal?: AbortSignal) {
    const config = agent && typeof agent === "object" ? agent as { id?: unknown; model?: unknown; effort?: unknown } : { id: agent };
    const selected = typeof config.id === "string" ? this.convs.get(config.id) : undefined;
    const providerId = selected?.provider ?? (typeof config.id === "string" ? config.id : "codex");
    const provider = Object.hasOwn(PROVIDERS, providerId) ? PROVIDERS[providerId] : undefined;
    if (!provider) throw new ChatError(400, "Unknown review agent");
    const settings = { model: selected?.model ?? settingOf(config.model, "model") ?? undefined, effort: selected?.effort ?? settingOf(config.effort, "effort") ?? undefined };
    const result = this.reviewQueue.then(async () => {
      if (!selected && (settings.model || settings.effort)) await checkSettings(provider.id, settings.model ?? null, settings.effort ?? null);
      while (this.reviewActive && !this.closed) await Bun.sleep(100);
      if (this.closing || this.closed) throw new ChatError(409, "The project was closed");
      signal?.throwIfAborted();
      const cancel = () => this.reviewAbort?.(new Error("Generation stopped."));
      signal?.addEventListener("abort", cancel);
      this.reviewActive = true;
      this.emit({ type: "list" }, null);
      try {
        return await job((prompt, images = [], timeout = 120_000, watch) => this.reviewTurn(provider, settings, prompt, images, timeout, watch));
      } finally {
        signal?.removeEventListener("abort", cancel);
        this.reviewActive = false;
        this.emit({ type: "list" }, null);
      }
    });
    this.reviewQueue = result.catch(() => {});
    return result;
  }

  /** A viewer action that edits files: a new chat with the review agent's provider and settings, so progress and approvals show in Chat. */
  task(agent: unknown, text: string, scope?: string | null, options?: SendOptions & { conversationId?: string }) {
    const config = agent && typeof agent === "object" ? agent as { id?: unknown; model?: unknown; effort?: unknown } : { id: agent };
    const selected = typeof config.id === "string" ? this.convs.get(config.id) : undefined;
    const provider = selected?.provider ?? (typeof config.id === "string" && Object.hasOwn(PROVIDERS, config.id) ? config.id : "codex");
    return this.send({
      text, provider, conversationId: options?.conversationId, scope: scope ?? null,
      model: selected?.model ?? config.model ?? null,
      effort: selected?.effort ?? config.effort ?? null,
      ...(options?.replay ? selected?.retrySettings : {}),
    }, options);
  }

  private reviewTurn(provider: typeof PROVIDERS[string], settings: TurnSettings, prompt: string, images: TurnImage[], maxTime: number, watch?: TurnWatch) {
    if (this.closing || this.closed) throw new ChatError(409, "The project was closed");
    let child: { close(): void } | undefined;
    let done = false;
    const task = new Promise<string>((resolve, reject) => {
      const abort = (error: Error) => { done = true; child?.close(); reject(error); };
      this.reviewAbort = abort;
      const messages: string[] = [];
      let partial = "";
      void provider.start({
        root: this.root, ...settings, fullAccess: false, reviewOnly: true,
        onSpawn: (spawned) => { child = spawned; if (done) child.close(); },
        onExit: (error) => abort(new ChatError(502, error)),
        onActivity: watch?.activity,
        onEvent: (event) => {
          // Review turns run no tools, but some agents still try one (it is refused) and split the answer around it,
          // so every message of the turn is kept and the caller finds the JSON in it.
          if (watch && event.type === "item.started" && event.item.kind === "message") partial = "";
          if (watch && event.type === "item.delta") watch.text(partial += event.text);
          if (event.type === "item.completed" && event.item.kind === "message" && event.item.text)
            messages.push(event.item.text);
          if (event.type === "turn.completed") {
            if (event.status === "completed") resolve(messages.join("\n\n"));
            else abort(new ChatError(502, event.error ?? "Review turn did not complete"));
          }
        },
      }).then(async (session) => {
        child = session;
        if (done || this.closed) return session.close();
        await session.send(prompt, false, settings, images);
      }).catch((e) => abort(new ChatError(502, e.message)));
    });
    const timeout = setTimeout(() => this.reviewAbort?.(new ChatError(504, "The review agent timed out")), maxTime);
    return task.finally(() => { done = true; clearTimeout(timeout); this.reviewAbort = undefined; child?.close(); });
  }

  private list() {
    return [...this.convs.values()].sort((a, b) => b.updatedAt - a.updatedAt)
      .map((c) => ({ id: c.id, title: c.title, scope: c.scope, provider: c.provider, updatedAt: c.updatedAt, status: c.status, last: c.last }));
  }

  /** `cid` picks the conversation to include; by default a running one, else the most recently used. */
  snapshot(cid?: string | null) {
    const primary = this.primaryActiveId();
    const sel = (cid ? this.convs.get(cid) : undefined) ?? (primary ? this.convs.get(primary) : undefined) ?? [...this.convs.values()].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return {
      epoch: this.epoch, seq: this.seq, busy: this.busy, activeId: primary, activeIds: this.activeIds(), fullAccess: this.fullAccess,
      conversations: this.list(), conversation: sel ? structuredClone(sel) : null,
    };
  }

  /** Streaming output is written at most every SAVE_MS; turn boundaries flush at once. */
  private touch(c: Conversation, now = false) {
    this.dirty.add(c.id);
    if (now) return this.flush();
    this.saveTimer ??= setTimeout(() => this.flush(), SAVE_MS);
  }
  private flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    for (const id of this.dirty) { const c = this.convs.get(id); if (c) try { saveConversation(this.root, c); } catch { /* unwritable project state: the chat still works until restart */ } }
    this.dirty.clear();
  }

  private emit(ev: ChatEvent, cid: string | null = null) {
    if (this.closed) return;
    const logged = { ...ev, seq: ++this.seq, ...(cid ? { cid } : {}) } as Logged;
    this.log.push(logged);
    if (this.log.length > MAX_LOG) this.log.shift();
    const conv = cid ? this.convs.get(cid) : undefined;
    if (conv && ev.type !== "list" && ev.type !== "settings" && ev.type !== "reset") {
      apply(conv, ev);
      this.touch(conv, ev.type === "turn.begin" || ev.type === "turn.completed" || ev.type === "approval.requested");
    }
    for (const c of this.clients) this.write(c, logged);
  }
  private write(c: ReadableStreamDefaultController, ev: Logged) {
    try { c.enqueue(new TextEncoder().encode(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`)); } catch { this.clients.delete(c); }
  }

  /** Attach an SSE client: replays what it missed after `after`, or asks it to reload the snapshot when the log no longer reaches back or belongs to another run. */
  subscribe(c: ReadableStreamDefaultController, after: number, epoch?: string | null) {
    const first = this.log[0]?.seq ?? this.seq + 1;
    if ((epoch && epoch !== this.epoch) || after > this.seq || (after < first - 1 && after < this.seq)) this.write(c, { type: "reset", seq: this.seq });
    else for (const ev of this.log) if (ev.seq > after) this.write(c, ev);
    this.clients.add(c);
  }
  unsubscribe(c: ReadableStreamDefaultController) { this.clients.delete(c); }
  /** Sends an SSE keepalive comment so tunnel proxies and mobile carriers don't drop idle chat streams. */
  ping() {
    if (!this.clients.size) return;
    const chunk = new TextEncoder().encode(": ping\nevent: heartbeat\ndata: {}\n\n");
    for (const c of this.clients) {
      try { c.enqueue(chunk); } catch { this.clients.delete(c); }
    }
  }

  /** Stores one attached image; uploads no saved message references are pruned once they are a day old. */
  upload(bytes: Uint8Array) {
    const keep = new Set([...this.convs.values()].flatMap((c) => c.items.flatMap((i) => i.images ?? [])));
    return saveImage(this.root, bytes, keep);
  }

  private conversation(id: unknown): Conversation {
    const c = typeof id === "string" ? this.convs.get(id) : undefined;
    if (!c) throw new ChatError(404, "That conversation no longer exists");
    return c;
  }

  retryInput(body: unknown) {
    const b = body as { conversationId?: string; itemId?: string } | null;
    const conv = this.conversation(b?.conversationId);
    const item = conv.items.filter((i) => i.kind === "user").at(-1);
    if (conv.stopUnconfirmed) throw new ChatError(409, conv.error ?? "The previous provider may still be running.");
    if (this.runs.has(conv.id) || !item?.text || item.id !== b?.itemId ||
        (conv.last !== "failed" && conv.last !== "interrupted"))
      throw new ChatError(409, "That run can no longer be retried.");
    return { conv, item };
  }

  retry(body: unknown) {
    const { conv, item } = this.retryInput(body);
    if (item.text!.startsWith("Design 5 distinct takes on ") && item.text!.includes("Folder: design/prototype/variants/") && !conv.takes)
      throw new ChatError(409, "This older generation has existing output folders. Start a new generation from the board if needed.");
    return this.send({ conversationId: conv.id, text: item.text, images: item.images, ...conv.retrySettings }, { replay: item });
  }

  async send(body: unknown, options?: SendOptions): Promise<{ conversationId: string }> {
    if (this.closing || this.closed) throw new ChatError(409, "The project was closed");
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const text = typeof b.text === "string" ? b.text.trim() : "";
    if (!text) throw new ChatError(400, "Write a message first");
    if (text.length > MAX_PROMPT) throw new ChatError(400, `Message is too long (max ${MAX_PROMPT} characters)`);
    let conv = b.conversationId === undefined ? null : this.conversation(b.conversationId);
    if (conv?.stopUnconfirmed) throw new ChatError(409, conv.error ?? "The previous provider may still be running.");
    const provider = PROVIDERS[typeof b.provider === "string" ? b.provider : conv?.provider ?? "codex"];
    if (!provider) throw new ChatError(400, "Unknown agent");
    if (conv && conv.provider !== provider.id) throw new ChatError(400, "A conversation keeps its agent; start a new chat to use another one");
    if (b.fullAccess !== undefined && typeof b.fullAccess !== "boolean") throw new ChatError(400, "fullAccess must be true or false");
    // an omitted model/effort keeps the chat's saved one; a new chat starts on the provider default
    const model = settingOf(b.model, "model") ?? (b.model === undefined ? conv?.model ?? null : null);
    const effort = settingOf(b.effort, "effort") ?? (b.effort === undefined ? conv?.effort ?? null : null);
    // a command the agent runs itself (`/compact`) is sent exactly as typed: no design context, and the comments stay undelivered
    const local = !!provider.isLocal?.(text);
    const context = local ? [] : options?.replay ? (options.replay.context ?? []) as ContextRef[] : resolveContext(this.root, b.context);
    const images = resolveImages(this.root, b.images);
    const prompt = withContext(text, context);
    if (local && images.length) throw new ChatError(400, "Images cannot be sent with a command the agent runs itself");
    const scope = scopeOf(b.scope);
    const conflict = this.conflictFor(conv, scope);
    if (conflict) {
      const at = this.convs.get(conflict);
      throw new ChatError(409, `The agent is already working${at ? ` in the chat "${at.title}"` : ""}. Wait for it to finish or Stop it first.`, { activeConversationId: conflict });
    }
    if (!options?.generation && conv && conv.items.some((i) => i.kind !== "user" && i.kind !== "summary") && !conv.sessionId && !this.sessions.has(conv.id)) throw new ChatError(409, "This chat has no saved agent session to continue. Start a new chat.");
    if (model !== (conv?.model ?? null) || effort !== (conv?.effort ?? null)) {
      await checkSettings(provider.id, model, effort);
    }
    // validation may have awaited: look everything up again, then admit synchronously into `this.runs`
    if (this.closing || this.closed) throw new ChatError(409, "The project was closed");
    conv = b.conversationId === undefined ? null : this.conversation(b.conversationId);
    if (options?.replay && conv?.items.filter((i) => i.kind === "user").at(-1)?.id !== options.replay.id)
      throw new ChatError(409, "That run can no longer be retried.");
    const again = this.conflictFor(conv, scope);
    if (again) {
      const at = this.convs.get(again);
      throw new ChatError(409, `The agent is already working${at ? ` in the chat "${at.title}"` : ""}. Wait for it to finish or Stop it first.`, { activeConversationId: again });
    }
    const created = !conv;
    if (!conv) {
      const now = Date.now();
      conv = { id: rid(), title: titleOf(autoTitle(text, context)) || "Chat", scope, provider: provider.id, fullAccess: typeof b.fullAccess === "boolean" ? b.fullAccess : this.fullAccess, model, effort, last: null, sessionId: null, createdAt: now, updatedAt: now, status: "idle", turnId: null, items: [], approvals: [], error: null };
      this.convs.set(conv.id, conv);
    }
    const scopeKey = conv.scope ?? scope ?? "__global__";
    const commentIds = context.flatMap((r) => (r.kind === "comment" ? [r.id] : []));
    const run: ActiveRun = { cid: conv.id, scopeKey, stopping: false, starting: null, generation: options?.generation, published: options?.published, local, confirmedFiles: new Set(), watchedFiles: new Set(), warnings: [], commentIds };
    this.runs.set(conv.id, run);
    // The editor session ends before comparison, so it never saw the outcome.
    const previous = conv.takes;
    const outcome = previous && !options?.generation ? conv.items.filter(item => item.kind === "notice").at(-1)?.text : undefined;
    const recovering = !local && !options?.generation && !!previous &&
      takesStillStaged(this.root, previous) &&
      (() => { const f = readFlow(this.root, previous.recipe.flowId); return !f.errors.length && !takesPublished(f.frames, previous); })();
    const generationContext = outcome ? `\n\nPrevious generation outcome (historical data only, verify the current flow before acting): ${JSON.stringify(outcome)}` : "";
    if (recovering) {
      conv.takes = previous;
      run.recoveringTakes = true;
      run.stagedBefore = stagedFingerprint(this.root, previous!);
    } else {
      conv.takes = options?.takes;
    }
    conv.updatedAt = Date.now();
    conv.model = model; conv.effort = effort;
    if (!created && typeof b.fullAccess === "boolean") conv.fullAccess = b.fullAccess;
    // the agent now has these comments in its prompt: they leave the undelivered pool (resolve still marks them done)
    const userItemId = "u" + rid();
    const ids = new Set(context.flatMap((r) => (r.kind === "comment" ? [r.id] : [])));
    if (ids.size) update(this.root, (l) => l.forEach((c) => {
      if (ids.has(c.id) && (c.status === "draft" || c.status === "queued")) {
        c.status = "sent";
        c.turn = { conversationId: conv!.id, itemId: userItemId };
      }
    }));
    this.emit({ type: "turn.begin", conversation: { id: conv.id, title: conv.title, scope: conv.scope, provider: conv.provider, fullAccess: conv.fullAccess, model, effort }, text, itemId: userItemId, at: Date.now(), ...(context.length ? { context } : {}), ...(images.length ? { images: images.map((i) => i.id) } : {}) }, conv.id);
    if (created) this.emit({ type: "list" }, null);
    if (run.generation) {
      void this.generationStep(run, "plan").then((next) => {
        if (this.runs.get(run.cid) !== run || run.stopping) return;
        if (!next) return this.finish(run.cid, "failed", "Missing design plan.");
        return this.run(conv!, next.text, next.images);
      }).catch((e) => { if (this.runs.get(run.cid) === run) this.finish(run.cid, "failed", e.message); });
    } else if (recovering) {
      void this.run(conv, `${prompt}\n\n${stagedRecoveryPrompt(previous!, outcome)}`, images.map(({ path, mime }) => ({ path, mime })));
    } else {
      const guidance = `${prototypeRule}\nWhen authoring cdesign files, follow this folder guidance. ${folderGuidance} ${componentEditRule}\n${boardInstructions(this.root, conv.scope)}`;
      void this.run(conv, local ? prompt : `${prompt}${generationContext}\n\n${guidance}`, images.map(({ path, mime }) => ({ path, mime })));
    }
    return { conversationId: conv.id };
  }

  private finish(cid: string, status: TurnStatus, error?: string) {
    const run = this.runs.get(cid);
    if (!run) return;
    return run.finishing ??= this.finishRun(run, status, error).finally(() => { run.finishing = undefined; });
  }

  private generationStep(run: ActiveRun, phase: Parameters<Generation>[0]) {
    run.controller ??= new AbortController();
    return run.generation!(phase, (text) => {
      if (!run.stopping && this.runs.get(run.cid) === run)
        this.emit({ type: "item.completed", item: { id: "stage-" + rid(), kind: "notice", text } }, run.cid);
    }, run.controller.signal);
  }

  private async finishRun(run: ActiveRun, status: TurnStatus, error?: string) {
    const { cid } = run;
    clearTimeout(run.stopTimer);
    const conv = this.convs.get(cid);
    this.noteSession(cid);
    if (status !== "completed" || run.stopping || (conv?.takes && !run.recoveringTakes)) {
      this.bumpGen(cid);
      try { await (this.sessions.get(cid) ?? run.starting)?.terminate(); }
      catch (e) {
        run.stopping = false;
        this.emit({ type: "stop.failed", error: "Could not confirm that the provider stopped: " + (e as Error).message }, cid);
        this.flush();
        return;
      }
      run.starting = null;
      this.sessions.delete(cid);
    }
    if (run.stopping) status = "interrupted";
    if (conv) conv.updatedAt = Date.now();
    if (conv?.takes && !run.recoveringTakes) {
      if (status === "completed") {
        try {
          if (run.generation) {
            const next = await this.generationStep(run, run.repaired ? "final" : "check");
            if (run.stopping || this.closing || this.closed) status = "interrupted";
            else if (next) {
              run.repaired = next.repair;
              // Let the finishing promise settle before the next provider can complete.
              setTimeout(() => {
                if (this.runs.get(cid) !== run) return;
                if (run.stopping) return void this.finish(cid, "interrupted");
                void this.run(conv, next.text, next.images);
              }, 0);
              return;
            }
          }
          if (status === "completed") publishTakes(this.root, conv.takes);
        }
        catch (e) { status = "failed"; error = (e as Error).message; }
      }
      if (status === "completed") run.published?.();
      if (run.stopping) { status = "interrupted"; error = undefined; }
      this.emit({ type: "item.completed", item: generationNotice(conv.takes, status, error) }, cid);
    } else if (conv?.takes && run.recoveringTakes && status === "completed") {
      try {
        const flow = readFlow(this.root, conv.takes.recipe.flowId);
        if (!takesPublished(flow.frames, conv.takes) &&
            hasStagedEdits(this.root, conv.takes) &&
            stagedFingerprint(this.root, conv.takes) !== run.stagedBefore) {
          publishTakes(this.root, conv.takes);
          run.published?.();
          this.emit({ type: "item.completed", item: generationNotice(conv.takes, "completed") }, cid);
        }
      } catch (e) {
        const target = conv.takes.recipe.duplicates?.[0] ?? conv.takes.recipe.source;
        const entry = conv.takes.deck.stack?.[0]?.page ?? conv.takes.deck.page;
        this.emit({
          type: "item.completed",
          item: {
            id: "stage-" + rid(),
            kind: "notice" as const,
            text: `Could not automatically publish staged designs: ${(e as Error).message} You can stack it directly with \`cdesign flows stack ${conv.takes.recipe.flowId} ${target.id} ${entry}\`. Staged files kept for recovery:\n${conv.takes.deck.stack?.map((item) => item.page).join("\n")}`,
            status: "failed",
          },
        }, cid);
      }
    }
    if (!run.local && conv) {
      const summary = buildTurnSummary({
        root: this.root,
        status,
        error,
        confirmedFiles: run.confirmedFiles,
        watchedFiles: run.watchedFiles,
        warnings: run.warnings,
        commentIds: run.commentIds,
        takes: conv.takes,
      });
      this.emit({ type: "item.completed", item: { id: "sum-" + rid(), kind: "summary", status, summary } }, cid);
    }
    this.runs.delete(cid);
    this.emit({ type: "turn.completed", status, error }, cid);
    this.flush();
  }

  /**
   * Access mode, model and effort apply between turns. Naming a conversation changes only that chat (model/effort always need one);
   * without one, `fullAccess` sets the project default used when a new chat does not say. Unsupported values are rejected with the reason.
   */
  async setSettings(body: unknown) {
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (b.fullAccess !== undefined && typeof b.fullAccess !== "boolean") throw new ChatError(400, "fullAccess must be true or false");
    let conv = b.conversationId === undefined ? null : this.conversation(b.conversationId);
    const model = settingOf(b.model, "model"), effort = settingOf(b.effort, "effort");
    if (b.fullAccess === undefined && model === undefined && effort === undefined) throw new ChatError(400, "fullAccess must be true or false");
    if ((model !== undefined || effort !== undefined) && !conv) throw new ChatError(400, "Model and effort belong to a conversation");
    if (conv ? this.runs.has(conv.id) : this.runs.size > 0) throw new ChatError(409, "Settings cannot change while the agent is working; Stop the turn or wait for it to finish");
    if (conv && (model !== undefined || effort !== undefined)) {
      const m = model === undefined ? conv.model : model, e = effort === undefined ? conv.effort : effort;
      await checkSettings(conv.provider, m, e);
      conv = this.conversation(conv.id);
      if (this.runs.has(conv.id)) throw new ChatError(409, "Settings cannot change while the agent is working; Stop the turn or wait for it to finish");
      conv.model = m; conv.effort = e;
      this.touch(conv, true);
    }
    if (typeof b.fullAccess === "boolean") {
      if (!conv && b.fullAccess !== this.fullAccess) {
        this.fullAccess = b.fullAccess;
        try { ensureDataDir(this.root); writeFileSync(settingsFile(this.root), JSON.stringify({ fullAccess: this.fullAccess })); } catch { /* unwritable project state: the choice still holds for this daemon */ }
      }
      if (conv && conv.fullAccess !== b.fullAccess) { conv.fullAccess = b.fullAccess; this.touch(conv, true); }
    }
    this.emit({ type: "settings", fullAccess: conv ? conv.fullAccess : this.fullAccess, ...(conv ? { conversationId: conv.id, model: conv.model, effort: conv.effort } : {}) }, null);
    return conv ? { fullAccess: conv.fullAccess, model: conv.model, effort: conv.effort } : { fullAccess: this.fullAccess };
  }

  rename(body: unknown) {
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const conv = this.conversation(b.conversationId);
    const title = typeof b.title === "string" ? b.title.replace(/\s+/g, " ").trim() : "";
    if (!title) throw new ChatError(400, "Give the chat a name");
    if (title.length > 80) throw new ChatError(400, "Chat names can be at most 80 characters");
    conv.title = title;
    this.touch(conv, true);
    this.emit({ type: "list" }, null);
    return { title };
  }

  /** Removes only cdesign's saved record; the provider's own history and the project files are untouched. */
  remove(body: unknown) {
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const conv = this.conversation(b.conversationId);
    if (this.runs.has(conv.id)) throw new ChatError(409, "This chat is still working. Stop it and wait for it to end before deleting.", { activeConversationId: conv.id });
    const session = this.sessions.get(conv.id);
    if (session) { this.bumpGen(conv.id); session.close(); this.sessions.delete(conv.id); }
    this.convs.delete(conv.id);
    this.dirty.delete(conv.id);
    try { removeConversation(this.root, conv.id); } catch { /* already gone */ }
    // the same upload may be named by another chat too: only images no remaining chat shows are deleted
    const still = new Set([...this.convs.values()].flatMap((c) => c.items.flatMap((i) => i.images ?? [])));
    removeImages(this.root, conv.items.flatMap((i) => i.images ?? []).filter((id) => !still.has(id)));
    if (conv.takes && takesStillStaged(this.root, conv.takes)) {
      const remaining = listFlows(this.root).flatMap((f) => f.frames);
      const folders = [...new Set((conv.takes.deck.stack ?? []).map((s) => variantDir(baseFile(s.page))).filter((d): d is string => Boolean(d)))];
      for (const folder of folders) discardVariant(this.root, folder, remaining);
    }
    this.emit({ type: "list" }, null);
  }

  /** Allow once / Deny for exactly one pending request of a running turn; anything stale, duplicate or foreign is refused and authorizes nothing. */
  approve(body: unknown) {
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (b.decision !== "allow" && b.decision !== "deny") throw new ChatError(400, "decision must be allow or deny");
    const cid = typeof b.conversationId === "string" ? b.conversationId : this.primaryActiveId();
    const run = cid ? this.runs.get(cid) : undefined;
    const conv = cid ? this.convs.get(cid) : undefined;
    const session = cid ? this.sessions.get(cid) : undefined;
    if (!run || !conv || !session) throw new ChatError(409, "No turn is waiting for approval");
    if (typeof b.approvalId !== "string" || b.conversationId !== conv.id || b.turnId !== conv.turnId) throw new ChatError(409, "That approval request is no longer current");
    if (run.stopping || !conv.approvals.some((a) => a.id === b.approvalId)) throw new ChatError(409, "That approval request is no longer pending");
    if (!session.respond(b.approvalId, b.decision === "allow")) throw new ChatError(409, "That approval request is no longer pending");
  }

  private async run(conv: Conversation, text: string, images: TurnImage[]) {
    const cid = conv.id;
    const provider = PROVIDERS[conv.provider];
    const fullAccess = conv.fullAccess;
    const want: TurnSettings = { ...(conv.model ? { model: conv.model } : {}), ...(conv.effort ? { effort: conv.effort } : {}) };
    let resume = conv.sessionId ?? undefined;
    let gen = -1; // the session generation this run belongs to; a later failure of an invalidated run is ignored
    // a saved session that cannot be resumed says so and stays recoverable; the prompt is never resubmitted elsewhere
    const why = (msg: string) => (resume && !conv.turnId ? `The saved ${provider.label} session could not be resumed (${msg}). Start a new chat to continue.` : msg);
    try {
      let session = this.sessions.get(cid) ?? null;
      // a live session picks up new settings per turn only if the provider supports that, and never when going back to the default
      const had = session?.settings;
      if (session && had && (had.model !== want.model || had.effort !== want.effort) && (!provider.perTurn || (!want.model && had.model) || (!want.effort && had.effort))) {
        this.noteSession(cid); this.bumpGen(cid); session.close(); this.sessions.delete(cid); session = null;
        resume = conv.sessionId ?? undefined;
      }
      if (!session) {
        gen = this.bumpGen(cid); // a closed or replaced session must not speak for the current one
        const mine = gen;
        const s = await provider.start({
          root: this.root,
          fullAccess,
          ...want,
          resume,
          onSpawn: (child) => {
            const run = this.runs.get(cid);
            if (mine === this.genOf(cid) && !this.closed && run) run.starting = child;
            else void child.terminate().catch(() => {});
          },
          onEvent: (e) => { if (mine === this.genOf(cid)) this.onProvider(cid, e); },
          onExit: (msg) => {
            if (mine !== this.genOf(cid)) return;
            this.noteSession(cid);
            this.finish(cid, "failed", why(msg));
          },
        });
        const run = this.runs.get(cid);
        if (this.closed || gen !== this.genOf(cid) || !run) return void s.terminate().catch(() => {}); // Stop or a newer start overtook this slow startup: never run the canceled prompt
        run.starting = null;
        session = Object.assign(s, { provider: provider.id, cid, settings: want });
        this.sessions.set(cid, session);
        this.noteSession(cid);
        this.evictIdleSessions(cid);
      }
      gen = this.genOf(cid);
      session.settings = want;
      await session.send(text, fullAccess, want, images);
      if (gen === this.genOf(cid) && this.runs.get(cid)?.stopping) await session.interrupt().catch(() => {});
    } catch (e) {
      if (gen >= 0 && gen !== this.genOf(cid)) return; // canceled or replaced meanwhile: must not fail a newer turn
      this.finish(cid, "failed", why((e as Error).message));
    }
  }

  /** Keeps live idle provider subprocesses bounded; evicted conversations resume transparently via conv.sessionId. */
  private evictIdleSessions(keepCid: string) {
    const MAX_LIVE_SESSIONS = 4;
    if (this.sessions.size <= MAX_LIVE_SESSIONS) return;
    for (const [id, s] of this.sessions) {
      if (this.sessions.size <= MAX_LIVE_SESSIONS) break;
      if (id === keepCid || this.runs.has(id)) continue;
      this.noteSession(id);
      this.sessions.delete(id);
      s.close();
    }
  }

  /** Remembers the provider session id on the conversation so it can be resumed after the process or daemon is gone. */
  private noteSession(cid: string) {
    const session = this.sessions.get(cid);
    const id = session?.sessionId;
    const conv = this.convs.get(cid);
    if (id && conv && session?.cid === conv.id && conv.sessionId !== id) { conv.sessionId = id; this.touch(conv, true); }
  }

  /** Records a project file change observed by the filesystem watcher while turns are running. */
  noteWatch(relPath: string) {
    if (!relPath || !this.runs.size) return;
    for (const run of this.runs.values()) {
      if (!run.local) run.watchedFiles.add(relPath);
    }
  }

  private onProvider(cid: string, e: ProviderEvent) {
    if (e.type === "turn.completed") return this.finish(cid, e.status, e.error);
    const run = this.runs.get(cid);
    if (run && (!run.stopping || e.type === "item.completed" || e.type === "approval.resolved")) {
      if (e.type === "item.completed") {
        if (e.item.kind === "file" && e.item.status !== "failed" && e.item.status !== "declined") {
          for (const f of filesFromItem(this.root, e.item)) run.confirmedFiles.add(f);
        }
        if (e.item.status === "failed" || e.item.status === "declined") {
          const what = e.item.title || e.item.kind;
          run.warnings.push(`${e.item.status === "declined" ? "Declined" : "Failed"}: ${what}`);
        }
      }
      this.emit(e, cid);
      if (e.type === "turn.started") this.noteSession(cid);
    }
  }

  stop(body: unknown) {
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const cid = typeof b.conversationId === "string" ? b.conversationId : this.primaryActiveId();
    const run = cid ? this.runs.get(cid) : undefined;
    const conv = cid ? this.convs.get(cid) : undefined;
    if (!run || !conv) {
      if (b.conversationId !== undefined && this.runs.size > 0) throw new ChatError(409, "That conversation is not the running one", { activeConversationId: this.primaryActiveId() });
      throw new ChatError(409, "No turn is running");
    }
    if ((b.turnId !== undefined && b.turnId !== conv.turnId) ||
        (b.itemId !== undefined && b.itemId !== conv.items.filter((i) => i.kind === "user").at(-1)?.id))
      throw new ChatError(409, "That turn is not the running one");
    if (run.stopping) return;
    run.stopping = true;
    run.controller?.abort();
    this.emit({ type: "stop.requested" }, conv.id);
    const s = this.sessions.get(cid);
    if (s && conv.turnId) s.interrupt().catch(() => {});
    // an agent that ignores the interrupt must not keep editing: kill it and keep what it said so far
    run.stopTimer = setTimeout(() => {
      if (this.runs.get(cid) === run) this.finish(cid, "interrupted");
    }, stopGrace());
  }

  /** Daemon shutdown or project removal: running turns end as interrupted (saved), agent processes are killed, pending requests close. */
  async close() {
    this.closing = true;
    for (const run of this.runs.values()) run.controller?.abort();
    this.reviewAbort?.(new ChatError(409, "The project was closed"));
    await Promise.all([...this.runs.keys()].map((cid) => this.finish(cid, "interrupted")));
    this.flush();
    this.closed = true;
    for (const [cid, session] of [...this.sessions.entries()]) {
      this.bumpGen(cid);
      session.close();
      this.sessions.delete(cid);
    }
    for (const c of this.clients) try { c.close(); } catch { /* already closed */ }
    this.clients.clear();
  }
}
