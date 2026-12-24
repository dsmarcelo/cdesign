import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { legalPlacement, placementVersion } from "./board-layout";
import { insideProject } from "./modes";
import { HTML_REMOVED } from "./project";
import { projectFiles } from "./project";
import { relocateImports } from "./tsx";
import { privatePreviewFolder } from "./review-capture";
import { pruneUnreferencedVariants, unstageVariant, variantFoldersInFrames } from "./review-variants";

/**
 * Flows: one JSON file per canvas tab in design/flows/<id>.json. A flow is a set of frames, each a page placed on
 * the canvas at x/y with its own device size w×h. The viewer writes positions and sizes when the user drags or
 * resizes a frame; agents may add frames too. Older files with `steps`/`links` are read as frames (screens only).
 */
export type StackItem = { page: string; title?: string; rationale?: string };
export type FlowFrame = { states?: Record<string, string>; id: string; page: string; title?: string; x: number; y: number; w: number; h: number; stack?: StackItem[]; originalPage?: string };
export type Flow = { id: string; file: string; title: string; description?: string; frames: FlowFrame[]; errors: string[] };

export const FLOWS_DIR = "design/flows";
export const DEFAULT_SIZE: [number, number] = [402, 874];
const GAP = 80;
const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

const str = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? Math.round(v) : undefined;
const size = (v: unknown, d: number) => Math.max(200, Math.min(4000, num(v) ?? d));

/** `page.tsx#venda/cliente` -> `page.tsx`: the part after "#" is the URL state the page opens with (a dialog or sheet showing). */
export const baseFile = (path: string) => path.split("#")[0];

export const slug = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63) || "frame";

function checkPage(root: string, ref: string, frame: string, errors: string[]) {
  const path = baseFile(ref);
  if (path.endsWith(".html")) errors.push(`frame "${frame}": ${path} is an HTML page. ${HTML_REMOVED}`);
  else if (!path.startsWith("design/") || !path.endsWith(".tsx")) errors.push(`frame "${frame}": page must be a project-relative design/… .tsx file, got "${path}"`);
  // A review preview copy belongs to its batch alone: no board or stack may show it, in any spelling.
  else if (privatePreviewFolder(root, path)) errors.push(`frame "${frame}": page is a private review preview copy: ${path}`);
  else if (!existsSync(join(root, path)) || !insideProject(root, path)) errors.push(`frame "${frame}": page file not found: ${path}`);
}

/** A frame placed after the others: to the right of the rightmost one, top-aligned with the first. */
export function nextSlot(frames: FlowFrame[], w = DEFAULT_SIZE[0]): { x: number; y: number } {
  if (!frames.length) return { x: 0, y: 0 };
  return { x: Math.max(...frames.map((f) => f.x + f.w)) + GAP, y: Math.min(...frames.map((f) => f.y)) };
}

/** `design/pages/vendas/nova-venda.tsx#venda/cliente` -> `nova-venda-venda-cliente` */
const idBase = (page: string) => { const [f, state] = page.split("#"); return f.split("/").pop()!.replace(/\.tsx$/, "") + (state ? "-" + state : ""); };

function uniqueId(frames: { id: string }[], base: string) {
  let id = slug(base), n = 2;
  while (frames.some((f) => f.id === id)) id = `${slug(base).slice(0, 59)}-${n++}`;
  return id;
}

