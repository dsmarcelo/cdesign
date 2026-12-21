/**
 * Unified per-project undo/redo journal stored in `<project>/.cdesign/undo/`.
 *
 * Every reversible action records a single transaction with exact before/after
 * snapshots of the files and comments it changed. File contents are stored by
 * SHA-256 in `.cdesign/undo/blobs/`, so identical bytes are deduplicated and
 * deleted variant folders (including binary assets) can be restored byte-for-byte.
 *
 * Before applying an undo or redo step, every touched file is checked against
 * its expected state on disk so external edits are never silently overwritten.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { insideProject } from "./modes";
import { dataDir, ensureDataDir, readComments, update, type Comment } from "./store";

export const UNDO_LIMIT = 50;

export type UndoKind =
  | "replace"
  | "discard"
  | "edit"
  | "token"
  | "flow"
  | "comment"
  | "review"
  | "preview"
  | "starter";

export type FileRef = { hash: string; mode?: number } | null;
export type FileChange = { path: string; before: FileRef; after: FileRef };
export type CommentChange = { id: string; before: Comment | null; after: Comment | null };

export type UndoEntry = {
  id: string;
  label: string;
  kind: UndoKind;
  createdAt: number;
  files: FileChange[];
  comments?: CommentChange[];
};

export type UndoJournal = { undo: UndoEntry[]; redo: UndoEntry[] };

export type UndoState = {
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  undoId: string | null;
  redoId: string | null;
  undoLabel: string | null;
  redoLabel: string | null;
  undoKind: UndoKind | null;
  redoKind: UndoKind | null;
};

export type UndoStepResult = {
  status: number;
  body: Record<string, unknown>;
  flowsChanged?: boolean;
  filesChanged?: boolean;
  commentsChanged?: boolean;
};

const hashBytes = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const undoDir = (root: string) => join(dataDir(root), "undo");
const blobsDir = (root: string) => join(undoDir(root), "blobs");
const journalPath = (root: string) => join(undoDir(root), "journal.json");
const blobPath = (root: string, hash: string) => join(blobsDir(root), hash);

const PROTECTED_DIRS = new Set([
  "design",
  "design/flows",
  "design/pages",
  "design/components",
  "design/prototype",
  "design/prototype/variants",
]);

function normalizeRel(path: string): string {
  return path.split(sep).join("/").replace(/^\.\//, "");
}

function safeFilePath(root: string, rel: string): string | null {
  const norm = normalizeRel(rel);
  if (!norm || norm.startsWith("/") || norm.startsWith("../") || norm.includes("/../") || norm.startsWith(".cdesign/")) return null;
  const abs = resolve(root, norm);
  const rootAbs = resolve(root);
  if (!abs.startsWith(rootAbs + sep)) return null;
  // Walk up to the nearest existing ancestor because deleted files/variant folders don't exist yet on restore.
  let cur = norm;
  while (cur && cur !== "." && !existsSync(join(root, cur))) cur = dirname(cur);
  if (cur && cur !== "." && !insideProject(root, cur)) return null;
  return abs;
}

function storeBlob(root: string, bytes: Buffer): string {
  const hash = hashBytes(bytes);
  const path = blobPath(root, hash);
  if (!existsSync(path)) {
    mkdirSync(blobsDir(root), { recursive: true });
    writeFileSync(path, bytes);
  }
  return hash;
}

function readBlob(root: string, hash: string): Buffer | null {
  if (!/^[a-f0-9]{64}$/.test(hash)) return null;
  const path = blobPath(root, hash);
  if (!existsSync(path)) return null;
  try { return readFileSync(path); } catch { return null; }
}

function readFileSnapshot(root: string, rel: string): { ref: FileRef; bytes: Buffer | null } {
  const abs = safeFilePath(root, rel);
  if (!abs || !existsSync(abs)) return { ref: null, bytes: null };
  try {
    const st = statSync(abs);
    if (!st.isFile()) return { ref: null, bytes: null };
    const bytes = readFileSync(abs);
    return { ref: { hash: hashBytes(bytes), mode: st.mode & 0o777 }, bytes };
  } catch {
    return { ref: null, bytes: null };
  }
}

export function readJournal(root: string): UndoJournal {
  const p = journalPath(root);
  if (!existsSync(p)) return { undo: [], redo: [] };
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<UndoJournal>;
    return {
      undo: Array.isArray(raw.undo) ? raw.undo : [],
      redo: Array.isArray(raw.redo) ? raw.redo : [],
    };
  } catch {
    return { undo: [], redo: [] };
  }
}

function pruneBlobs(root: string, j: UndoJournal) {
  const dir = blobsDir(root);
  if (!existsSync(dir)) return;
  const live = new Set<string>();
  for (const list of [j.undo, j.redo]) {
    for (const entry of list) {
      for (const f of entry.files) {
        if (f.before?.hash) live.add(f.before.hash);
        if (f.after?.hash) live.add(f.after.hash);
      }
    }
  }
  try {
    for (const name of readdirSync(dir)) {
      if (!live.has(name)) rmSync(join(dir, name), { force: true });
    }
  } catch {}
}

function writeJournal(root: string, j: UndoJournal) {
  ensureDataDir(root);
  mkdirSync(undoDir(root), { recursive: true });
  writeFileSync(journalPath(root), JSON.stringify(j));
  pruneBlobs(root, j);
}

export function undoStateFrom(j: UndoJournal): UndoState {
  const u = j.undo.at(-1) ?? null;
  const r = j.redo.at(-1) ?? null;
  return {
    canUndo: !!u,
    canRedo: !!r,
    undoCount: j.undo.length,
    redoCount: j.redo.length,
    undoId: u?.id ?? null,
    redoId: r?.id ?? null,
    undoLabel: u?.label ?? null,
    redoLabel: r?.label ?? null,
    undoKind: u?.kind ?? null,
    redoKind: r?.kind ?? null,
  };
}

export function undoState(root: string): UndoState {
  return undoStateFrom(readJournal(root));
}

/** Lists every regular file inside a project-relative directory, recursively. */
export function listFilesInDir(root: string, relDir: string): string[] {
  const norm = normalizeRel(relDir).replace(/\/+$/, "");
  const abs = safeFilePath(root, norm);
  if (!abs || !existsSync(abs)) return [];
  const out: string[] = [];
  const walk = (cur: string) => {
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(normalizeRel(relative(root, full)));
    }
  };
  walk(abs);
  return out;
}

