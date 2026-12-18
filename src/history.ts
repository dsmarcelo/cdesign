/**
 * Source history of one project's direct style edits (canvas layout has no part in it).
 * Callers serialize access: a step verifies the top entry, writes, and only then moves it.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { insideProject } from "./modes";

export type Entry = { id: string; file: string; before: string; after: string };
/** Both stacks keep the next step last. Together they never exceed LIMIT: redo is only fed from undo. */
export type History = { undo: Entry[]; redo: Entry[] };
export type Direction = "undo" | "redo";
export const LIMIT = 50;

export const newHistory = (): History => ({ undo: [], redo: [] });

/** Counts and top ids; `id` is the undo top, as existing clients expect. */
export const historyState = (h: History) => ({ undo: h.undo.length, id: h.undo.at(-1)?.id ?? null, redo: h.redo.length, redoId: h.redo.at(-1)?.id ?? null });

/** Records a saved edit and drops the redo branch. A no-op save changes nothing and has no id. */
export function record(h: History, file: string, before: string, after: string): string | null {
  if (before === after) return null;
  const id = crypto.randomUUID();
  h.undo.push({ id, file, before, after });
  if (h.undo.length > LIMIT) h.undo.shift();
  h.redo = [];
  return id;
}

/**
 * Applies or discards the top step. `want` binds the request to the entry the caller saw; only a plain undo may omit it.
 * Discarding from either stack clears redo: those steps were built on the dropped one and must not replay without it.
 */
export function step(root: string, h: History, dir: Direction, want: string | null, discard: boolean): { status: number; body: Record<string, unknown> } {
  const from = h[dir], last = from.at(-1);
  const reply = (status: number, body: Record<string, unknown>) => ({ status, body: { ...body, ...historyState(h) } });
  if (!last) return reply(422, { ok: false, code: "empty", reason: `nothing to ${dir}` });
  if ((want || discard || dir === "redo") && want !== last.id) return reply(409, { ok: false, code: "stale", reason: `that ${dir} step is no longer the latest` });
  if (discard) {
    if (dir === "undo") h.undo.pop();
    h.redo = [];
    return reply(200, { ok: true, file: last.file });
  }
  const fail = (code: string, reason: string, status: number) => reply(status, { ok: false, code, file: last.file, reason });
  const path = resolve(root, last.file);
  const missing = () => fail("missing", `${last.file} is missing or unreadable`, 409);
  if (!existsSync(path)) return missing();
  if (!insideProject(root, last.file)) return fail("outside", "outside the project", 422);
  let now: string;
  try { now = readFileSync(path, "utf8"); } catch { return missing(); }
  const [expected, next] = dir === "undo" ? [last.after, last.before] : [last.before, last.after];
  if (now !== expected) return fail("conflict", `${last.file} changed since that ${dir === "undo" ? "edit" : "undo"}`, 409);
  try { writeFileSync(path, next); } catch (e) { return fail("write", `could not write ${last.file}: ${(e as Error).message}`, 500); }
  h[dir === "undo" ? "redo" : "undo"].push(from.pop()!);
  const hash = createHash("sha256").update(next).digest("hex").slice(0, 16);
  return reply(200, { ok: true, file: last.file, hash });
}