function parseStates(raw: unknown, page: string, id: string, errors: string[]) {
  if (raw === undefined) return;
  const entries = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw) : [];
  const saved = page.split("#")[1] ?? "";
  if (entries.length < 2 || !entries.some(([key]) => key === saved) ||
      entries.some(([key, label]) => /[#\s]/.test(key) || !str(label))) {
    errors.push(`Frame "${id}" states must map at least two hashes (without # or spaces) to labels and include the saved state "${saved}"`);
    return;
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function parseStack(root: string, raw: unknown, frameId: string, errors: string[]): StackItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: StackItem[] = [];
  for (const entry of raw as Record<string, unknown>[]) {
    const p = str(entry?.page);
    if (!p) continue;
    checkPage(root, p, frameId, errors);
    const t = str(entry?.title);
    const rationale = str(entry?.rationale)?.slice(0, 600);
    items.push({ page: p, ...(t ? { title: t } : {}), ...(rationale ? { rationale } : {}) });
  }
  return items.length > 1 ? items : undefined;
}

export function readFlow(root: string, id: string): Flow {
  const file = `${FLOWS_DIR}/${id}.json`;
  const errors: string[] = [];
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(readFileSync(join(root, file), "utf8")); }
  catch (e) { return { id, file, title: id, frames: [], errors: [`invalid JSON: ${(e as Error).message}`] }; }
  if (!ID.test(id)) errors.push(`file name must be lowercase letters, digits and dashes: ${id}.json`);
  const frames: FlowFrame[] = [];
  const legacy = !Array.isArray(raw.frames) && Array.isArray(raw.steps);
  const list = (Array.isArray(raw.frames) ? raw.frames : legacy ? raw.steps : []) as Record<string, unknown>[];
  if (raw.frames !== undefined && !Array.isArray(raw.frames)) errors.push(`"frames" must be an array`);
  for (const f of list) {
    const page = str(f?.page);
    if (legacy && !page) continue; // decisions and wireframe-only steps of the old format have no frame
    const title = str(f?.title);
    const id = str(f?.id) ?? uniqueId(frames, title ?? (page ? idBase(page) : "frame"));
    if (!ID.test(id)) { errors.push(`frame id must be lowercase letters, digits and dashes: "${id}"`); continue; }
    if (frames.some((x) => x.id === id)) { errors.push(`duplicate frame id "${id}"`); continue; }
    if (!page) { errors.push(`frame "${id}": needs a page`); continue; }
    checkPage(root, page, id, errors);
    const states = parseStates(f?.states, page, id, errors);
    const stack = parseStack(root, f?.stack, id, errors);
    const originalPage = str(f?.originalPage);
    if (originalPage) checkPage(root, originalPage, id, errors);
    const w = size(f.w, DEFAULT_SIZE[0]), h = size(f.h, DEFAULT_SIZE[1]);
    const slot = nextSlot(frames, w);
    frames.push({ id, page, ...(title ? { title } : {}), x: num(f.x) ?? slot.x, y: num(f.y) ?? slot.y, w, h, ...(states ? { states } : {}), ...(stack ? { stack } : {}), ...(originalPage ? { originalPage } : {}) });
  }
  return { id, file, title: str(raw.title) ?? id, description: str(raw.description), frames, errors };
}

export function listFlows(root: string): Flow[] {
  const dir = join(root, FLOWS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => readFlow(root, f.slice(0, -5)));
}

const flowPath = (root: string, id: string) => {
  if (!ID.test(id)) throw new Error("Flow id must be lowercase letters, digits and dashes, e.g. nova-venda");
  return join(root, FLOWS_DIR, `${id}.json`);
};

function writeFlow(root: string, f: Pick<Flow, "id" | "title" | "description" | "frames">) {
  mkdirSync(join(root, FLOWS_DIR), { recursive: true });
  const frames = f.frames.map(({ id, page, title, x, y, w, h, states, stack, originalPage }) => ({
    id, ...(title ? { title } : {}), page, x, y, w, h, states,
    ...(stack && stack.length > 1 ? { stack } : {}),
    ...(originalPage ? { originalPage } : {}),
  }));
  writeFileSync(flowPath(root, f.id), JSON.stringify({ title: f.title, ...(f.description ? { description: f.description } : {}), frames }, null, 2) + "\n");
}

export function newFlow(root: string, id: string, title?: string): string {
  const path = flowPath(root, id);
  if (existsSync(path)) throw new Error(`${FLOWS_DIR}/${id}.json already exists`);
  writeFlow(root, { id, title: title ?? id, frames: [] });
  return `${FLOWS_DIR}/${id}.json`;
}

/** Creates a flow from a tab title, picking a free id from it. */
export function createFlow(root: string, title: string): Flow {
  let base = slug(title) === "frame" ? "flow" : slug(title), id = base, n = 2;
  while (existsSync(join(root, FLOWS_DIR, `${id}.json`))) id = `${base.slice(0, 59)}-${n++}`;
  newFlow(root, id, title.trim() || id);
  return readFlow(root, id);
}

export function deleteFlow(root: string, id: string) {
  const path = flowPath(root, id);
  if (!existsSync(path)) throw new Error(`${FLOWS_DIR}/${id}.json does not exist`);
  const beforeFolders = variantFoldersInFrames(readFlow(root, id).frames);
  rmSync(path);
  if (beforeFolders.length) pruneUnreferencedVariants(root, beforeFolders, listFlows(root).flatMap((f) => f.frames));
}

/** Replaces a flow's title and/or frames (the viewer sends the whole frame list after a drag, resize, add or remove). */
export function updateFlow(root: string, id: string, patch: { title?: unknown; frames?: unknown; placementVersion?: unknown }): Flow {
  if (!existsSync(flowPath(root, id))) throw new Error(`${FLOWS_DIR}/${id}.json does not exist`);
  const cur = readFlow(root, id);
  if (patch.placementVersion !== undefined && patch.placementVersion !== placementVersion(cur.frames))
    throw Object.assign(new Error("The flow changed in another viewer. Try again with the updated layout."), { conflict: true });
  const title = str(patch.title) ?? cur.title;
  let frames = cur.frames;
  if (patch.frames !== undefined) {
    if (!Array.isArray(patch.frames)) throw new Error("frames must be an array");
    frames = [];
    for (const f of patch.frames as Record<string, unknown>[]) {
      const page = str(f?.page);
      if (!page) throw new Error("every frame needs a page");
      const errors: string[] = [];
      checkPage(root, page, page, errors);
      const t = str(f.title);
      const fid = str(f.id) && ID.test(f.id as string) && !frames.some((x) => x.id === f.id) ? f.id as string : uniqueId(frames, t ?? idBase(page));
      const states = parseStates(f.states, page, fid, errors);
      const stack = parseStack(root, f.stack, fid, errors);
      const originalPage = str(f.originalPage);
      if (originalPage) checkPage(root, originalPage, fid, errors);
      if (errors.length) throw new Error(errors[0]);
      const w = size(f.w, DEFAULT_SIZE[0]), h = size(f.h, DEFAULT_SIZE[1]);
      const slot = nextSlot(frames, w);
      frames.push({ id: fid, page, ...(t ? { title: t } : {}), x: num(f.x) ?? slot.x, y: num(f.y) ?? slot.y, w, h, ...(states ? { states } : {}), ...(stack ? { stack } : {}), ...(originalPage ? { originalPage } : {}) });
    }
  }
  if (!legalPlacement(cur.frames, frames)) throw new Error("Frames cannot overlap");
  const beforeFolders = variantFoldersInFrames(cur.frames);
  writeFlow(root, { id, title, description: cur.description, frames });
  if (beforeFolders.length) {
    const afterSet = new Set(variantFoldersInFrames(frames));
    const dropped = beforeFolders.filter((folder) => !afterSet.has(folder));
    if (dropped.length) pruneUnreferencedVariants(root, dropped, listFlows(root).flatMap((f) => f.frames));
  }
  return readFlow(root, id);
}

/** Adds a page as a frame after the others, sized like the last frame. */
export function addFrame(root: string, id: string, page: string, title?: string): FlowFrame {
  const cur = readFlow(root, id);
  const last = cur.frames.at(-1);
  const w = last?.w ?? DEFAULT_SIZE[0], h = last?.h ?? DEFAULT_SIZE[1];
  const f = updateFlow(root, id, { frames: [...cur.frames, { page, title, ...nextSlot(cur.frames, w), w, h }] });
  unstageVariant(root, page);
  return f.frames.at(-1)!;
}

/** A frame named by its id, its page, or its page without the state when only one frame shows it. */
function frameIndex(flow: Flow, ref: string): number {
  const exact = flow.frames.findIndex((f) => f.id === ref || f.page === ref);
  if (exact >= 0) return exact;
  const same = flow.frames.filter((f) => baseFile(f.page) === ref);
  if (same.length > 1) throw new Error(`${ref} is on several frames of "${flow.id}"; use an id: ${same.map((f) => f.id).join(", ")}`);
  if (same.length) return flow.frames.indexOf(same[0]);
  const known = flow.frames.map((f) => f.id).join(", ");
  throw new Error(`No frame "${ref}" in flow "${flow.id}".${known ? ` Available frames: ${known}` : ""}`);
}

export type FrameChange = { page?: string; title?: string; w?: number; h?: number; x?: number; y?: number };

/** Changes one frame. A frame that grows pushes the ones to its right and below, so a resize never fails on a full row. */
export function setFrame(root: string, id: string, ref: string, change: FrameChange): FlowFrame {
  const cur = readFlow(root, id), index = frameIndex(cur, ref), old = cur.frames[index];
  if (change.page && old.stack && !old.stack.some((item) => item.page === change.page))
    throw new Error(`Frame "${old.id}" is a stack. Add the page to it with \`cdesign flows stack ${id} ${old.id} ${change.page}\`, or pick one of: ${old.stack.map((item) => item.page).join(", ")}`);
  const next = { ...old, ...Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) } as FlowFrame;
  let frames = cur.frames.map((f, i) => i === index ? next : f);
  if (!legalPlacement(cur.frames, frames) && change.x === undefined && change.y === undefined) {
    const dx = Math.max(0, next.w - old.w), dy = Math.max(0, next.h - old.h);
    frames = frames.map((f, i) => i === index ? f : { ...f, x: f.x + (f.x >= old.x + old.w ? dx : 0), y: f.y + (f.y >= old.y + old.h ? dy : 0) });
  }
  return updateFlow(root, id, { frames }).frames[index]!;
}

