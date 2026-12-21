import { placementVersion } from "../src/board-layout";
import type { FlowFrame, FlowsData } from "./lib";

/**
 * Ordered, recoverable flow layout saves, kept apart from the viewer shell.
 *
 * Per flow it holds the last layout the server confirmed and the latest layout the
 * user wants. Only one write per flow is in flight; changes made meanwhile coalesce
 * into the next write, whose placementVersion is computed from the confirmed layout
 * (never from the optimistic one), so a stale drag is still rejected by the server.
 *
 * While an edit is unsaved, `confirmed` is the base it was made on: only a reply to
 * our own write or an explicit Reload / Keep mine may move it past someone else's
 * change. Anything else that differs from it is a conflict, which stays until resolved.
 */
export type SaveStatus = "saving" | "unsaved" | "conflict" | "invalid";
export type FlowSaveState = { status: SaveStatus; error?: string };
type Entry = {
  confirmed: FlowFrame[];
  pending: FlowFrame[] | null;
  /** The last write whose outcome is unknown: finding it on the server means the reply was lost. */
  sent: FlowFrame[] | null;
  /** A write or a recovery fetch is running; new edits only coalesce into `pending`. */
  busy: boolean;
  status: SaveStatus | null;
  error?: string;
  /** Clock value of the last confirmation; server data requested before it is stale. */
  settled: number;
  /** Server data arrived while busy and was not applied. */
  missed: boolean;
};
type Reply = { ok: true; frames: FlowFrame[] } | { ok: false; kind: "conflict" | "invalid" | "network"; error: string };
export type FlowTransport = {
  post: (id: string, body: { frames: FlowFrame[]; placementVersion: string }) => Promise<Reply>;
  get: (id: string) => Promise<FlowFrame[] | null | undefined>; // undefined: unreachable, null: flow gone
};

const same = (a: FlowFrame[], b: FlowFrame[]) => JSON.stringify(a) === JSON.stringify(b);