export type CapturedFile = { path: string; bytes: Buffer | null; mode?: number };

/** Captures current bytes for specific files and/or directories (recursively). */
export function captureFiles(root: string, paths: Iterable<string>, dirs: Iterable<string> = []): Map<string, CapturedFile> {
  const all = new Set<string>();
  for (const p of paths) {
    const n = normalizeRel(p);
    if (n && safeFilePath(root, n)) all.add(n);
  }
  for (const d of dirs) {
    for (const f of listFilesInDir(root, d)) all.add(f);
  }
  const map = new Map<string, CapturedFile>();
  for (const p of all) {
    const snap = readFileSnapshot(root, p);
    map.set(p, { path: p, bytes: snap.bytes, mode: snap.ref?.mode });
  }
  return map;
}

/** Records a diff between pre-captured files and their current state on disk. Returns the entry or null if nothing changed. */
export function recordFileUndo(
  root: string,
  opts: {
    label: string;
    kind: UndoKind;
    before: Map<string, CapturedFile>;
    extraAfterPaths?: Iterable<string>;
    extraAfterDirs?: Iterable<string>;
  }
): UndoEntry | null {
  const paths = new Set<string>(opts.before.keys());
  if (opts.extraAfterPaths) {
    for (const p of opts.extraAfterPaths) {
      const n = normalizeRel(p);
      if (n && safeFilePath(root, n)) paths.add(n);
    }
  }
  if (opts.extraAfterDirs) {
    for (const d of opts.extraAfterDirs) {
      for (const f of listFilesInDir(root, d)) paths.add(f);
    }
  }
  const files: FileChange[] = [];
  for (const path of paths) {
    const b = opts.before.get(path);
    const beforeBytes = b?.bytes ?? null;
    const beforeHash = beforeBytes ? hashBytes(beforeBytes) : null;
    const afterSnap = readFileSnapshot(root, path);
    const afterHash = afterSnap.ref?.hash ?? null;
    if (beforeHash === afterHash) continue;
    const beforeRef: FileRef = beforeBytes && beforeHash ? { hash: storeBlob(root, beforeBytes), ...(b?.mode !== undefined ? { mode: b.mode } : {}) } : null;
    const afterRef: FileRef = afterSnap.bytes && afterHash ? { hash: storeBlob(root, afterSnap.bytes), ...(afterSnap.ref?.mode !== undefined ? { mode: afterSnap.ref.mode } : {}) } : null;
    files.push({ path, before: beforeRef, after: afterRef });
  }
  if (!files.length) return null;
  return pushEntry(root, { id: randomUUID(), label: opts.label, kind: opts.kind, createdAt: Date.now(), files });
}