/** Sets the states the frame's selector offers (hash without # -> label), or removes the selector with null. */
export function setStates(root: string, id: string, ref: string, states: Record<string, string> | null): FlowFrame {
  const cur = readFlow(root, id), index = frameIndex(cur, ref);
  return updateFlow(root, id, { frames: cur.frames.map((f, i) => i === index ? { ...f, states: states ?? undefined } : f) }).frames[index]!;
}

/**
 * Moves a page and points every flow at the new path. When the file (or folder) was already moved, only the flows
 * change. Flow files are edited as raw JSON: reading them as flows would drop frames that have another problem.
 */
export function movePage(root: string, from: string, to: string): { moved: boolean; flows: { id: string; frames: number }[]; importers: string[] } {
  for (const path of [from, to]) if (!path.startsWith("design/") || path.split("/").includes("..") || path.includes("#")) throw new Error(`Use project-relative design/… paths without #state, got "${path}"`);
  const source = statSync(join(root, from), { throwIfNoEntry: false }), target = existsSync(join(root, to));
  const rebuilt = target && from.endsWith(".html") && to.endsWith(".tsx"); // an old HTML page rebuilt as React: both files exist until the user deletes the old one
  if (source && target && !rebuilt) throw new Error(`${to} already exists`);
  if (!source && !target) throw new Error(`Neither ${from} nor ${to} exists`);
  if (source?.isDirectory()) throw new Error(`${from} is a folder: move it yourself, then run this command again to update the flows`);
  if (source && !rebuilt && (!from.endsWith(".tsx") || !to.endsWith(".tsx"))) throw new Error("Only .tsx pages can be moved, and they keep that extension");
  const files = existsSync(join(root, FLOWS_DIR)) ? readdirSync(join(root, FLOWS_DIR)).filter((f) => f.endsWith(".json")).sort() : [];
  const parsed = files.map((f) => {
    try { return { f, raw: JSON.parse(readFileSync(join(root, FLOWS_DIR, f), "utf8")) }; }
    catch (e) { throw new Error(`${FLOWS_DIR}/${f}: invalid JSON: ${(e as Error).message}`); } // before anything moves
  });
  // importers are found before the move, while their paths still resolve
  const stem = from.replace(/\.tsx$/, "");
  const importers = !source || !from.endsWith(".tsx") ? [] : projectFiles(root, join(root, "design")).filter((f) => f !== from && /\.tsx?$/.test(f) &&
    [...readFileSync(join(root, f), "utf8").matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)].some((m) => join(dirname(f), m[1]).split("\\").join("/").replace(/\.tsx$/, "") === stem));
  if (source && !rebuilt) {
    mkdirSync(dirname(join(root, to)), { recursive: true });
    const text = relocateImports(readFileSync(join(root, from), "utf8"), join(root, from), join(root, to));
    renameSync(join(root, from), join(root, to));
    writeFileSync(join(root, to), text);
  }
  const point = (page: unknown) => {
    if (typeof page !== "string") return page;
    const [file, ...state] = page.split("#");
    const next = file === from ? to : file.startsWith(from + "/") ? to + file.slice(from.length) : file;
    return [next, ...state].join("#");
  };
  const flows: { id: string; frames: number }[] = [];
  for (const { f, raw } of parsed) {
    let frames = 0;
    for (const frame of [raw?.frames, raw?.steps].flatMap((list) => Array.isArray(list) ? list : [])) {
      if (!frame || typeof frame !== "object") continue;
      const before = JSON.stringify(frame);
      for (const holder of [frame, ...(Array.isArray(frame.stack) ? frame.stack : [])]) if (holder?.page) holder.page = point(holder.page);
      if (frame.originalPage) frame.originalPage = point(frame.originalPage);
      if (JSON.stringify(frame) !== before) frames++;
    }
    if (!frames) continue;
    writeFileSync(join(root, FLOWS_DIR, f), JSON.stringify(raw, null, 2) + "\n");
    flows.push({ id: f.slice(0, -5), frames });
  }
  return { moved: !!source && !rebuilt, flows, importers };
}

