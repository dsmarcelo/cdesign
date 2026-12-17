import { placementVersion } from "../src/board-layout";
import type { FlowFrame, FlowsData } from "./lib";

/**
 * Ordered, recoverable flow layout saves, kept apart from the viewer shell.
 *
 * Per flow it holds the last layout the server confirmed and the latest layout the
 * user wants. Only one write per flow is in flight; changes made meanwhile coalesce
 * into the next write, whose placementVersion is computed from the confirmed layout
 * (never from the optimistic one), so a stale drag is still rejected by the server.
 */
export type SaveStatus = "saving" | "unsaved" | "conflict" | "invalid";
export type FlowSaveState = { status: SaveStatus; error?: string };
type Entry = {
  confirmed: FlowFrame[];
  pending: FlowFrame[] | null;
  inflight: boolean;
  status: SaveStatus | null;
  error?: string;
  /** Bumped on forget/reload so replies to older writes are ignored. */
  gen: number;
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

export class FlowSaver {
  private flows = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  constructor(private transport: FlowTransport) {}

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  private emit() {
    for (const fn of this.listeners) fn();
  }

  /** Server data arrived (GET or SSE echo). Confirms layouts and reconciles pending work. */
  receive(d: FlowsData) {
    const ids = new Set(d.flows.map((f) => f.id));
    for (const id of [...this.flows.keys()]) if (!ids.has(id)) this.forget(id);
    for (const f of d.flows) {
      const e = this.flows.get(f.id);
      if (!e) { this.flows.set(f.id, { confirmed: f.frames, pending: null, inflight: false, status: null, gen: 0 }); continue; }
      // While a write is in flight the disk may already hold it; the reply settles confirmed.
      if (e.inflight) continue;
      e.confirmed = f.frames;
      if (e.pending && same(e.pending, f.frames)) { e.pending = null; e.status = null; e.error = undefined; }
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

  /** Queue a layout. Intermediate layouts are dropped if a write is already in flight. */
  save(id: string, frames: FlowFrame[]) {
    const e = this.flows.get(id);
    if (!e) return;
    const prior = e.status;
    e.pending = frames;
    if (prior === "conflict" || prior === "invalid") return this.emit();
    // After an ambiguous failure the last write may have landed: retry refetches first.
    if (prior === "unsaved" && !e.inflight) return void this.retry(id);
    e.status = "saving";
    this.emit();
    void this.flush(id);
  }

  private async flush(id: string) {
    const e = this.flows.get(id);
    if (!e || e.inflight || !e.pending) return;
    if (same(e.pending, e.confirmed)) { e.pending = null; e.status = null; this.emit(); return; }
    const sent = e.pending, gen = e.gen;
    e.inflight = true;
    e.status = "saving";
    const r = await this.transport.post(id, { frames: sent, placementVersion: placementVersion(e.confirmed) });
    if (this.flows.get(id) !== e || e.gen !== gen) return; // deleted, reloaded or reset meanwhile
    e.inflight = false;
    if (r.ok) {
      e.confirmed = r.frames;
      if (e.pending === sent) { e.pending = null; e.status = null; e.error = undefined; }
      this.emit();
      if (e.pending) void this.flush(id);
      return;
    }
    const f = r as Extract<Reply, { ok: false }>;
    e.status = f.kind === "network" ? "unsaved" : f.kind;
    e.error = f.error;
    this.emit();
  }

  /**
   * Retry after a failure. The last write may have landed (dropped reply), so refetch
   * first: a server already at the pending layout is done; a server still at the
   * confirmed layout gets the write again; anything else changed externally → conflict.
   */
  async retry(id: string) {
    const e = this.flows.get(id);
    if (!e || !e.pending || e.inflight) return;
    const gen = e.gen;
    e.status = "saving";
    this.emit();
    const server = await this.transport.get(id);
    if (this.flows.get(id) !== e || e.gen !== gen || !e.pending) return;
    if (server === undefined) { e.status = "unsaved"; e.error = "The viewer server could not be reached"; this.emit(); return; }
    if (server === null) { this.forget(id); this.emit(); return; }
    if (same(server, e.pending)) { e.confirmed = server; e.pending = null; e.status = null; e.error = undefined; this.emit(); return; }
    if (!same(server, e.confirmed)) {
      e.confirmed = server;
      e.status = "conflict";
      e.error = "The flow changed in another viewer";
      this.emit();
      return;
    }
    await this.flush(id);
  }

  /** Conflict/invalid resolution: drop the local layout and show the server's. */
  async reload(id: string) {
    const e = this.flows.get(id);
    if (!e) return;
    e.gen++;
    e.inflight = false;
    e.pending = null;
    e.status = null;
    e.error = undefined;
    const server = await this.transport.get(id);
    if (Array.isArray(server) && this.flows.get(id) === e) e.confirmed = server;
    this.emit();
  }

  /** Conflict resolution after comparing: write the local layout over the latest server layout. */
  async reapply(id: string) {
    const e = this.flows.get(id);
    if (!e || !e.pending) return;
    const gen = e.gen;
    const server = await this.transport.get(id);
    if (this.flows.get(id) !== e || e.gen !== gen) return;
    if (server === undefined) { e.status = "unsaved"; e.error = "The viewer server could not be reached"; this.emit(); return; }
    if (server === null) { this.forget(id); this.emit(); return; }
    e.confirmed = server;
    e.status = "saving";
    e.error = undefined;
    await this.flush(id);
  }

  /** The flow was deleted: drop its state and ignore any reply still in flight. */
  forget(id: string) {
    const e = this.flows.get(id);
    if (e) e.gen++;
    this.flows.delete(id);
  }
}
