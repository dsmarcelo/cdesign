import { randomUUID } from "node:crypto";
import { readFileSync, linkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { placementVersion } from "./board-layout";
import { beginReviewCapture, inputVersion, type EvidenceInputs } from "./review-capture";
import { readReviewedSource, sourceDigest } from "./review-sources";
import { ChatError, ProjectChat, type Conversation } from "./chat";
import { imageFile, saveImage } from "./chat-images";
import { editInfo, planEdits, PROPS, type Change, type EditRequest } from "./edit";
import { baseFile, createFlow, listFlows, readFlow, updateFlow, type FlowFrame } from "./flows";
import { insideProject, listPages, sourceSnippet } from "./modes";
import { projectFiles } from "./project";
import { reviewNodes, type ReviewPick } from "./review-dom";
import { screenshot } from "./shot";
import { colorTokens, sizeTokens } from "./tokens";
import { designGeneration } from "./design-generation";
import { sourceFramesCurrent, createReviewVariants, discardVariant, isolatedVariantSource, promoteVariant, sourceTagMapping, stagedVariantEntry, variantDir, variantSourceTarget, variantTarget, takesPublished, takesInputsCurrent, type TakesRecipe } from "./review-variants";
import { IMPLEMENT_PROMPT, REFINE_PROMPT, REVIEW_PROMPT, SUGGESTIONS_PROMPT, type ReviewAction, type ReviewEvidence as CapturedFrame, type ReviewFinding, type ReviewFrame, type ReviewPreview, type ReviewSession } from "./review-contract";

/** Each take gets its own direction, so the agent produces visibly different screens rather than five copies. */
const BATCH_SIZE = 5;
const MAX_FINDINGS = 30;
const MAX_SESSIONS = 20;
const SOURCE_EXTENSION = /\.(?:[mc]?[jt]sx?|html|css|json|svg)$/i;
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const bad = (s: string) => new ChatError(400, s);
const stale = (s: string) => new ChatError(409, s);
const chunks = <T,>(list: T[], n: number) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));
const short = (v: unknown, max = 700) => typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : null;
const object = (v: any) => v && typeof v === "object" && !Array.isArray(v);
const urlOf = (origin: string, page: string, theme: string) => {
  const [file, ...hash] = page.split("#");
  return `${origin}/p/${file.split("/").map(encodeURIComponent).join("/")}?raw&cd-capture=${theme}${hash.length ? "#" + hash.join("#") : ""}`;
};

type ReviewEvidence = CapturedFrame & { dimensions?: { width: number; height: number }; issues?: string[]; inputs?: EvidenceInputs; outputs?: Map<string, string> };

function inputsUnchanged(root: string, inputs: EvidenceInputs, revisions?: Map<string, string>) {
  try {
    return [...inputs].every(([file, version]) => inputVersion(root, file) === (revisions?.get(file) ?? version));
  } catch { return false; }
}

function sameInputs(a: ReadonlyMap<string, string | null>, b: ReadonlyMap<string, string | null>) {
  return a.size === b.size && [...a].every(([file, version]) => b.get(file) === version);
}

function evidenceInputs(frames: ReviewEvidence[]): EvidenceInputs {
  const inputs: EvidenceInputs = new Map();
  for (const frame of frames) for (const [file, version] of frame.inputs ?? []) {
    if (inputs.has(file) && inputs.get(file) !== version) throw stale("Rendered evidence changed between frames. Start a fresh review.");
    inputs.set(file, version);
  }
  return inputs;
}

type Session = ReviewSession & {
  key: string;
  agent: unknown;
  sources: Map<string, string>;
  evidence: ReviewEvidence[];
  picks: ReviewPick[];
  applying: boolean;
  brief?: string | null;
  intent?: "compare" | "improve" | "takes";
  layout?: FlowFrame[];
};

export type Compatible = { frameId: string; elementId: string; title: string; callSite: string };
type LastReviewChange = { id: string; sessionId: string; file: string; cdId: string; nodeFile: string; callSite?: string;
  prior?: { file: string; revision: string; cdId: string };
  tag: string; nodeId: string; changes: Change[]; title: string; frame: ReviewFrame; sources: Map<string, string> };

function sourceVersions(root: string) {
  return new Map(projectFiles(root).filter((f) => !/^design\/flows\/[^/]+\.json$/.test(f) && SOURCE_EXTENSION.test(f))
    .map((f) => [f, readReviewedSource(root, f).revision]));
}

function unchanged(root: string, versions: Map<string, string>) {
  try {
    const current = sourceVersions(root);
    return current.size === versions.size && [...current].every(([file, revision]) => versions.get(file) === revision);
  } catch { return false; }
}

/** Only paths and bytes in the captured revision may feed the source editor. */
function verifiedSource(root: string, file: string, expected?: string) {
  try {
    const source = readReviewedSource(root, file);
    if (!expected || source.revision !== expected) throw new Error();
    return source;
  } catch { throw stale(`${file} changed or was replaced. Run a fresh review.`); }
}

function planReviewEdits(root: string, requests: EditRequest[], versions: Map<string, string>) {
  const source = (file: string) => verifiedSource(root, file, versions.get(file)).text;
  // An instance edit depends on both its implementation and all captured call sites.
  for (const req of requests) {
    source(req.file);
    for (const use of req.uses ?? []) source(use.replace(/:\d+:\d+$/, ""));
  }
  return planEdits(root, requests, source);
}

function frameState(layout: FlowFrame[], raw: unknown) {
  const byId = new Map<string, string>();
  if (raw === undefined) return byId;
  if (!Array.isArray(raw) || raw.length > layout.length) throw bad("Invalid live frame states.");
  for (const entry of raw) {
    const frame = object(entry) && layout.find((f) => f.id === entry.frameId);
    if (!frame || frame.page !== entry.configuredPage || byId.has(frame.id))
      throw stale("A live frame no longer matches the flow. Reload the canvas before reviewing.");
    if (typeof entry.hash !== "string" || entry.hash.length > 2048 ||
      (entry.hash && !entry.hash.startsWith("#")) || /[\u0000-\u0020\u007f]/.test(entry.hash))
      throw bad("Invalid live frame hash.");
    byId.set(frame.id, baseFile(frame.page) + entry.hash);
  }
  return byId;
}

const captureFrames = (layout: FlowFrame[], live: Map<string, string>, theme: ReviewFrame["theme"]): ReviewFrame[] =>
  layout.map(({ id, page, title, w, h }) => ({ id, page: live.get(id) ?? page, title, w, h, theme }));

const sameFrameEntries = (a: FlowFrame[], b: FlowFrame[]) => a.length === b.length &&
  a.every((f) => b.some((g) => f.id === g.id && f.page === g.page && f.w === g.w && f.h === g.h));

function parseNodeId(raw: string | undefined): [string, string, string[], number, unknown] | null {
  if (!raw) return null;
  try {
    const tuple = JSON.parse(raw);
    return Array.isArray(tuple) && tuple.length === 5 ? tuple as [string, string, string[], number, unknown] : null;
  } catch { return null; }
}

function parseList(output: string): unknown[] {
  if (output.length > 60_000) throw new Error("The review response was too large.");
  const value: unknown = JSON.parse(output.trim().replace(/^\s*```(?:json)?\s*|\s*```\s*$/gi, ""));
  if (!Array.isArray(value) || value.length > 12) throw new Error("The agent did not return a bounded findings array.");
  return value;
}

const safeValue = (prop: string, value: string) => {
  const variable = /^var\(--[a-z][a-z0-9-]*\)$/i;
  if (variable.test(value)) return true;
  if (prop === "font-weight") return /^(?:[1-9]\d{0,2}|1000|normal|bold)$/.test(value);
  if (prop === "font-size") return /^(?:0|\d{1,4}(?:\.\d{1,4})?(?:px|rem|em|%|vw|vh|ch))$/i.test(value);
  return /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|transparent|currentcolor|black|white|red|blue|green|(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\([\d.,% /+-]+\))$/i.test(value);
};