/** Records a diff computed from in-memory before/after string or Buffer values (e.g., direct style edits). */
export function recordBufferUndo(
  root: string,
  opts: {
    label: string;
    kind: UndoKind;
    changes: { path: string; before: string | Buffer | null; after: string | Buffer | null }[];
  }
): UndoEntry | null {
  const files: FileChange[] = [];
  for (const c of opts.changes) {
    const path = normalizeRel(c.path);
    if (!safeFilePath(root, path)) continue;
    const bBytes = c.before === null ? null : Buffer.isBuffer(c.before) ? c.before : Buffer.from(c.before, "utf8");
    const aBytes = c.after === null ? null : Buffer.isBuffer(c.after) ? c.after : Buffer.from(c.after, "utf8");
    const bHash = bBytes ? hashBytes(bBytes) : null;
    const aHash = aBytes ? hashBytes(aBytes) : null;
    if (bHash === aHash) continue;
    files.push({
      path,
      before: bBytes ? { hash: storeBlob(root, bBytes) } : null,
      after: aBytes ? { hash: storeBlob(root, aBytes) } : null,
    });
  }
  if (!files.length) return null;
  return pushEntry(root, { id: randomUUID(), label: opts.label, kind: opts.kind, createdAt: Date.now(), files });
}

/** Records a diff between before/after comment lists so concurrent agent changes to other comments stay intact. */
export function recordCommentUndo(
  root: string,
  label: string,
  before: Comment[],
  after: Comment[]
): UndoEntry | null {
  const bMap = new Map(before.map((c) => [c.id, c]));
  const aMap = new Map(after.map((c) => [c.id, c]));
  const ids = new Set([...bMap.keys(), ...aMap.keys()]);
  const comments: CommentChange[] = [];
  for (const id of ids) {
    const b = bMap.get(id) ?? null;
    const a = aMap.get(id) ?? null;
    if (JSON.stringify(b) === JSON.stringify(a)) continue;
    comments.push({ id, before: b ? structuredClone(b) : null, after: a ? structuredClone(a) : null });
  }
  if (!comments.length) return null;
  return pushEntry(root, { id: randomUUID(), label, kind: "comment", createdAt: Date.now(), files: [], comments });
}

function pushEntry(root: string, entry: UndoEntry): UndoEntry {
  const j = readJournal(root);
  j.undo.push(entry);
  while (j.undo.length > UNDO_LIMIT) j.undo.shift();
  j.redo = [];
  writeJournal(root, j);
  return entry;
}