/** Adds a page into an existing frame's stack on a flow canvas (promoting single frames into a stack). */
export function stackFrame(root: string, id: string, frameRef: string, page: string, title?: string, rationale?: string): FlowFrame {
  const cur = readFlow(root, id);
  const index = frameIndex(cur, frameRef);
  const target = cur.frames[index];
  const originalPage = target.originalPage ?? target.page;
  const stack: StackItem[] = target.stack?.length
    ? target.stack.map((item) => ({ ...item }))
    : [{ page: target.page, ...(target.title ? { title: target.title } : {}) }];
  if (!stack.some((item) => item.page === originalPage)) stack.unshift({ page: originalPage, title: "Original" });
  const existing = stack.findIndex((item) => item.page === page);
  const nextItem: StackItem = { page, ...(title ? { title } : {}), ...(rationale ? { rationale: rationale.slice(0, 600) } : {}) };
  if (existing >= 0) stack[existing] = { ...stack[existing], ...nextItem };
  else stack.push(nextItem);
  const frames = cur.frames.map((f, i) => (i === index ? { ...f, originalPage, stack } : f));
  const updated = updateFlow(root, id, { frames }).frames[index]!;
  unstageVariant(root, page);
  return updated;
}

export function removeFrame(root: string, id: string, ref: string): boolean {
  const cur = readFlow(root, id);
  const frames = cur.frames.filter((f) => f.id !== ref && f.page !== ref);
  if (frames.length === cur.frames.length) return false;
  updateFlow(root, id, { frames });
  return true;
}