const safePreviewProp = (prop: string) => /^[a-z][a-z0-9-]{0,48}$/.test(prop) && !/^(?:behavior|content|-moz-binding)$/.test(prop);
const safePreviewValue = (value: string) => value.length <= 200 && !/(?:url\s*\(|expression\s*\(|@import|javascript:|data:|[;{}<>])/i.test(value);

function normalizePreview(raw: unknown): ReviewPreview | undefined {
  if (!object(raw)) return undefined;
  const r = raw as Record<string, any>;
  const out: ReviewPreview = {};
  if (object(r.styles)) {
    const styles: Record<string, string> = {};
    for (const [k, val] of Object.entries(r.styles).slice(0, 24)) {
      const prop = k.trim().toLowerCase();
      const value = typeof val === "string" ? val.trim() : "";
      if (value && safePreviewProp(prop) && safePreviewValue(value)) styles[prop] = value;
    }
    if (Object.keys(styles).length) out.styles = styles;
  }
  if (typeof r.text === "string" && r.text.trim() && r.text.trim().length <= 500) {
    out.text = r.text.trim();
  }
  return out.styles || out.text !== undefined ? out : undefined;
}

function normalization(root: string, value: unknown, frames: ReviewEvidence[], picks: ReviewPick[], allowed: Set<string>, warnings: string[]): ReviewFinding | null {
  const v = value as Record<string, any>;
  if (!object(v) || !allowed.has(v.frameId)) return null;
  const frame = frames.find((f) => f.id === v.frameId && !f.error);
  if (!frame) return null;
  const explicitElementIds = Array.isArray(v.elementIds) ? v.elementIds.filter((id: unknown): id is string => typeof id === "string").slice(0, 50) : null;
  const primary = v.elementId === undefined ? undefined : frame.nodes.find((n) => n.id === v.elementId);
  if (v.elementId !== undefined && !primary) return null;
  const targetMap = new Map<string, ReviewEvidence["nodes"][number]>();
  const pickAllowed = (id: string) => !picks.length || picks.some((p) => p.frameId === frame.id && (!p.elementId || p.elementId === id));
  if (primary && pickAllowed(primary.id)) targetMap.set(primary.id, primary);
  if (explicitElementIds) {
    for (const id of explicitElementIds) {
      const node = frame.nodes.find((n) => n.id === id);
      if (node && pickAllowed(node.id)) targetMap.set(node.id, node);
    }
  }
  const targets = [...targetMap.values()];
  const target = primary ?? targets[0];
  if (explicitElementIds && !target && v.elementId === undefined) return null;
  if (picks.length && !picks.some((p) => p.frameId === frame.id && (!p.elementId || p.elementId === target?.id))) return null;
  const evidence = short(v.evidence), impact = short(v.impact), correction = short(v.correction), verification = short(v.verification);
  if (!evidence || !impact || !correction || !verification || !Number.isInteger(v.priority) || v.priority < 1 || v.priority > 5) return null;
  if (!Array.isArray(v.relatedFrameIds) || v.relatedFrameIds.length > frames.length || v.relatedFrameIds.some((id: unknown) => !frames.some((f) => !f.error && f.id === id))) return null;
  const preview = target ? normalizePreview(v.preview) : undefined;
  const isInstanceOp = object(v.operation) && v.operation.scope === "instance";
  // Unless this is an explicit single-instance override or a multi-element subset, expand a component tag
  // to all its rendered instances so live preview and Apply reflect the shared component everywhere.
  if (target && !isInstanceOp && targets.length === 1 && !picks.some((p) => p.elementId)) {
    const peers = frame.nodes.filter((n) => n.file === target.file && n.cdId === target.cdId);
    for (const peer of peers) targetMap.set(peer.id, peer);
  }
  const expanded = [...targetMap.values()];
  const allSameSource = !!target && expanded.length > 0 && expanded.every((t) => t.file === target.file && t.cdId === target.cdId);
  const framePeersCount = target ? frame.nodes.filter((n) => n.file === target.file && n.cdId === target.cdId).length : 0;
  const componentSource = target && !isInstanceOp && !picks.some((p) => p.elementId) && allSameSource && expanded.length >= framePeersCount
    ? { file: target.file, cdId: target.cdId }
    : undefined;
  const kind = v.kind === "structural" || v.kind === "experience" ? v.kind : !v.operation && !preview ? "structural" : "direct";
  const finding: ReviewFinding = { kind, id: randomUUID(), revision: 1, frameId: frame.id,
    ...(target ? { elementId: target.id, before: target.styles } : {}),
    ...(expanded.length > 1 ? { elementIds: expanded.map((t) => t.id) } : {}),
    ...(componentSource ? { componentSource } : {}),
    ...(preview && kind === "direct" ? { preview } : {}),
    evidence, impact, correction, verification, priority: v.priority, relatedFrameIds: [...new Set<string>(v.relatedFrameIds)].filter((id) => id !== frame.id) };
  if (kind !== "direct" || v.operation === undefined || v.operation === null) return finding;
  const { scope, changes } = v.operation;
  if (!target || !["element", "instance"].includes(scope) || !Array.isArray(changes) || !changes.length || changes.length > PROPS.length) {
    finding.limitation = "Apply this recommendation in the design/ prototype files.";
    return finding;
  }

  const tokens = new Map([...colorTokens(root), ...sizeTokens(root)].map((t) => [t.name, t]));
  const properties = new Set<string>();
  const normalized: Change[] = [];
  for (const c of changes) {
    const value = short(c?.value, 120);
    if (!value || !PROPS.includes(c.prop) || properties.has(c.prop) || !safeValue(c.prop, value)) break;
    if (c.token !== undefined && (c.prop === "font-weight" || typeof c.token !== "string" || !/^[a-z0-9-]+$/i.test(c.token))) break;
    const token = tokens.get(c.token);
    if (c.token !== undefined && (!token || (c.prop === "font-size") === token.var.startsWith("--color-"))) break;
    properties.add(c.prop);
    normalized.push({ prop: c.prop, value: token ? `var(${token.var})` : value, ...(token ? { token: c.token } : {}) });
  }
  if (normalized.length !== changes.length) {
    warnings.push(`A proposed operation in ${frame.title ?? frame.page} could not be validated.`);
    finding.limitation = "Use the recommendation to implement this correction.";
    return finding;
  }

  try {
    const uniqueTargets = new Map<string, ReviewEvidence["nodes"][number]>();
    for (const t of targetMap.values()) {
      const k = scope === "instance" ? `${t.file}:${t.cdId}:${t.uses[0] ?? ""}` : `${t.file}:${t.cdId}`;
      if (!uniqueTargets.has(k)) uniqueTargets.set(k, t);
    }
    const sharedSet = new Set<string>();
    const editRequests: EditRequest[] = [];
    const operation = { scope, changes: normalized.sort((a, b) => PROPS.indexOf(a.prop) - PROPS.indexOf(b.prop)) };
    for (const t of uniqueTargets.values()) {
      if (![t.file, ...t.uses.map((u) => u.replace(/:\d+:\d+$/, ""))].every((f) => insideProject(root, f)))
        throw new Error("Source or call site is outside the project.");
      const info = editInfo(root, t.file, t.cdId, t.uses);
      if (scope === "instance") {
        if (!info.instance?.ok) throw new Error(info.instance?.reason ?? "There is no editable call site for this element.");
        if (frame.nodes.filter((n) => n.file === t.file && n.cdId === t.cdId && n.uses[0] === t.uses[0]).length !== 1)
          throw new Error("One call site renders several instances. A source edit cannot isolate this occurrence.");
        const sharedFrames = frames.filter((f) => f.nodes.some((n) => n.uses[0] === t.uses[0])).map((f) => f.id);
        if (sharedFrames.length > 1 || !t.uses[0]?.startsWith(baseFile(frame.page) + ":")) sharedFrames.forEach((id) => sharedSet.add(id));
      } else {
        if (!info.element.ok) throw new Error(info.element.reason);
        const sharedFrames = frames.filter((f) => f.nodes.some((n) => n.file === t.file && n.cdId === t.cdId)).map((f) => f.id);
        if ((info.instance && !isolatedVariantSource(frame.page, t.file)) || sharedFrames.length > 1 || frame.nodes.filter((n) => n.file === t.file && n.cdId === t.cdId).length > 1)
          sharedFrames.forEach((id) => sharedSet.add(id));
      }
      editRequests.push({ file: t.file, cdId: t.cdId, uses: t.uses, ...operation });
    }
    if (sharedSet.size) finding.sharedFrames = [...sharedSet];
    planEdits(root, editRequests);
    finding.operation = operation;
  } catch (e) {
    finding.limitation = errorText(e);
  }
  return finding;
}

/** Stage every result before moving an original. A no-clobber link preserves any concurrent file at the destination. */
export function commitReviewEdits(root: string, plans: ReturnType<typeof planEdits>, expected?: Map<string, string>, inputs?: EvidenceInputs) {
  const revisions = new Map<string, string>();
  const entries = plans.filter((p) => p.before !== p.after).map((p) => {
    const stageFile = `${p.file}.cdesign-${randomUUID()}`;
    const stage = join(root, stageFile);
    return { ...p, path: join(root, p.file), stageFile, stage, backup: stage + ".bak", undo: stage + ".undo",
      beforeRevision: expected?.get(p.file), afterRevision: "", displaced: false, published: false };
  });
  const recovery = new Set<string>();
  try {
    for (const e of entries) {
      const original = expected ? verifiedSource(root, e.file, e.beforeRevision) : readReviewedSource(root, e.file);
      if (!original.bytes.equals(Buffer.from(e.before))) throw stale(`${e.file} changed while preparing the edit.`);
      e.beforeRevision = original.revision;
      writeFileSync(e.stage, e.after, { mode: original.mode, flag: "wx" });
      const staged = readReviewedSource(root, e.stageFile);
      if (!staged.bytes.equals(Buffer.from(e.after))) throw stale(`${e.file} changed while staging the edit.`);
      e.afterRevision = staged.revision;
    }
    if (expected && !unchanged(root, expected)) throw stale("Prototype source changed before the batch could be applied.");
    if (inputs && !inputsUnchanged(root, inputs)) throw stale("Rendered evidence changed before the batch could be applied.");
    for (const e of entries) {
      verifiedSource(root, e.file, e.beforeRevision);
      renameSync(e.path, e.backup);
      e.displaced = true;
      // The displaced file is the actual inode at rename time, even if it changed after the preceding check.
      verifiedSource(root, e.stageFile + ".bak", e.beforeRevision);
      linkSync(e.stage, e.path);
      e.published = true;
      verifiedSource(root, e.file, e.afterRevision);
      verifiedSource(root, e.stageFile + ".bak", e.beforeRevision);
      revisions.set(e.file, e.afterRevision);
    }
    if (expected && !unchanged(root, new Map([...expected, ...revisions])))
      throw stale("Prototype source changed while applying the batch.");
    if (inputs && !inputsUnchanged(root, inputs, revisions)) throw stale("Rendered evidence changed while applying the batch.");
    return revisions;
  } catch (error) {
    for (const e of entries.filter((x) => x.displaced).reverse()) {
      try {
        if (e.published) {
          verifiedSource(root, e.file, e.afterRevision);
          renameSync(e.path, e.undo);
          try { verifiedSource(root, e.stageFile + ".undo", e.afterRevision); }
          catch (changed) {
            // A concurrent replacement became the displaced file. Put it back or preserve it separately.
            try { linkSync(e.undo, e.path); } catch { recovery.add(e.undo); }
            throw changed;
          }
        }
        linkSync(e.backup, e.path);
      } catch { recovery.add(e.backup); }
    }
    if (recovery.size) throw stale(`${errorText(error)} Recovery copies: ${[...recovery].join(", ")}`);
    throw error;
  } finally {
    for (const e of entries) {
      rmSync(e.stage, { force: true });
      for (const file of [e.backup, e.undo]) if (!recovery.has(file)) rmSync(file, { force: true });
    }
  }
}

export class DesignReview {
  private sessions = new Map<string, Session>();
  private lastChange?: LastReviewChange;
  private ranking = false;
  private matches = new Map<string, { flowId: string; layout: FlowFrame[]; frames: ReviewEvidence[]; source: Map<string, string>; changeId: string; matches: Compatible[] }>();

  get changeVersion() { return this.lastChange?.id ?? ""; }

  constructor(private root: string, private chat: ProjectChat) {}

  private get(id: string) {
    const s = this.sessions.get(id);
    if (!s) throw new ChatError(404, "This review is no longer available. Start a new review.");
    return s;
  }

  view(id: string): ReviewSession {
    const { scopeLabel, frames, status, error, findings, warnings } = this.get(id);
    return { id, scopeLabel, frames, status, error, findings, warnings };
  }

  /** Inspection accepts registered previews and entries of the running generation only. */
  async inspect(origin: string, body: any) {
    const pages = body?.pages;
    const { w, h } = body ?? {};
    const allowed = new Set(listPages(this.root));
    if (!Array.isArray(pages) || !pages.length || pages.length > 8 ||
      !pages.every(page => short(page, 2000) && (allowed.has(baseFile(page)) || this.chat.isStagedEntry(baseFile(page)) || stagedVariantEntry(this.root, baseFile(page)))) ||
      ![w, h].every(n => Number.isInteger(n) && n >= 200 && n <= 4000)) throw bad("Invalid preview or viewport.");
    const frames: ReviewEvidence[] = [];
    for (const page of pages) {
      const frame = await this.capture(origin, { id: String(frames.length + 1), page, w, h, theme: body.theme === "dark" ? "dark" : "light" }, false, true);
      if (!frame.image || frame.error) throw bad(frame.error || "Missing screenshot.");
      frames.push(frame);
    }
    const { image, width, height } = frames.length === 1
      ? { image: frames[0].image, ...frames[0].dimensions } : await this.contactSheet(frames);
    return { image, width, height, frames: frames.map(({ page, issues, nodes }) => ({
      page, issues, nodes: nodes.slice(0, frames.length === 1 ? 60 : 8).map(({ file, cdId, tag, text }) => ({ file, cdId, tag, text: text.slice(0, 60) })),
    })) };
  }

  private async contactSheet(frames: ReviewEvidence[]) {
    const comparison = frames.map((frame, i) => {
      const file = imageFile(this.root, frame.image!)!;
      return { label: String(i + 1), width: frame.w, shot: {
        data: readFileSync(file.path), mime: file.mime, width: frame.w, height: frame.h, cssWidth: frame.w, cssHeight: frame.h, note: "",
      } };
    });
    const result = await screenshot({ url: "about:blank", comparison, width: 1568, format: "webp", maxEdge: 1568, maxHeight: 0, y: 0 });
    return { image: saveImage(this.root, result.data, new Set()).id, width: result.width, height: result.height };
  }

  private async capture(origin: string, frame: ReviewFrame, inspectOnly = false, validate = false): Promise<ReviewEvidence> {
    const variant = variantDir(frame.page);
    const { token, capture, close } = beginReviewCapture(this.root, validate && variant ? baseFile(frame.page) : undefined, variant);
    try {
      const result = await screenshot({ url: urlOf(origin, frame.page, frame.theme), width: frame.w, theme: frame.theme, validate,
        captureReview: { height: frame.h, inspectOnly, token,
          inspect: `(${reviewNodes.toString()})(document,true).filter(({ element }) => element.getClientRects().length && getComputedStyle(element).visibility === 'visible').slice(0,2500).map(x => x.node)` },
        format: "webp", maxEdge: 1400, maxHeight: 0, y: 0 });
      if (capture.error) throw capture.error;
      if (!inputsUnchanged(this.root, capture.inputs)) throw stale("Rendered evidence changed during capture.");
      const image = inspectOnly ? undefined : saveImage(this.root, result.data, new Set([...this.sessions.values()].flatMap((s) => s.frames.flatMap((f) => f.image ?? [])))).id;
      return { ...frame, image, dimensions: { width: result.width, height: result.height }, issues: result.issues, inputs: capture.inputs, outputs: capture.outputs, nodes: result.review as ReviewEvidence["nodes"] };
    } catch (e) {
      return { ...frame, error: errorText(capture.error ?? e), nodes: [] };
    } finally { close(); }
  }

  start(origin: string, body: any, prepared?: { evidence: ReviewEvidence[]; sources: Map<string, string> }) {
    const theme: ReviewFrame["theme"] = body?.theme === "dark" ? "dark" : "light";
    let frames: ReviewFrame[];
    const flow = typeof body?.flowId === "string" && /^[a-z0-9-]{1,63}$/.test(body.flowId) ? readFlow(this.root, body.flowId) : null;
    if (flow) frames = captureFrames(flow.frames, frameState(flow.frames, body.liveStates), theme);
    else {
      const page = short(body?.page, 1500);
      if (!page || !listPages(this.root).includes(baseFile(page))) throw bad("Open a flow or page to review.");
      const dimension = (v: unknown, fallback: number) => typeof v === "number" && Number.isFinite(v) ? Math.max(200, Math.min(Math.round(v), 4000)) : fallback;
      frames = [{ id: "page", page, theme, w: dimension(body.w, 1280), h: dimension(body.h, 900) }];
    }
    if (!frames.length) throw bad("Add a page to this flow before running a review.");
    if (typeof body?.brief === "string" && body.brief.trim().length > 4000) throw bad("Use up to 4,000 characters for the design brief.");
    const picks = this.picks(body?.picks, frames);
    const id = randomUUID();
    const scopeLabel = picks.length === 1 ? picks[0].label : picks.length ? `${picks.length} selected` : flow?.title ?? frames[0].page;
    const s: Session = { id, scopeLabel, frames, picks, findings: [], evidence: [], warnings: [], sources: prepared?.sources ?? sourceVersions(this.root),
      status: "capturing", layout: flow?.frames, key: flow?.id ?? frames[0].page, brief: short(body.brief, 4000), agent: body.agent, applying: false, intent: ["compare", "improve", "takes"].includes(body?.intent) ? body.intent : undefined };
    for (const [key, previous] of this.sessions) {
      if (this.sessions.size < MAX_SESSIONS) break;
      if (["complete", "failed"].includes(previous.status) && !previous.findings.some((f) => f.refining)) this.sessions.delete(key);
    }
    if (this.sessions.size >= MAX_SESSIONS) throw new ChatError(429, "Too many reviews are running.");
    this.sessions.set(id, s);
    const fail = (e: unknown) => { s.status = "failed"; s.error = errorText(e); };
    try { void this.chat.review(s.agent, (turn) => this.run(origin, s, turn, prepared?.evidence)).catch(fail); }
    catch (e) { fail(e); }
    return this.view(id);
  }

  private picks(raw: unknown, frames: ReviewFrame[]): ReviewPick[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.length > 100) throw bad("Select up to 100 items per review.");
    return raw.map((p) => {
      if (!object(p) || !frames.some((f) => f.id === p.frameId) || (p.elementId !== undefined && !short(p.elementId, 2000))) throw bad("A selected target is no longer available.");
      return { frameId: p.frameId, ...(p.elementId ? { elementId: p.elementId } : {}), label: short(p.label, 160) ?? p.frameId };
    });
  }

  private evidenceText(s: Session, batch: ReviewEvidence[]) {
    const refs = new Map<string, string>();
    const componentGroups: { frameId: string; source: string; tag: string; count: number; elementIds: string[] }[] = [];
    const manifest = batch.map(({ nodes, inputs: _, outputs: _outputs, ...frame }) => {
      const shown = nodes.filter((n) => s.picks.some((p) => p.frameId === frame.id && p.elementId === n.id));
      const others = nodes.filter((n) => !shown.includes(n));
      const summarized = [...shown, ...others.slice(0, 140)].map((n, i) => {
        if (i < 22 && !refs.has(`${n.file}:${n.cdId}`) && s.sources.has(n.file)) {
          refs.set(`${n.file}:${n.cdId}`, sourceSnippet(this.root, n.file, n.cdId).slice(0, 360));
        }
        return { ...n, text: n.text.slice(0, 70) };
      });
      const groups = new Map<string, { tag: string; elementIds: string[] }>();
      for (const n of summarized) {
        const key = `${n.file}:${n.cdId}`;
        const g = groups.get(key);
        if (g) g.elementIds.push(n.id);
        else groups.set(key, { tag: n.tag, elementIds: [n.id] });
      }
      for (const [source, g] of groups) {
        if (g.elementIds.length >= 2) componentGroups.push({ frameId: frame.id, source, tag: g.tag, count: g.elementIds.length, elementIds: g.elementIds });
      }
      return { ...frame, image: undefined, nodes: summarized };
    });
    return JSON.stringify({ manifest, componentGroups, selection: s.picks, sourceExcerpts: Object.fromEntries(refs),
      tokens: [...colorTokens(this.root), ...sizeTokens(this.root)].slice(0, 100).map(({ name, var: cssVar }) => ({ name, cssVar })) });
  }

  private async run(origin: string, s: Session, turn: Parameters<Parameters<ProjectChat["review"]>[1]>[0], prepared: ReviewEvidence[] = []) {
    for (const batch of chunks(s.frames, 3)) {
      const captured = await Promise.all(batch.map((f) => prepared.find((x) => x.id === f.id && x.page === f.page) ?? this.capture(origin, f)));
      s.evidence.push(...captured);
      s.frames = s.frames.map((f) => {
        const item = captured.find((x) => x.id === f.id);
        if (!item) return f;
        const { nodes: _, inputs: _inputs, outputs: _outputs, ...rest } = item;
        return rest;
      });
    }
    const inputs = evidenceInputs(s.evidence);
    if (!unchanged(this.root, s.sources) || !inputsUnchanged(this.root, inputs))
      throw stale("Prototype source or rendered evidence changed during capture. Start a fresh review.");
    s.status = "reviewing";
    const available = s.evidence.filter((f) => !f.error);
    const relevant = available.filter((f) => !s.picks.length || s.picks.some((p) => p.frameId === f.id));
    if (!relevant.length) throw bad("None of the selected frames could be captured.");
    if (s.picks.some((p) => p.elementId && !relevant.find((f) => f.id === p.frameId)?.nodes.some((n) => n.id === p.elementId)))
      throw stale("A selected rendered occurrence is missing from the captured state.");
    const overview = available.map((f) => ({ id: f.id, page: f.page, w: f.w, h: f.h,
      patterns: [...new Set(f.nodes.filter((n) => /^(h[1-3]|button|a|label)$/.test(n.tag)).map((n) => `${n.tag} ${n.text.slice(0, 48)}`))].slice(0, 16) }));
    const results: ReviewFinding[] = [];
    const task = s.intent === "compare" ? "Compare the selected screens and states. Call out actionable gaps between equivalent patterns."
      : s.intent === "takes" ? "Each selected take is a separate editable variant. Give each take a different actionable design direction. Group repeated issues within a take only."
      : s.intent === "improve" ? "Suggest a practical visual improvement for each selected duplicate while preserving its product intent."
      : "";
    let validBatches = 0;
    for (const batch of chunks(relevant, BATCH_SIZE)) {
      const images = batch.flatMap((f) => (f.image && imageFile(this.root, f.image)) || []);
      const allowed = new Set(batch.map((f) => f.id));
      const evidence = this.evidenceText(s, batch);
      try {
        const output = await turn(`${REVIEW_PROMPT}\n${task}\nDesign brief: ${JSON.stringify(s.brief)}\nImage order: ${batch.map((f) => f.id).join(", ")}. Primary targets must be in these images. Other captured frames for comparison: ${JSON.stringify(overview)}\nCaptured evidence JSON:\n${evidence}`, images);
        const list = parseList(output);
        for (const item of list) {
          const finding = normalization(this.root, item, available, s.picks, allowed, s.warnings);
          if (finding) results.push(finding);
          else s.warnings.push("An invalid or ambiguous agent finding was discarded.");
        }
        validBatches++;
      } catch (e) { s.warnings.push(`Batch ${[...allowed].join(", ")}: ${errorText(e)}`); }
    }
    if (!validBatches) throw new ChatError(502, "The agent returned no valid review batches.");
    if (!unchanged(this.root, s.sources) || !inputsUnchanged(this.root, inputs))
      throw stale("Prototype source or rendered evidence changed during the review. Start a fresh review.");
    const seen = new Map<string, ReviewFinding>();
    for (const f of results.sort((a, b) => b.priority - a.priority)) {
      const frame = available.find((x) => x.id === f.frameId)!;
      const node = frame.nodes.find((x) => x.id === f.elementId);
      const intent = f.correction.toLowerCase().replace(/[^a-z0-9]/g, "");
      const key = JSON.stringify([node?.file ?? baseFile(frame.page), node?.cdId, f.operation?.scope === "instance" ? node?.uses[0] : null, f.operation?.changes ?? intent]);
      const previous = seen.get(key);
      if (previous) {
        previous.relatedFrameIds = [...new Set([...previous.relatedFrameIds, f.frameId, ...f.relatedFrameIds])].filter((id) => id !== previous.frameId);
        if (f.frameId === previous.frameId) {
          const merged = [...new Set([...(previous.elementIds ?? (previous.elementId ? [previous.elementId] : [])), ...(f.elementIds ?? (f.elementId ? [f.elementId] : []))])];
          if (merged.length > 1) previous.elementIds = merged;
        }
      }
      else seen.set(key, f);
    }
    s.findings = [...seen.values()].slice(0, MAX_FINDINGS);
    s.status = "complete";
  }

  decide(id: string, body: any) {
    const s = this.get(id);
    const f = s.findings.find((x) => x.id === body?.findingId);
    if (!f || s.status !== "complete") throw bad("Finding not found.");
    if (body.revision !== undefined && f.revision !== body.revision) throw stale("This finding was revised. Review the current changes first.");
    if (s.applying || f.refining || f.decision === "applied") throw stale("This finding cannot change while applying or refining it.");
    if (!["accepted", "dismissed", "pending"].includes(body.decision)) throw bad("Choose accept, dismiss or reset.");
    f.decision = body.decision === "pending" ? undefined : body.decision;
    return this.view(id);
  }

  refine(id: string, body: any) {
    const s = this.get(id);
    const f = s.findings.find((x) => x.id === body?.findingId);
    const feedback = short(body?.feedback, 2000);
    if (!f || !feedback) throw bad("Provide feedback on one finding.");
    if (body.revision !== undefined && f.revision !== body.revision) throw stale("The finding was already revised.");
    if (s.applying || f.refining || f.decision === "applied") throw stale("This finding is already being changed or applied.");
    const frame = s.evidence.find((x) => x.id === f.frameId)!;
    const image = frame.image && imageFile(this.root, frame.image);
    f.refining = true;
    const finish = (e?: unknown) => {
      if (e) s.warnings.push(`Could not revise the finding: ${errorText(e)}`);
      f.refining = false;
    };
    try {
      void this.chat.review(s.agent, async (turn) => {
        if (!unchanged(this.root, s.sources)) throw stale("The source changed. Run a fresh review.");
        const output = await turn(`${REVIEW_PROMPT}\n${REFINE_PROMPT}\nDesign brief: ${JSON.stringify(s.brief)}\nFinding: ${JSON.stringify(f)}\nFeedback: ${JSON.stringify(feedback)}\nOriginal evidence: ${this.evidenceText(s, [frame])}`, image ? [image] : []);
        const values = parseList(output);
        const raw = values[0] as ReviewFinding;
        const revised = values.length === 1 && raw?.id === f.id
          ? normalization(this.root, raw, s.evidence, s.picks, new Set([f.frameId]), s.warnings) : null;
        if (!revised || revised.elementId !== f.elementId || (revised.operation && f.operation && revised.operation.scope !== f.operation.scope))
          throw bad("The agent did not preserve the finding's ID or target.");
        if (!unchanged(this.root, s.sources)) throw stale("The source changed while refining this finding.");
        Object.assign(f, { elementIds: undefined, componentSource: undefined, operation: undefined, preview: undefined, limitation: undefined, sharedFrames: undefined, ...revised, id: f.id, revision: f.revision + 1, decision: undefined });
        finish();
      }).catch(finish);
    } catch (e) { finish(e); }
    return this.view(id);
  }

  private assertFrames(s: Session) {
    if (!s.layout) return;
    const frames = listFlows(this.root).find((f) => f.id === s.key)?.frames;
    if (!frames || !sameFrameEntries(s.layout, frames))
      throw stale("The reviewed frame, entry or viewport changed. Run a fresh review.");
  }

  async apply(origin: string, id: string, body: any) {
    const s = this.get(id);
    if (s.status !== "complete" || s.applying || this.chat.busy) throw stale("Wait for the project agent before applying.");
    const accepted = s.findings.filter((f) => f.decision === "accepted" && f.operation && !f.refining);
    if (!accepted.length) throw bad("Accept a supported change first.");
    const signature = accepted.map((f) => [f.id, f.revision]);
    if (body?.findings && JSON.stringify(body.findings) !== JSON.stringify(signature))
      throw stale("Accepted decisions changed. Check the current review before applying.");
    if (accepted.some((f) => f.sharedFrames?.length) && (!body?.findings || body.confirmShared !== true))
      throw stale("Confirm the affected shared source first.");
    if (!unchanged(this.root, s.sources)) throw stale("Prototype source changed. Start a fresh review before applying.");
    this.assertFrames(s);
    s.applying = true;
    try {
      const originals = new Map<string, ReviewEvidence>();
      const findingTargets = (f: ReviewFinding) => f.elementIds?.length ? f.elementIds : f.elementId ? [f.elementId] : [];
      for (const f of accepted) {
        const frame = s.evidence.find((x) => x.id === f.frameId && !x.error);
        const ids = findingTargets(f);
        if (!frame || !ids.length || !ids.every((eid) => frame.nodes.some((n) => n.id === eid))) throw stale("A reviewed target is no longer available.");
        originals.set(frame.id, frame);
      }
      const fresh = new Map<string, ReviewEvidence>();
      for (const batch of chunks([...originals.values()], 3)) {
        for (const frame of await Promise.all(batch.map((f) => this.capture(origin, f, true)))) fresh.set(frame.id, frame);
      }
      const inputs = evidenceInputs(s.evidence);
      const requests: EditRequest[] = accepted.flatMap((f) => {
        const original = originals.get(f.frameId)!;
        const current = fresh.get(f.frameId)!;
        if (current.error) throw stale(`Could not verify rendered evidence: ${current.error}`);
        const seenKeys = new Set<string>();
        const out: EditRequest[] = [];
        for (const eid of findingTargets(f)) {
          const reviewed = original.nodes.find((n) => n.id === eid)!;
          const occurrences = current.nodes.filter((n) => n.id === reviewed.id && n.tag === reviewed.tag);
          if (occurrences.length !== 1)
            throw stale("The reviewed rendered occurrence changed or is no longer available. Start a fresh review.");
          const node = occurrences[0];
          const k = f.operation!.scope === "instance" ? `${node.file}:${node.cdId}:${node.uses[0] ?? ""}` : `${node.file}:${node.cdId}`;
          if (seenKeys.has(k)) continue;
          seenKeys.add(k);
          out.push({ file: node.file, cdId: node.cdId, uses: node.uses, ...f.operation! });
        }
        if (!sameInputs(original.inputs ?? new Map(), current.inputs ?? new Map()) ||
            !sameInputs(original.outputs ?? new Map(), current.outputs ?? new Map()))
          throw stale("Rendered evidence changed after the review. Start a fresh review.");
        return out;
      });
      if (this.chat.busy || !unchanged(this.root, s.sources) || !inputsUnchanged(this.root, inputs))
        throw stale("Prototype source or rendered evidence changed during revalidation. Start a fresh review.");
      this.assertFrames(s);
      const plans = planReviewEdits(this.root, requests, s.sources);
      const last = accepted.at(-1)!, req = requests.at(-1)!;
      const node = s.evidence.find((f) => f.id === last.frameId)!.nodes.find((n) => n.id === last.elementId)!;
      const sourceTarget = variantSourceTarget(this.root, req.file, req.cdId);
      // HTML component normalization changes columns as well. Use the renderer's source tags for rebasing.
      const locations = new Map(plans.map((p) => [p.file, sourceTagMapping(p.file, p.before, p.after)]));
      const originalPlan = plans.find((plan) => plan.file === sourceTarget.file && plan.before !== plan.after);
      const revisions = commitReviewEdits(this.root, plans, s.sources, inputs);
      for (const f of accepted) f.decision = "applied";
      this.rebase(s, locations);
      for (const [file, next] of revisions) {
        s.sources.set(file, next);
        for (const f of s.evidence) if (f.inputs?.has(file)) f.inputs.set(file, next);
      }
      this.lastChange = {
        id: randomUUID(), sessionId: id, nodeFile: req.file, file: sourceTarget.file, cdId: sourceTarget.file === node.file ? node.cdId : sourceTarget.cdId,
        prior: originalPlan && { file: sourceTarget.file, cdId: sourceTarget.cdId, revision: sourceDigest(originalPlan.before) },
        tag: node.tag, nodeId: node.id, changes: req.changes, callSite: req.scope === "instance" ? node.uses[0] : undefined,
        title: last.correction, frame: s.frames.find((f) => f.id === last.frameId)!, sources: new Map(s.sources),
      };
      this.matches.clear();
      return this.view(id);
    } finally { s.applying = false; }
  }

  private rebase(session: Session, locations: Map<string, Record<string, string>>) {
    const update = (file: string, id: string) => locations.get(file)?.[id] ?? id;
    const nodes = new Map<string, string>();
    for (const frame of session.evidence) for (const node of frame.nodes) {
      const parts = parseNodeId(node.id);
      if (!parts) continue;
      node.cdId = update(node.file, node.cdId);
      node.uses = node.uses.map((use) => {
        const match = /^(.*):(\d+:\d+)$/.exec(use);
        return match ? `${match[1]}:${update(match[1], match[2])}` : use;
      });
      const id = JSON.stringify([node.file, node.cdId, node.uses, parts[3], parts[4]]);
      nodes.set(node.id, id);
      node.id = id;
    }
    for (const f of session.findings) {
      if (f.elementId) f.elementId = nodes.get(f.elementId) ?? f.elementId;
      if (f.elementIds) f.elementIds = f.elementIds.map((id) => nodes.get(id) ?? id);
      if (f.componentSource) f.componentSource = { ...f.componentSource, cdId: update(f.componentSource.file, f.componentSource.cdId) };
    }
    for (const p of session.picks) if (p.elementId) p.elementId = nodes.get(p.elementId) ?? p.elementId;
  }

  private actionSnapshot(flowId: string, body: any) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(flowId)) throw bad("Unknown flow.");
    const flow = readFlow(this.root, flowId);
    const live = frameState(flow.frames, body?.liveStates);
    const theme: ReviewFrame["theme"] = body?.theme === "dark" ? "dark" : "light";
    const frames = captureFrames(flow.frames, live, theme);
    return { flow, live, frames, theme, picks: this.picks(body?.picks, frames) };
  }

  actions(flowId: string, body: any) {
    return this.actionOptions(this.actionSnapshot(flowId, body), body?.intent);
  }

  private actionOptions({ frames, picks }: ReturnType<DesignReview["actionSnapshot"]>, rawIntent: unknown) {
    const selected = frames.filter((f) => picks.some((p) => p.frameId === f.id));
    const title = (f: ReviewFrame) => f.title ?? baseFile(f.page).split("/").at(-1)!.replace(/\.(tsx|html)$/, "");
    const options: ReviewAction[] = [];
    const target = selected[0];
    if (!target) return options;
    const name = selected.length === 1 ? title(target) : `${selected.length} selected frames`;
    const states = frames.filter((f) => f.id !== target.id && f.page !== target.page && baseFile(f.page) === baseFile(target.page) && f.page.includes("#"));
    const compatible = this.lastChange && this.sessions.get(this.lastChange.sessionId)?.evidence
      .some((f) => frames.some((x) => x.id === f.id && baseFile(x.page) === baseFile(f.page)) &&
        f.nodes.some((n) => this.compatibility(n, f, this.lastChange!) !== null));
    options.push({ actionId: "duplicate", targetId: target.id, label: `Duplicate and improve ${name}` });
    if (selected.length === 1) options.push({ actionId: "takes", targetId: target.id, label: `5 takes on ${name}` });
    if (compatible) options.push({ actionId: "cross-frame", targetId: target.id, label: "Make this change in other frames" });
    if (selected.length > 1 || picks.length > 1) options.push({ actionId: "compare", targetId: target.id, label: `Compare ${name}` });
    if (states.length && selected.length === 1) {
      const state = states[0].page.split("#").slice(1).join("#").replace(/[-_/]+/g, " ");
      options.push({ actionId: "state", targetId: states[0].id, label: `Show ${state}` });
      options.push({ actionId: "compare", targetId: states[0].id, label: `Compare ${name} states` });
    }
    const intent = short(rawIntent, 500)?.toLowerCase() ?? "";
    const preferred = /compar/.test(intent) ? "compare" : /\b(takes|alternatives|directions)\b/.test(intent) ? "takes"
      : /\b(duplicate|copy|improve)\b/.test(intent) ? "duplicate" : /\b(menu|state|open)\b/.test(intent) ? "state" : null;
    return preferred ? options.sort((a, b) => Number(b.actionId === preferred) - Number(a.actionId === preferred)) : options;
  }

  async rankActions(flowId: string, body: any) {
    const options = this.actions(flowId, body);
    if (options.length <= 3 || this.chat.busy) return options.slice(0, 3);
    // Rankings are suggestions only. The action handler recomputes eligibility before any mutation.
    try {
      return await this.chat.review(body.agent, async (turn) => {
        this.ranking = true;
        const text = await turn(`${SUGGESTIONS_PROMPT}
JSON: ${JSON.stringify({ intent: short(body.intent, 500), selection: body.picks, latestChange: this.lastChange?.title, options })}`, [], 15_000);
        const list = parseList(text);
        const ranked: ReviewAction[] = [];
        for (const value of list.slice(0, 3)) {
          const item = value as ReviewAction;
          const match = options.find((p) => p.actionId === item?.actionId && p.targetId === item?.targetId);
          if (match && !ranked.some((p) => p.actionId === match.actionId)) ranked.push(match);
        }
        if (!list.length || ranked.length) return ranked;
        return options.slice(0, 3);
      });
    } catch { return options.slice(0, 3); }
    finally { this.ranking = false; }
  }

  async previewFinding(origin: string, id: string, body: any) {
    const s = this.get(id);
    const finding = s.findings.find(f => f.id === body?.findingId && f.revision === body.revision);
    const frame = s.frames.find(f => f.id === finding?.frameId);
    if (!frame || !finding || finding.refining || finding.decision === "applied" || s.applying || this.chat.busy)
      throw stale("The finding is no longer ready to preview.");
    this.assertFrames(s);
    if (!unchanged(this.root, s.sources) || !inputsUnchanged(this.root, evidenceInputs(s.evidence)))
      throw stale("The reviewed design changed. Start a fresh review.");
    const intent = [s.brief, "Implement only this finding in the copy.", finding.correction, finding.impact, finding.verification].filter(Boolean).join("\n");
    const targets = (finding.elementIds ?? [finding.elementId]).map(elementId => ({ frameId: frame.id, elementId, label: finding.correction }));
    let flowId = s.key;
    if (!s.layout) {
      // Standalone previews need a board for comparison, discard and retries.
      flowId = createFlow(this.root, "Preview · " + baseFile(frame.page).split("/").pop()).id;
      updateFlow(this.root, flowId, { frames: [{ id: frame.id, page: frame.page, w: frame.w, h: frame.h }] });
    }
    const flow = readFlow(this.root, flowId);
    const source = { ...flow.frames.find(f => f.id === frame.id)!, page: frame.page };
    const result = await this.takes(origin, { flowId, source, targets, intent, theme: frame.theme, mode: "improve",
      duplicates: [source], previewSession: id }, flow.frames, body.agent ?? s.agent);
    return { ...result, flowId };
  }

  async action(origin: string, flowId: string, body: any) {
    if (body?.actionId === "cross-frame" && this.lastChange && !unchanged(this.root, this.lastChange.sources))
      throw stale("The accepted change or compatible sources have changed. Start a fresh review.");
    const snapshot = this.actionSnapshot(flowId, body);
    const { flow, live, frames, theme, picks } = snapshot;
    const choice = this.actionOptions(snapshot, body.intent).find((a) => a.actionId === body.actionId && a.targetId === body.targetId);
    if (!choice) throw bad("That action is no longer available for the selection.");
    const selected = [...new Set(picks.map((p) => p.frameId))];
    if (choice.actionId === "state") return { focus: choice.targetId, focusPage: frames.find((f) => f.id === choice.targetId)!.page };
    if (choice.actionId === "compare") {
      return { review: this.start(origin, { ...body, flowId, brief: body.intent, intent: "compare", picks: selected.includes(choice.targetId) ? picks
        : [...picks, { frameId: choice.targetId }] }) };
    }
    if (choice.actionId === "cross-frame") return this.crossMatches(origin, flowId, flow.frames, live, theme);
    if (this.chat.busy && !this.ranking) throw stale("Wait for the current project turn before creating variants.");
    const sources = selected.map((id) => ({ ...flow.frames.find((f) => f.id === id)! }));
    for (const source of sources) source.page = live.get(source.id) ?? source.page;
    if (choice.actionId === "takes" || body.generate === true) {
      const duplicate = choice.actionId === "duplicate";
      const intent = short(body.intent, 4000);
      if (typeof body.intent === "string" && body.intent.trim() && !intent) throw bad("Use up to 4,000 characters for the design brief.");
      let reference: string | undefined;
      if (body.iterate) {
        const [source] = sources;
        const items = source.stack ?? [{ page: source.page, title: source.title }];
        const active = items.find(item => item.page === body.iterate.page);
        if (!duplicate || sources.length !== 1 || !active) throw stale("The selected design changed.");
        if (body.iterate.reference) {
          reference = items.find(item => item !== active && item.page === body.iterate.reference)?.page;
          if (!reference) throw stale("The second design is no longer in the stack.");
        }
        source.page = active.page;
        source.title = active.title;
      }
      const modes = duplicate ? ["polish", "improve", "reimagine"] : ["visual", "ux", "mixed"];
      const mode = modes.includes(body.mode) ? body.mode : duplicate ? "improve" : "mixed";
      return this.takes(origin, { flowId, source: sources[0], theme, mode, targets: picks, reference,
        duplicates: duplicate ? sources : undefined, intent }, flow.frames, body.agent);
    }
    const variants = createReviewVariants(this.root, flow.frames, sources, ["Improved"]);
    const { added } = variants;
    let published = false;
    try {
      const versions = sourceVersions(this.root);
      const prepared: ReviewEvidence[] = [];
      const variantPicks: ReviewPick[] = [];
      for (const [index, variant] of added.entries()) {
        const picks = snapshot.picks.filter((p) => p.frameId === sources[index].id && p.elementId);
        if (!picks.length) {
          variantPicks.push({ frameId: variant.id, label: variant.title ?? variant.id });
          continue;
        }
        const target = await this.capture(origin, { ...variant, theme });
        if (target.error) throw stale(`Could not capture the selected occurrence in the variant: ${target.error}`);
        prepared.push(target);
        for (const pick of picks) variantPicks.push(this.mapVariantPick(target, pick));
      }
      if (!unchanged(this.root, versions)) throw stale("Source changed while checking the selected variants. Try again.");
      updateFlow(this.root, flowId, { frames: [...flow.frames, ...added], placementVersion: placementVersion(flow.frames) });
      published = true;
      const review = this.start(origin, { ...body, flowId, brief: body.intent, picks: variantPicks, intent: "improve" }, { evidence: prepared, sources: versions });
      return { added: variantPicks, review };
    } catch (error) {
      if (published) updateFlow(this.root, flowId, { frames: flow.frames, placementVersion: placementVersion([...flow.frames, ...added]) });
      variants.discard();
      throw error;
    }
  }

  async retryChat(origin: string, body: unknown) {
    const { conv, item } = this.chat.retryInput(body);
    if (!conv.takes) return this.chat.retry(body);
    const { recipe } = conv.takes;
    const flow = readFlow(this.root, recipe.flowId);
    if (!takesInputsCurrent(this.root, recipe) || flow.errors.length || !sourceFramesCurrent(flow.frames, recipe))
      throw stale("The original frame or its files changed. Start a new generation from the board.");
    if (takesPublished(flow.frames, conv.takes))
      throw stale("The takes are already on the board.");
    try { return await this.takes(origin, recipe, flow.frames, { id: conv.id }, conv.id, item); }
    catch (e) { throw e instanceof ChatError ? e : stale((e as Error).message); }
  }

  /** Each attempt owns fresh variant folders. Only a completed run adds its deck to the board. */
  private async takes(origin: string, recipe: TakesRecipe, layout: FlowFrame[], agent: unknown, conversationId?: string, replay?: Conversation["items"][number]) {
    const { flowId, source, duplicates } = recipe;
    const owner = randomUUID();
    const variants = createReviewVariants(this.root, layout, duplicates ?? [source], duplicates ? ["Improved"] : Array.from({ length: 5 }, (_, i) => `Take ${i + 1}`), owner);
    const { added } = variants;
    const baseTitle = source.title || baseFile(source.page).split("/").pop()?.replace(/\.(tsx|html)$/, "") || source.id;
    const deck: FlowFrame = {
      id: added[0].id,
      page: added[0].page,
      title: baseTitle,
      x: added[0].x,
      y: added[0].y,
      w: source.w,
      h: source.h,
      originalPage: source.page,
      stack: added.map((f) => ({ page: f.page, title: f.title })),
    };
    try {
      const takes = { recipe: { ...recipe, inputs: variants.inputs }, deck, owner };
      const text = (duplicates ? "Duplicate and improve " : "Design 5 distinct takes on ") + baseTitle +
        " (" + (recipe.mode ?? "mixed") + ")" + (recipe.intent ? "\n" + recipe.intent : "");
      const generation = designGeneration(this.root, this.chat, agent, takes,
        (frame, inspectOnly) => this.capture(origin, frame, inspectOnly, true), async frames => (await this.contactSheet(frames)).image);
      const published = () => {
        const session = recipe.previewSession && this.sessions.get(recipe.previewSession);
        if (!session) return;
        // The preview appends to the existing frame without changing its cover.
        // Keep all previously reviewed inputs pinned to their original revisions.
        try {
          const folder = variantDir(deck.page)!;
          for (const file of projectFiles(this.root, join(this.root, folder))) {
            if (SOURCE_EXTENSION.test(file)) session.sources.set(file, readReviewedSource(this.root, file).revision);
          }
        } catch { session.warnings.push("Could not verify the new preview. Review again before applying changes."); }
      };
      return await this.chat.task(agent, text, "flow:" + flowId, { conversationId, takes, replay, generation, published });
    } catch (error) {
      variants.discard();
      throw error;
    }
  }

  /** Keep the source frame when discarding an in-place stack. Only delete unreferenced copies. */
  discard(flowId: string, body: any) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(flowId)) throw bad("Unknown flow.");
    const flow = readFlow(this.root, flowId);
    const frame = flow.frames.find((f) => f.id === body?.frameId);
    if (!frame) throw stale("That take is no longer on the canvas.");
    const folders = [...new Set([frame.page, ...(frame.stack ?? []).map((s) => s.page)].map((p) => variantDir(baseFile(p))).filter((d): d is string => Boolean(d)))];
    if (!folders.length) throw bad("Only takes and duplicates can be discarded.");
    if (this.chat.busy) throw stale("Wait for the agent to finish before discarding a take.");
    // Discard generated alternatives without removing the source or other board pages.
    const frames = flow.frames.filter(f => f !== frame);
    if (frame.originalPage && frame.stack?.some(item => item.page === frame.originalPage)) {
      const keep = frame.stack.filter(item => !variantDir(item.page) || item.page === frame.originalPage);
      frames.splice(flow.frames.indexOf(frame), 0, { ...frame, originalPage: undefined,
        page: !variantDir(frame.page) || keep.some(item => item.page === frame.page) ? frame.page : keep[0].page,
        stack: keep.length > 1 ? keep : undefined });
    }
    const next = updateFlow(this.root, flowId, { frames, placementVersion: placementVersion(flow.frames) });
    const remaining = listFlows(this.root).flatMap((f) => f.frames.flatMap((fr) => [fr, ...(fr.stack ?? []).map((s) => ({ ...fr, page: s.page })), ...(fr.originalPage ? [{ ...fr, page: fr.originalPage }] : [])]));
    for (const folder of folders) discardVariant(this.root, folder, remaining);
    this.matches.clear();
    return { frames: next.frames };
  }

  /** Promote a chosen variant onto the original design files, collapse the stack, and delete unreferenced copies. */
  replace(flowId: string, body: any) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(flowId)) throw bad("Unknown flow.");
    const flow = readFlow(this.root, flowId);
    const frame = flow.frames.find((f) => f.id === body?.frameId);
    if (!frame) throw stale("That stack is no longer on the canvas.");
    if (!frame.originalPage) throw bad("This stack has no original page to replace.");
    const page = typeof body?.page === "string" ? body.page : "";
    const inFrame = frame.page === page || (frame.stack?.some((item) => item.page === page) ?? false);
    if (!page || !inFrame) throw stale("That variant is no longer in this stack.");
    if (page === frame.originalPage || !variantDir(baseFile(page))) throw bad("Choose a generated variant to replace the original.");
    if (this.chat.busy) throw stale("Wait for the agent to finish before replacing the original.");

    const updatedFiles = promoteVariant(this.root, page);
    const keep = frame.stack?.filter((item) => !variantDir(baseFile(item.page)) || item.page === frame.originalPage) ?? [];
    const replacement: FlowFrame = {
      ...frame,
      originalPage: undefined,
      page: frame.originalPage,
      stack: keep.length > 1 ? keep : undefined,
    };
    const frames = flow.frames.map((f) => (f === frame ? replacement : f));
    const next = updateFlow(this.root, flowId, { frames, placementVersion: placementVersion(flow.frames) });
    this.matches.clear();
    return { frames: next.frames, updatedFiles };
  }

  private mapVariantPick(frame: ReviewEvidence, pick: ReviewPick): ReviewPick {
    const missing = () => stale("The selected occurrence could not be identified in a variant. No variants were added.");
    const parts = parseNodeId(pick.elementId);
    if (!parts || typeof parts[0] !== "string" || typeof parts[1] !== "string" || !Array.isArray(parts[2])) throw missing();
    const [file, cdId, uses, ordinal, identity] = parts;
    const target = variantTarget(this.root, frame.page, file, cdId);
    const chain = uses.map((use) => {
      const location = typeof use === "string" && /^(.*):(\d+:\d+)$/.exec(use);
      const mapped = location && variantTarget(this.root, frame.page, location[1], location[2]);
      if (!mapped) throw missing();
      return `${mapped.file}:${mapped.cdId}`;
    });
    if (!target) throw missing();
    const id = JSON.stringify([target.file, target.cdId, chain, ordinal, identity]);
    if (frame.nodes.filter((n) => n.id === id).length !== 1) throw missing();
    return { ...pick, frameId: frame.id, elementId: id };
  }

  private compatibility(node: ReviewEvidence["nodes"][number], frame: ReviewEvidence, last: LastReviewChange) {
    if (baseFile(frame.page) === baseFile(last.frame.page) || node.tag !== last.tag) return null;
    const target = variantSourceTarget(this.root, node.file, node.cdId, last.prior);
    if (target.file !== last.file || target.cdId !== (target.prior ? last.prior?.cdId : last.cdId)) return null;
    if (node.file === last.nodeFile && (!node.uses[0] || node.uses[0] === last.callSite || !last.callSite)) return null;
    try {
      const info = editInfo(this.root, node.file, node.cdId, node.uses);
      const scope: EditRequest["scope"] = info.instance ? "instance" : "element";
      if (scope === "instance" && !info.instance?.ok || scope === "element" && !info.element.ok) return null;
      const peers = frame.nodes.filter((n) => n.file === node.file && n.cdId === node.cdId && (scope === "element" || n.uses[0] === node.uses[0]));
      if (peers.length !== 1) return null;
      const callSite = scope === "instance" ? node.uses[0] : `${node.file}:${node.cdId}`;
      // A call site in a shared parent would edit its siblings. Confirm only sites owned by the entry.
      if (scope === "instance" && !callSite?.startsWith(baseFile(frame.page) + ":")) return null;
      return { scope, callSite };
    } catch { return null; }
  }

  private async crossMatches(origin: string, flowId: string, layout: FlowFrame[], live: Map<string, string>, theme: ReviewFrame["theme"]) {
    const last = this.lastChange;
    if (!last || this.chat.busy) throw stale("A completed source change is required. Wait for the project agent.");
    if (!unchanged(this.root, last.sources)) throw stale("The accepted change or compatible sources have changed. Start a fresh review.");
    const source = new Map(last.sources);
    const frames: ReviewEvidence[] = [];
    for (const batch of chunks(captureFrames(layout, live, theme), 3))
      frames.push(...await Promise.all(batch.map((f) => this.capture(origin, f))));
    const acceptedFrame = frames.find((f) => f.page === last.frame.page && f.w === last.frame.w && f.h === last.frame.h && f.theme === last.frame.theme)
      ?? await this.capture(origin, last.frame);
    if (!acceptedFrame.nodes.some((n) => n.id === last.nodeId))
      throw stale("The accepted occurrence is no longer present in its reviewed state.");
    if (!unchanged(this.root, source) || last !== this.lastChange || !sameFrameEntries(layout, readFlow(this.root, flowId).frames))
      throw stale("The prototype changed while matching call sites.");
    const matches: Compatible[] = frames.flatMap((frame) => frame.nodes.flatMap((node) => {
      const match = this.compatibility(node, frame, last);
      return match ? [{ frameId: frame.id, elementId: node.id, title: frame.title ?? frame.page, callSite: match.callSite }] : [];
    }));
    if (!matches.length) throw bad("No compatible editable call sites were found.");
    const id = randomUUID();
    if (this.matches.size >= 10) this.matches.delete(this.matches.keys().next().value!);
    this.matches.set(id, { flowId, layout, frames, source, changeId: last.id, matches });
    return { matchId: id, matches, correction: last.title };
  }

  async crossApply(origin: string, id: string, raw: unknown, states?: unknown) {
    const check = this.matches.get(id), last = this.lastChange;
    const assertCurrent = () => {
      if (!check || !last || this.matches.get(id) !== check || this.lastChange !== last || check.changeId !== last.id || this.chat.busy ||
        !unchanged(this.root, check.source) || !sameFrameEntries(check.layout, readFlow(this.root, check.flowId).frames))
        throw stale("The cross-frame change is stale. Match call sites again.");
      return { check, last };
    };
    const active = assertCurrent();
    const live = frameState(active.check.layout, states);
    if (!Array.isArray(raw) || !raw.length || raw.length > active.check.matches.length) throw bad("Select compatible call sites to apply.");
    const matches = raw.map((item: any) => {
      const match = active.check.matches.find((m) => m.frameId === item?.frameId && m.elementId === item?.elementId);
      if (!match) throw bad("Unknown or incompatible call site.");
      return match;
    });
    const frames = new Map<string, ReviewEvidence>();
    for (const frameId of new Set(matches.map((m) => m.frameId))) {
      const frame = active.check.frames.find((f) => f.id === frameId)!;
      if (live.has(frameId) && live.get(frameId) !== frame.page)
        throw stale("A matched frame changed state. Match call sites again.");
      frames.set(frameId, await this.capture(origin, frame));
    }
    if (!(await this.capture(origin, active.last.frame)).nodes.some((n) => n.id === active.last.nodeId))
      throw stale("The accepted occurrence is no longer present in its reviewed state.");
    assertCurrent();
    const requests: EditRequest[] = matches.map((match) => {
      const frame = frames.get(match.frameId)!;
      const node = frame.nodes.find((n) => n.id === match.elementId);
      const hit = node && this.compatibility(node, frame, active.last);
      if (!node || !hit || hit.callSite !== match.callSite)
        throw stale("The selected occurrence or call site changed. Match call sites again.");
      return { file: node.file, cdId: node.cdId, uses: node.uses, scope: hit.scope, changes: active.last.changes };
    });
    const plans = planReviewEdits(this.root, requests, active.check.source);
    const changes = commitReviewEdits(this.root, plans, active.check.source);
    this.matches.clear();
    const exact = parseNodeId(active.last.nodeId)!;
    const identityFiles = [active.last.file, active.last.nodeFile, ...exact[2].map((u) => u.replace(/:\d+:\d+$/, ""))];
    const versions = new Map(active.check.source);
    for (const [file, version] of changes) versions.set(file, version);
    this.lastChange = identityFiles.some((file) => changes.has(file)) ? undefined : { ...active.last, id: randomUUID(), sources: versions };
    return { applied: requests.length };
  }

  handoff(id: string) {
    const s = this.get(id);
    const findings = s.findings.filter((f) => !f.refining && (f.decision === "accepted" || f.decision === "applied"));
    return [IMPLEMENT_PROMPT, ...findings.map((f) => {
      const frame = s.evidence.find((x) => x.id === f.frameId)!;
      const targetIds = f.elementIds?.length ? f.elementIds : f.elementId ? [f.elementId] : [];
      const matchedNodes = targetIds.map((eid) => frame.nodes.find((n) => n.id === eid)).filter((n): n is NonNullable<typeof n> => !!n);
      const node = matchedNodes[0];
      const refs = [frame, ...s.evidence.filter((x) => f.relatedFrameIds.includes(x.id) || f.sharedFrames?.includes(x.id))];
      const uniqueSources = [...new Set(matchedNodes.map((n) => `${n.file}:${n.cdId}`))];
      const sourceLines = matchedNodes.length > 1
        ? [
            `Affected elements (${matchedNodes.length}${uniqueSources.length === 1 ? `, shared component ${uniqueSources[0]}` : `, ${uniqueSources.length} separate sources — consider unifying into a shared component`}):`,
            ...matchedNodes.map((n) => `- ${n.file}:${n.cdId}, <${n.tag}> ${JSON.stringify(n.text)}; call sites: ${n.uses.join(", ") || "none"}`),
          ]
        : node ? [`Exact source: ${node.file}:${node.cdId}, <${node.tag}> ${JSON.stringify(node.text)}; call sites: ${node.uses.join(", ") || "none"}`] : [];
      return [
        `### ${f.correction}`, `Prototype status: ${f.decision === "applied" ? "already applied" : "accepted for implementation"}`,
        `References: ${refs.map((r) => `${r.page} (${r.w}×${r.h}, ${r.theme})`).join(", ")}`,
        ...sourceLines,
        ...(frame.image ? [`Captured frame: .cdesign/chat-images/${frame.image}`] : []),
        `Evidence: ${f.evidence}`, `Impact: ${f.impact}`,
        ...(f.operation ? [`Scope: ${f.operation.scope}`, `Before: ${JSON.stringify(f.before)}`, `Proposed: ${JSON.stringify(f.operation.changes)}`] : []),
        ...(f.preview ? [`Previewed change: ${JSON.stringify(f.preview)}`] : []),
        `Expected behavior and verification: ${f.verification}`,
      ].join("\n");
    })].join("\n\n");
  }
}