/** Default transport over the daemon's /__cd/flows API. 409 = placement conflict, other 4xx = validation. */
export const httpFlowTransport = (base = "/__cd/flows"): FlowTransport => ({
  async post(id, body) {
    let r: Response;
    try {
      r = await fetch(`${base}/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    } catch (e) {
      return { ok: false, kind: "network", error: "The viewer server could not be reached" };
    }
    const j = await r.json().catch(() => null);
    if (r.ok && j?.flow) return { ok: true, frames: j.flow.frames };
    if (r.status === 409) return { ok: false, kind: "conflict", error: j?.error || "The flow changed in another viewer" };
    if (r.status >= 400 && r.status < 500 && j?.error) return { ok: false, kind: "invalid", error: j.error };
    return { ok: false, kind: "network", error: j?.error || `Save failed (${r.status})` };
  },
  async get(id) {
    try {
      const r = await fetch(base);
      if (!r.ok) return undefined;
      const d = (await r.json()) as FlowsData;
      return d.flows.find((f) => f.id === id)?.frames ?? null;
    } catch {
      return undefined;
    }
  },
});

const UNREACHABLE = "The viewer server could not be reached";
const CHANGED = "The flow changed in another viewer";

export class FlowSaver {
  private flows = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  private clock = 0;
  constructor(private transport: FlowTransport) {}

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  private emit() {
    for (const fn of this.listeners) fn();
  }

  /** Take before requesting server data, and pass to receive() with the response. */
  stamp() {
    return this.clock;
  }

  private confirm(e: Entry, frames: FlowFrame[]) {
    e.confirmed = frames;
    e.sent = null;
    e.settled = ++this.clock;
  }
  private settle(e: Entry, frames: FlowFrame[]) {
    this.confirm(e, frames);
    e.pending = null;
    e.status = null;
    e.error = undefined;
  }
  private conflict(e: Entry) {
    e.status = "conflict";
    e.error = CHANGED;
  }

  /** Compare fresh server frames with unsaved work without ever adopting a foreign change as its base. */
  private reconcile(e: Entry, server: FlowFrame[]) {
    if (!e.pending) e.confirmed = server;
    else if (same(server, e.pending)) this.settle(e, server);
    else if (e.sent && same(server, e.sent)) this.confirm(e, server); // our write landed, newer edits remain
    else if (!same(server, e.confirmed)) this.conflict(e);
  }

  /** Server data arrived (GET or SSE echo). */
  receive(d: FlowsData, since = this.clock) {
    const ids = new Set(d.flows.map((f) => f.id));
    for (const id of [...this.flows.keys()]) if (!ids.has(id)) this.forget(id);
    for (const f of d.flows) {
      const e = this.flows.get(f.id);
      if (!e) { this.flows.set(f.id, { confirmed: f.frames, pending: null, sent: null, busy: false, status: null, settled: 0, missed: false }); continue; }
      if (e.settled > since) continue; // a delayed response from before a newer confirmation
      // While busy the disk may already hold our write; look again once it settles.
      if (e.busy) { e.missed = true; continue; }
      this.reconcile(e, f.frames);
    }
    this.emit();
  }

  /** The flows to render: server data with each flow's pending layout overlaid. */
  view(d: FlowsData): FlowsData {
    let changed = false;
    const flows = d.flows.map((f) => {
      const e = this.flows.get(f.id);
      const frames = e?.pending ?? e?.confirmed;
      if (!frames || frames === f.frames) return f;
      changed = true;
      return { ...f, frames };
    });
    return changed ? { flows } : d;
  }

  state(id: string): FlowSaveState | null {
    const e = this.flows.get(id);
    return e?.status ? { status: e.status, error: e.error } : null;
  }
  pendingCount() {
    return [...this.flows.values()].filter((e) => e.pending).length;
  }

  /** Resolves once no flow write is currently in flight (with a short safety cap so undo never hangs offline). */
  async waitIdle(timeoutMs = 2000) {
    const isBusy = () => [...this.flows.values()].some((e) => e.busy || (e.pending && e.status === "saving"));
    if (!isBusy()) return;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); unsub(); resolve(); };
      const timer = setTimeout(done, timeoutMs);
      const unsub = this.subscribe(() => { if (!isBusy()) done(); });
    });
  }

  /** After an outage: retry every write whose outcome is unknown. Conflicts stay for the user. */
  async recover() {
    await Promise.all([...this.flows.keys()].map((id) => this.retry(id)));
  }

  /**
   * Queue a layout. Intermediate layouts are dropped if a write is already in flight.
   * `previous` is the layout the edit started from: if that is no longer what is shown
   * (another viewer's change arrived mid-drag), writing it would undo that change.
   */
  save(id: string, frames: FlowFrame[], previous?: FlowFrame[]) {
    const e = this.flows.get(id);
    if (!e) return;
    const stale = previous && placementVersion(previous) !== placementVersion(e.pending ?? e.confirmed);
    e.pending = frames;
    if (stale) this.conflict(e);
    if (e.status === "conflict") return this.emit();
    // After an ambiguous failure the last write may have landed: retry refetches first.
    if (e.status === "unsaved") return void this.retry(id);
    // A new edit may correct a rejected one: it is written against the same base.
    e.status = "saving";
    e.error = undefined;
    this.emit();
    void this.flush(id);
  }

  private async flush(id: string) {
    const e = this.flows.get(id);
    if (!e || e.busy || !e.pending || e.status === "conflict" || e.status === "invalid") return;
    if (same(e.pending, e.confirmed)) { e.pending = null; e.status = null; e.error = undefined; this.emit(); return; }
    const sent = e.pending;
    e.busy = true;
    e.sent = sent;
    e.status = "saving";
    const r = await this.transport.post(id, { frames: sent, placementVersion: placementVersion(e.confirmed) });
    if (this.flows.get(id) !== e) return; // deleted meanwhile
    e.busy = false;
    // A stale edit made while this write was out keeps its conflict.
    const conflicted = (e.status as SaveStatus | null) === "conflict";
    if (r.ok) {
      this.confirm(e, r.frames);
      if (e.pending === sent) { e.pending = null; e.status = null; e.error = undefined; }
      this.emit();
      if (e.pending) void this.flush(id);
      else if (e.missed) void this.catchUp(id);
      return;
    }
    const f = r as Extract<Reply, { ok: false }>;
    if (f.kind !== "network") e.sent = null; // the server rejected it
    // Edited again while a rejected layout was out: try the newer one, once. The same payload is never resent.
    if (!conflicted && f.kind === "invalid" && e.pending !== sent) return void this.flush(id);
    if (!conflicted) { e.status = f.kind === "network" ? "unsaved" : f.kind; e.error = f.error; }
    this.emit();
  }

  /** Re-read server data that arrived during a write, in case it held a later change. */
  private async catchUp(id: string) {
    const e = this.flows.get(id);
    if (!e) return;
    e.missed = false;
    const since = this.clock;
    const server = await this.transport.get(id);
    if (this.flows.get(id) !== e || e.busy || e.settled > since || !server) return;
    this.reconcile(e, server);
    this.emit();
  }

  /** Fetch with the flow held busy, so edits and SSE data arriving meanwhile cannot start a second write. */
  private async fetchHeld(id: string, e: Entry) {
    e.busy = true;
    const server = await this.transport.get(id);
    if (this.flows.get(id) !== e) return false as const;
    e.busy = false;
    if (server === null) { this.forget(id); this.emit(); return false as const; }
    return server;
  }

  /**
   * Retry after an ambiguous failure. The last write may have landed (dropped reply),
   * so refetch first: a server at the pending layout is done; one still at the base, or
   * at what we last sent, gets the newest layout; anything else is a conflict.
   */
  async retry(id: string) {
    const e = this.flows.get(id);
    if (!e || !e.pending || e.busy || e.status !== "unsaved") return;
    e.status = "saving";
    this.emit();
    const server = await this.fetchHeld(id, e);
    if (server === false) return;
    if (server === undefined) { e.status = "unsaved"; e.error = UNREACHABLE; this.emit(); return; }
    this.reconcile(e, server);
    this.emit();
    await this.flush(id);
  }

  /** Conflict/invalid resolution: drop the local layout and show the server's. */
  async reload(id: string) {
    const e = this.flows.get(id);
    if (!e || e.busy || (e.status !== "conflict" && e.status !== "invalid")) return;
    const dropped = e.pending;
    const server = await this.fetchHeld(id, e);
    if (server === false) return;
    // Keep the layout when the server is unreachable, or when it was edited again after the click.
    if (server === undefined) e.error = UNREACHABLE;
    else if (e.pending === dropped) this.settle(e, server);
    this.emit();
    await this.flush(id); // a correction made during the fetch
  }

  /** Conflict resolution after comparing: write the local layout over the latest server layout. */
  async reapply(id: string) {
    const e = this.flows.get(id);
    if (!e || !e.pending || e.busy || e.status !== "conflict") return;
    const server = await this.fetchHeld(id, e);
    if (server === false) return;
    if (server === undefined) { e.error = UNREACHABLE; this.emit(); return; }
    this.confirm(e, server);
    e.status = "saving";
    e.error = undefined;
    await this.flush(id);
  }

  /** The flow was deleted: drop its state, so any reply still in flight is ignored. */
  forget(id: string) {
    this.flows.delete(id);
  }
}