function removeEmptyParents(root: string, relFile: string) {
  let dir = dirname(normalizeRel(relFile));
  while (dir && dir !== "." && !PROTECTED_DIRS.has(dir)) {
    const abs = safeFilePath(root, dir);
    if (!abs || !existsSync(abs)) break;
    try {
      if (readdirSync(abs).length > 0) break;
      rmSync(abs, { recursive: true, force: true });
    } catch { break; }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

/** Applies the top undo or redo transaction atomically after verifying disk state matches expectations. */
export function stepUndo(
  root: string,
  dir: "undo" | "redo",
  opts: { id?: string | null; force?: boolean } = {}
): UndoStepResult {
  const j = readJournal(root);
  const from = j[dir];
  const to = j[dir === "undo" ? "redo" : "undo"];
  const reply = (status: number, body: Record<string, unknown>, extra?: Partial<UndoStepResult>): UndoStepResult => ({
    status,
    body: { ...body, ...undoStateFrom(j) },
    ...extra,
  });

  const entry = from.at(-1);
  if (!entry) return reply(422, { ok: false, code: "empty", reason: `Nothing to ${dir}.` });
  if (opts.id && opts.id !== entry.id) {
    return reply(409, { ok: false, code: "stale", reason: `That ${dir} step is no longer the latest.` });
  }

  // 1. Validate every file path, expected state, and backup blob before mutating disk.
  const conflicts: string[] = [];
  const plan: { path: string; abs: string; target: FileRef; bytes: Buffer | null }[] = [];
  for (const f of entry.files) {
    const abs = safeFilePath(root, f.path);
    if (!abs) return reply(422, { ok: false, code: "outside", file: f.path, reason: `${f.path} is outside the project.` });
    const expected = dir === "undo" ? f.after : f.before;
    const target = dir === "undo" ? f.before : f.after;
    if (!opts.force) {
      const current = readFileSnapshot(root, f.path);
      const curHash = current.ref?.hash ?? null;
      const expHash = expected?.hash ?? null;
      if (curHash !== expHash) conflicts.push(f.path);
    }
    let bytes: Buffer | null = null;
    if (target) {
      bytes = readBlob(root, target.hash);
      if (!bytes) return reply(500, { ok: false, code: "blob", file: f.path, reason: `Backup data missing for ${f.path}.` });
    }
    plan.push({ path: f.path, abs, target, bytes });
  }
  if (conflicts.length) {
    const list = conflicts.slice(0, 3).join(", ") + (conflicts.length > 3 ? ` (+${conflicts.length - 3} more)` : "");
    return reply(409, {
      ok: false,
      code: "conflict",
      files: conflicts,
      label: entry.label,
      reason: `Cannot ${dir} "${entry.label}": ${list} changed since then.`,
    });
  }

  // 2. Apply file changes (restore/write first, then delete removed files & prune empty dirs).
  const written: { abs: string; prev: Buffer | null }[] = [];
  try {
    for (const item of plan) {
      if (item.target && item.bytes) {
        const prev = existsSync(item.abs) ? readFileSync(item.abs) : null;
        mkdirSync(dirname(item.abs), { recursive: true });
        writeFileSync(item.abs, item.bytes, item.target.mode !== undefined ? { mode: item.target.mode } : undefined);
        written.push({ abs: item.abs, prev });
      }
    }
    for (const item of plan) {
      if (!item.target && existsSync(item.abs)) {
        const prev = readFileSync(item.abs);
        rmSync(item.abs, { force: true });
        written.push({ abs: item.abs, prev });
        removeEmptyParents(root, item.path);
      }
    }
  } catch (e) {
    // Best-effort rollback of already written files if disk write failed mid-transaction.
    for (const w of written.reverse()) {
      try {
        if (w.prev === null) rmSync(w.abs, { force: true });
        else { mkdirSync(dirname(w.abs), { recursive: true }); writeFileSync(w.abs, w.prev); }
      } catch {}
    }
    return reply(500, { ok: false, code: "write", reason: `Could not ${dir}: ${(e as Error).message}` });
  }

  // 3. Apply comment changes if any.
  let commentsChanged = false;
  if (entry.comments?.length) {
    commentsChanged = true;
    update(root, (list) => {
      for (const cc of entry.comments!) {
        const target = dir === "undo" ? cc.before : cc.after;
        const idx = list.findIndex((c) => c.id === cc.id);
        if (!target) {
          if (idx >= 0) list.splice(idx, 1);
        } else if (idx >= 0) {
          list[idx] = structuredClone(target);
        } else {
          list.push(structuredClone(target));
        }
      }
    });
  }

  from.pop();
  to.push(entry);
  writeJournal(root, j);

  const flowsChanged = entry.files.some((f) => f.path.startsWith("design/flows/") && f.path.endsWith(".json"));
  const filesChanged = entry.files.some((f) => !f.path.startsWith("design/flows/"));
  return reply(200, {
    ok: true,
    entryId: entry.id,
    label: entry.label,
    kind: entry.kind,
    dir,
    flowsChanged,
    filesChanged,
    commentsChanged,
    files: entry.files.map((f) => f.path),
  }, { flowsChanged, filesChanged, commentsChanged });
}

export function clearUndo(root: string) {
  const dir = undoDir(root);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

export { readComments };