export function flowText(f: Flow): string {
  const lines = [`${f.title} (${f.file})${f.description ? `\n${f.description}` : ""}`, "frames:"];
  for (const s of f.frames) {
    const stackNote = s.stack && s.stack.length > 1 ? ` [stack of ${s.stack.length}: ${s.stack.map((it) => it.page).join(", ")}]` : "";
    lines.push(`  ▢ ${s.id}${s.title ? ` "${s.title}"` : ""}: ${s.page} at ${s.x},${s.y} size ${s.w}×${s.h}${stackNote}${s.states ? " states=" + JSON.stringify(s.states) : ""}`);
  }
  if (!f.frames.length) lines.push("  (none)");
  if (f.errors.length) lines.push("problems:", ...f.errors.map((e) => `  ${e}`));
  return lines.join("\n");
}

/** Short line for `cdesign page`: the flows (canvas tabs) that show the open file. */
export function pageFlowNote(root: string, file: string): string {
  const where = listFlows(root).flatMap((f) =>
    f.frames
      .filter((s) => baseFile(s.page) === file || (s.stack?.some((it) => baseFile(it.page) === file) ?? false))
      .map((s) => `${f.id}/${s.id}`)
  );
  return where.length ? `Flow: shown as ${where.join(", ")}.` : "";
}
