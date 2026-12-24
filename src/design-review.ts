import { randomUUID } from "node:crypto";
import { readFileSync, linkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { placementVersion } from "./board-layout";
import { beginReviewCapture, inputVersion, PREVIEW_OWNER, privatePreviewFolder, type EvidenceInputs, type ReviewBuilds } from "./review-capture";
import { readReviewedSource, sourceDigest } from "./review-sources";
import { ChatError, ProjectChat, type Conversation } from "./chat";
import { imageFile, saveImage } from "./chat-images";
import { editInfo, planEdits, PROPS, type Change, type EditRequest } from "./edit";
import { baseFile, listFlows, readFlow, updateFlow, type FlowFrame } from "./flows";
import { insideProject, listPages, sourceSnippet } from "./modes";
import { projectFiles } from "./project";
import { MAX_NOTES, noteOnNode, noteTiers } from "./review-notes";
import { readComments, update as updateComments, type Comment } from "./store";
import { reviewNodes, type ReviewPick } from "./review-dom";
import { pruneSites, saveSite, siteCode, type SiteFiles } from "./review-sites";
import type { IssueElement } from "./page-checks";
import { RESPONSIVE_SIZES, screenshot, sharedChrome, type SharedChrome } from "./shot";
import { colorTokens, sizeTokens } from "./tokens";
import { designGeneration } from "./design-generation";
import { GENERATED_BLOCKED } from "./generated-guard";
import { PREVIEW_EDIT_PROMPT, PREVIEW_TOO_LARGE, parsePreviewEdits, previewCopy, previewTurns, writePreviewEdits } from "./review-preview-edits";
import { loadReviews, removeReview, saveReview } from "./review-store";
import { sourceFramesCurrent, createReviewVariants, discardVariant, isolatedVariantSource, promoteVariant, sourceTagMapping, stagedVariantEntry, variantDir, variantFoldersInFrames, variantSourceTarget, variantTarget, takesPublished, takesInputsCurrent, type TakesRecipe } from "./review-variants";
import { captureFiles, recordFileUndo, undoState } from "./undo";
import { ALTERNATIVES_PROMPT, DEFAULT_ALTERNATIVES, IMPLEMENT_PROMPT, MAX_ALTERNATIVES, NOTE_SIZE, NOTES_PROMPT, previewPending, RESPONSIVE_NOTE, PROPOSAL_FIELDS, REFINE_PROMPT, REVIEW_CATEGORIES, versionPreviewPending, REVIEW_PROMPT, SUGGESTIONS_PROMPT, type ApplyPlan, type ApplyReport, type ReviewAction, type ReviewCategory, type ReviewProgress, type ReviewEvidence as CapturedFrame, type ReviewFinding, type ReviewFrame, type ReviewGenerated, type ReviewNote, type ReviewPreview, type ReviewProposal, type ReviewSession, type ReviewVersion } from "./review-contract";

/** Each take gets its own direction, so the agent produces visibly different screens rather than five copies. */
const BATCH_SIZE = 5;
const MAX_FINDINGS = 30;
const MAX_SESSIONS = 20;
/** Generated review previews: copies per agent turn (half the image limit, like designGeneration) and attempts per finding revision. */
const PREVIEW_BATCH = 4;
const PREVIEW_ATTEMPTS = 3;
/** A review stays active while a viewer polls it. Closed or abandoned reviews stop generating previews. */
const PREVIEW_IDLE_MS = 120_000;
const SOURCE_EXTENSION = /\.(?:[mc]?[jt]sx?|html|css|json|svg)$/i;
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
/**
 * Fixed preview failure categories. Repair prompts and the viewer get these, never raw browser or
 * compiler output, which can carry page content or paths back to the provider.
 */
const PREVIEW_PROBLEM = {
  noEdits: "The agent made no edits for this suggestion.",
  unchanged: "The preview copy looks the same as the original.",
  build: "The preview copy could not be built or loaded.",
  runtime: "The preview copy threw an error while rendering.",
  empty: "The preview copy rendered an empty page.",
  blocked: "The preview copy used a file, module or stylesheet feature that generated previews cannot load.",
  timeout: "The preview copy did not finish rendering in time.",
  overflow: "The preview copy scrolls sideways at one of the screen sizes.",
  save: "The edits could not be saved into the preview copy.",
  repair: "The repair attempt for this preview failed.",
} as const;
const renderProblem = (error?: string) => error?.includes(GENERATED_BLOCKED) ? PREVIEW_PROBLEM.blocked
  : error?.includes("did not finish within") ? PREVIEW_PROBLEM.timeout : PREVIEW_PROBLEM.build;
/** Hard limit for rendering one generated copy, Chrome start included. */
const PREVIEW_CAPTURE_MS = 60_000;
const bad = (s: string) => new ChatError(400, s);
const stale = (s: string) => new ChatError(409, s);
const chunks = <T,>(list: T[], n: number) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));
const short = (v: unknown, max = 700) => typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : null;
const object = (v: any) => v && typeof v === "object" && !Array.isArray(v);
const urlOf = (origin: string, page: string, theme: string) => {
  const [file, ...hash] = page.split("#");
  return `${origin}/p/${file.split("/").map(encodeURIComponent).join("/")}?raw&cd-capture=${theme}${hash.length ? "#" + hash.join("#") : ""}`;
};

type ReviewEvidence = CapturedFrame & { dimensions?: { width: number; height: number }; issues?: string[]; elements?: IssueElement[]; inputs?: EvidenceInputs; outputs?: Map<string, string>;
  /** The same frame at the standard screen widths other than its own. */
  sizes?: ReviewEvidence[]; served?: SiteFiles };

function inputsUnchanged(root: string, inputs: EvidenceInputs, revisions?: Map<string, string>) {
  try {
    return [...inputs].every(([file, version]) => inputVersion(root, file) === (revisions?.get(file) ?? version));
  } catch { return false; }
}

function sameInputs(a: ReadonlyMap<string, string | null>, b: ReadonlyMap<string, string | null>) {
  return a.size === b.size && [...a].every(([file, version]) => b.get(file) === version);
}

const everySize = (frames: ReviewEvidence[]) => frames.flatMap((f) => [f, ...f.sizes ?? []]);
const imagesOf = (frames: ReviewEvidence[]) => everySize(frames).flatMap((f) => f.image ?? []);

function evidenceInputs(frames: ReviewEvidence[]): EvidenceInputs {
  const inputs: EvidenceInputs = new Map();
  for (const frame of everySize(frames)) for (const [file, version] of frame.inputs ?? []) {
    if (inputs.has(file) && inputs.get(file) !== version) throw stale("Rendered evidence changed between frames. Start a fresh review.");
    inputs.set(file, version);
  }
  return inputs;
}

/** The note as it was when the review started, so a later edit or resolution is never overwritten. */
type NoteLink = Pick<Comment, "id" | "text" | "file" | "cdId" | "uses" | "page" | "createdAt"> & {
  targets: { frameId: string; nodeIds: string[] }[];
  /** Part of the agent's answer for this note was dropped, so applying the rest cannot complete it. */
  incomplete?: boolean;
};

type Session = Omit<ReviewSession, "notes"> & {
  noteLinks?: NoteLink[];
  /** A note review the user closed: it claims no notes and takes no more decisions. */
  ended?: boolean;
  key: string;
  agent: unknown;
  sources: Map<string, string>;
  evidence: ReviewEvidence[];
  picks: ReviewPick[];
  applying: boolean;
  brief?: string | null;
  intent?: "compare" | "improve" | "takes" | "notes";
  layout?: FlowFrame[];
  origin: string;
  /** Last viewer read. Generated previews run only for reviews a viewer still shows. */
  seen: number;
  closed?: boolean;
  live: Omit<ReviewProgress, "elapsedMs" | "quietMs"> & { startedAt: number; activityAt: number };
};

/** Inline previews show CSS or copy on the reviewed element. Everything else gets an isolated generated copy. */
const inlinePreview = (f: ReviewFinding) => !!(f.elementId && (f.operation?.changes.length ||
  (f.preview?.styles && Object.keys(f.preview.styles).length) || f.preview?.text !== undefined));
const needsGenerated = (f: ReviewFinding) => f.kind !== "direct" || !inlinePreview(f);
const previewQueued = (f: ReviewFinding) => f.generated?.status === "queued" && previewPending(f);
const versionQueued = (f: ReviewFinding, v: ReviewVersion) => v.generated?.status === "queued" && versionPreviewPending(f, v);
/** Everything a review still has to render: findings first, then their alternative versions. */
const previewUnits = (s: Session) => [
  ...s.findings.filter(previewQueued).map((f) => ({ owner: f as { generated?: ReviewGenerated }, finding: f })),
  ...s.findings.flatMap((f) => (f.versions ?? []).filter((v) => versionQueued(f, v))
    .map((v) => ({ owner: v as { generated?: ReviewGenerated }, finding: { ...f, ...proposalOf(v), generated: v.generated } as ReviewFinding }))),
];
const proposalOf = (from: ReviewProposal) => Object.fromEntries(PROPOSAL_FIELDS.map((k) => [k, from[k]])) as ReviewProposal;
const linked = (s: Session, noteId: string) => s.findings.filter((f) => f.noteIds?.includes(noteId));
/** Every finding for the note was rejected. */
const noteRejected = (s: Session, link: NoteLink) => {
  const found = linked(s, link.id);
  return !!found.length && !link.incomplete && found.every((f) => f.decision === "dismissed");
};
/** Every finding for the note was either applied or rejected, and something was applied. */
const noteImplemented = (s: Session, link: NoteLink) => {
  const found = linked(s, link.id);
  return !link.incomplete && found.some((f) => f.decision === "applied") && found.every((f) => f.decision === "applied" || f.decision === "dismissed");
};
/** The stored note, only while it is still the draft this review read. */
const sameNote = (c: Comment | undefined, link: NoteLink) => !!c && c.status === "draft" && c.text === link.text && c.file === link.file &&
  c.cdId === link.cdId && c.page === link.page && c.createdAt === link.createdAt && JSON.stringify(c.uses ?? []) === JSON.stringify(link.uses ?? []);
const interrupted = "cdesign closed while this version was being written.";

export type Compatible = { frameId: string; elementId: string; title: string; callSite: string };
type LastReviewChange = { id: string; sessionId: string; file: string; cdId: string; nodeFile: string; callSite?: string;
  prior?: { file: string; revision: string; cdId: string };
  tag: string; nodeId: string; changes: Change[]; title: string; frame: ReviewFrame; sources: Map<string, string>;
  /** Review-owned preview output that may appear after `sources` was taken. */
  ignore: (file: string) => boolean };

function sourceVersions(root: string) {
  return new Map(projectFiles(root).filter((f) => !/^design\/flows\/[^/]+\.json$/.test(f) && SOURCE_EXTENSION.test(f))
    .map((f) => [f, readReviewedSource(root, f).revision]));
}

/** `ignore` skips trusted review-owned output (generated preview copies). Every other added, removed or changed file counts. */
function unchanged(root: string, versions: Map<string, string>, ignore?: (file: string) => boolean) {
  try {
    const current = sourceVersions(root);
    for (const file of versions.keys()) if (!current.has(file) && !ignore?.(file)) return false;
    return [...current].every(([file, revision]) => versions.get(file) === revision || ignore?.(file));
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

/** The frames a notes review captures first: each note's nearest candidates. */
function firstTiers(links: NoteLink[], frames: ReviewFrame[]) {
  const first = new Set(links.flatMap((link) => noteTiers(link, frames)[0] ?? []));
  return frames.filter((f) => first.has(f));
}

/** Each top-level `[...]` span in text, in order; brackets inside JSON strings do not count. */
function arraySpans(text: string) {
  const spans: string[] = [];
  const stack: string[] = [];
  let start = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === "\\") i++; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = stack.length > 0;
    else if (c === "[" || c === "{") { if (!stack.length) { if (c === "{") continue; start = i; } stack.push(c === "[" ? "]" : "}"); }
    else if ((c === "]" || c === "}") && stack.length) {
      if (stack.pop() !== c) { stack.length = 0; continue; }
      if (!stack.length) spans.push(text.slice(start, i + 1));
    }
  }
  return spans;
}

/**
 * The findings array in an agent reply. Agents often wrap it in a code fence or a sentence, or add a closing remark,
 * so the reply is searched for its last array that parses. A reply with no array (a refusal, an error such as
 * "Cannot read the image", plain prose) fails with that reply quoted rather than as a JSON syntax error.
 */
export function parseList(output: string): unknown[] {
  if (output.length > 60_000) throw new Error("The review response was too large.");
  const text = output.trim();
  if (!text) throw new Error("The agent returned an empty reply instead of a findings list.");
  for (const span of arraySpans(text).reverse()) {
    let value: unknown;
    try { value = JSON.parse(span); } catch { continue; }
    if (!Array.isArray(value) || !value.every((v) => object(v))) continue;
    if (value.length > 12) throw new Error("The agent returned more than 12 findings in one batch.");
    return value;
  }
  const said = text.replace(/\s+/g, " ");
  throw new Error(`The agent replied without a findings list: “${said.length > 200 ? said.slice(0, 200) + "…" : said}”`);
}

/** The complete objects of a JSON array that may still be streaming. */
export function partialObjects(text: string): any[] {
  const out: any[] = [];
  let depth = 0, start = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === "\\") i++; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = depth > 0;
    else if (c === "{") { if (!depth++) start = i; }
    else if (c === "}" && depth && !--depth) try { out.push(JSON.parse(text.slice(start, i + 1))); } catch { /* not a finding */ }
  }
  return out;
}

/** A suggestion as the progress card shows it: which frame, which element, what is proposed. */
function progressNotes(output: string, frames: ReviewEvidence[]): ReviewProgress["notes"] {
  return partialObjects(output).flatMap((v) => {
    const frame = frames.find((f) => f.id === v?.frameId), text = typeof v?.correction === "string" && v.correction.slice(0, 200);
    if (!frame || !text) return [];
    const node = frame.nodes.find((n) => n.id === v.elementId);
    const label = node?.text.trim().replace(/\s+/g, " ").slice(0, 40);
    return [{ frameId: frame.id, ...(node ? { target: `<${node.tag}>${label ? ` “${label}”` : ""}` } : {}), text }];
  });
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
export function commitReviewEdits(root: string, plans: ReturnType<typeof planEdits>, expected?: Map<string, string>, inputs?: EvidenceInputs, ignore?: (file: string) => boolean) {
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
    if (expected && !unchanged(root, expected, ignore)) throw stale("Prototype source changed before the batch could be applied.");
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
    if (expected && !unchanged(root, new Map([...expected, ...revisions]), ignore))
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

/** What the captures of one batch share: page builds, unless each must rebuild, and one Chrome, unless they render generated code. */
type SharedCaptures = { builds?: ReviewBuilds; chrome?: SharedChrome };

export class DesignReview {
  private sessions = new Map<string, Session>();
  private lastChange?: LastReviewChange;
  private ranking = false;
  /** Variant folders created by review previews in this daemon. Only these may change without staling a review. */
  private owned = new Set<string>();
  /** The running preview batch, so closing its review stops it. */
  private generating: { session: string; abort: AbortController } | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private matches = new Map<string, { flowId: string; layout: FlowFrame[]; frames: ReviewEvidence[]; source: Map<string, string>; ignore: (file: string) => boolean; changeId: string; matches: Compatible[] }>();

  get changeVersion() { return this.lastChange?.id ?? ""; }

  /** `changed` tells the viewer that which notes a review holds may have changed. */
  constructor(private root: string, private chat: ProjectChat, private changed: () => void = () => {}) {
    this.restore();
  }

  private save(s: Session) {
    if (this.sessions.get(s.id) === s) saveReview(this.root, s.id, { session: s, owned: [...this.owned] });
  }

  /** Work that was running when the daemon stopped cannot resume: the review says so, and queued previews wait for a viewer. */
  private restore() {
    const saved = loadReviews<{ session: Session; owned: string[] }>(this.root)
      .sort((a, b) => a.session.live.startedAt - b.session.live.startedAt);
    for (const { session: s, owned } of saved) {
      for (const folder of owned) this.owned.add(folder);
      Object.assign(s, { applying: false, seen: 0 });
      if (s.status === "capturing" || s.status === "reviewing")
        Object.assign(s, { status: "failed", error: "The review was interrupted when cdesign closed. Run it again." });
      for (const f of s.findings) {
        f.refining = false;
        f.exploring = undefined;
        if (f.generated?.status === "running") f.generated.status = "queued";
        for (const v of f.versions ?? []) {
          if (v.status === "proposing") Object.assign(v, { status: "failed", error: interrupted });
          if (v.generated?.status === "running") v.generated.status = "queued";
        }
      }
      this.sessions.set(s.id, s);
    }
  }

  private get(id: string) {
    const s = this.sessions.get(id);
    if (!s) throw new ChatError(404, "This review is no longer available. Start a new review.");
    return s;
  }

  view(id: string): ReviewSession {
    const s = this.get(id);
    const { scopeLabel, frames, status, error, findings, warnings, category, canceled, lastApplyReport } = s;
    const notes = s.noteLinks && this.notes(s);
    const { startedAt, activityAt, ...live } = s.live;
    const running = !canceled && !s.closed && (status === "capturing" || status === "reviewing");
    let staleState = false;
    try { staleState = !!(s.sources?.size && !this.current(s)); } catch { staleState = true; }
    return {
      id, scopeLabel, frames, status, error, findings, warnings,
      ...(notes ? { notes } : {}),
      ...(category ? { category } : {}),
      ...(canceled ? { canceled: true } : {}),
      ...(staleState ? { stale: true } : {}),
      ...(lastApplyReport ? { lastApplyReport } : {}),
      ...(running ? { progress: { ...live, elapsedMs: Date.now() - startedAt, quietMs: Date.now() - activityAt } } : {}),
    };
  }

  /** A viewer read keeps the review active, so its queued previews continue. */
  read(id: string, origin?: string) {
    const s = this.get(id);
    // A restored review may be read through a daemon on another port.
    if (origin) s.origin = origin;
    s.seen = Date.now();
    if (previewUnits(s).length) this.schedule();
    return this.view(id);
  }

  private notes(s: Session): ReviewNote[] {
    const stored = new Map(readComments(this.root).map((c) => [c.id, c]));
    return s.noteLinks!.map((link) => {
      const c = stored.get(link.id);
      const found = linked(s, link.id);
      const outcome: ReviewNote["outcome"] = c?.status === "done" && c.resolution && c.text === link.text ? c.resolution
        : !sameNote(c, link) ? "stale"
        : s.status === "complete" && !found.length ? "unaddressed"
        : noteRejected(s, link) ? "rejected"
        : found.length && found.some((f) => f.decision === "accepted") && found.every((f) => f.decision) ? "accepted" : "pending";
      return { id: link.id, text: link.text, frameIds: link.targets.map((t) => t.frameId), outcome };
    });
  }

  /** Notes an open review holds, so nothing else delivers them to an agent at the same time. */
  claims() {
    const out = new Map<string, { id: string; key: string }>();
    for (const s of this.sessions.values()) {
      if (s.ended || s.status === "failed") continue;
      // Once the agent has answered, a note without a suggestion is free again.
      for (const link of s.noteLinks ?? []) if (s.status !== "complete" || linked(s, link.id).length) out.set(link.id, { id: s.id, key: s.key });
    }
    return out;
  }

  /** Marks notes done only where the stored note is still the one that was reviewed. */
  private resolveNotes(s: Session, resolution: "implemented" | "rejected") {
    const due = (s.noteLinks ?? []).filter((link) => resolution === "rejected" ? noteRejected(s, link) : noteImplemented(s, link));
    if (!due.length) return;
    updateComments(this.root, (list) => {
      for (const link of due) {
        const c = list.find((x) => x.id === link.id);
        if (sameNote(c, link)) Object.assign(c!, { status: "done", resolution });
      }
    });
  }

  close(id: string) {
    const s = this.get(id);
    const wasRunning = s.status === "capturing" || s.status === "reviewing";
    s.closed = true;
    if (wasRunning) {
      s.canceled = true;
      s.status = s.findings.length ? "complete" : "failed";
      if (!s.findings.length) s.error = "Review canceled. Completed captures are retained.";
    }
    if (s.noteLinks && !s.ended) {
      this.resolveNotes(s, "rejected");
      s.ended = true;
    }
    this.save(s);
    if (this.generating?.session === id) this.generating.abort.abort();
    this.changed();
    return this.view(id);
  }

  /** Review-owned preview output, except files the given evidence actually rendered. */
  private ignore(s?: Session) {
    return this.ownedOutput(s?.evidence ?? []);
  }

  private ownedOutput(frames: ReviewEvidence[], also: (file: string) => boolean = () => true) {
    const inputs = new Set(everySize(frames).flatMap((f) => [...f.inputs?.keys() ?? []]));
    return (file: string) => {
      const folder = variantDir(file);
      return !!folder && this.owned.has(folder) && !inputs.has(file) && also(file);
    };
  }

  private current(s: Session) {
    return unchanged(this.root, s.sources, this.ignore(s)) && inputsUnchanged(this.root, evidenceInputs(s.evidence));
  }

  /** Inspection accepts registered previews and entries of the running generation only, never a private review preview copy. */
  async inspect(origin: string, body: any) {
    const pages = body?.pages;
    const { w, h } = body ?? {};
    const allowed = new Set(listPages(this.root));
    if (!Array.isArray(pages) || !pages.length || pages.length > 8 ||
      !pages.every(page => short(page, 2000) && !privatePreviewFolder(this.root, baseFile(page)) && (allowed.has(baseFile(page)) || this.chat.isStagedEntry(baseFile(page)) || stagedVariantEntry(this.root, baseFile(page)))) ||
      ![w, h].every(n => Number.isInteger(n) && n >= 200 && n <= 4000)) throw bad("Invalid preview or viewport.");
    const frames: ReviewEvidence[] = [];
    for (const page of pages) {
      const frame = await this.capture(origin, { id: String(frames.length + 1), page, w, h, theme: body.theme === "dark" ? "dark" : "light" }, false, true, undefined, true);
      if (!frame.image || frame.error) throw bad(frame.error || "Missing screenshot.");
      frames.push(frame);
    }
    const { image, width, height } = frames.length === 1
      ? { image: frames[0].image, ...frames[0].dimensions } : await this.contactSheet(frames);
    return { image, width, height, frames: frames.map(({ page, issues, elements, nodes }) => ({
      page, issues, ...(elements?.length ? { elements } : {}),
      // Source tags of the whole page cost far more than the findings, so they are opt-in. Icon internals say nothing.
      ...(body.nodes ? { nodes: nodes.filter((n) => !/^(path|use|g|circle|rect|line|polyline|polygon|ellipse|defs)$/.test(n.tag))
        .slice(0, frames.length === 1 ? 60 : 8).map(({ file, cdId, tag, text }) => ({ file, cdId, tag, text: text.slice(0, 60) })) } : {}),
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

  /** `generated` renders a review preview copy: abortable, under a hard deadline, reading only `allow`ed design files. */
  private async capture(origin: string, frame: ReviewFrame, inspectOnly = false, validate = false,
    generated?: { signal: AbortSignal; allow: (file: string) => boolean }, stateCheck = false, shared?: SharedCaptures): Promise<ReviewEvidence> {
    const variant = variantDir(frame.page);
    const { token, capture, close } = beginReviewCapture(this.root, validate && variant ? baseFile(frame.page) : undefined, variant, generated?.allow, shared?.builds);
    try {
      const shot = { url: urlOf(origin, frame.page, frame.theme), width: frame.w, theme: frame.theme, validate, stateCheck,
        captureReview: { height: frame.h, inspectOnly, token,
          inspect: `(${reviewNodes.toString()})(document,true).filter(({ element }) => element.getClientRects().length && getComputedStyle(element).visibility === 'visible').slice(0,2500).map(x => x.node)` },
        format: "webp" as const, maxEdge: 1400, maxHeight: 0, y: 0 };
      const result = generated ? await screenshot({ ...shot, signal: generated.signal, deadline: PREVIEW_CAPTURE_MS })
        : shared?.chrome ? await shared.chrome.shoot({ ...shot, deadline: 45_000 }) : await screenshot({ ...shot, deadline: 45_000 });
      if (capture.error) throw capture.error;
      if (!inputsUnchanged(this.root, capture.inputs)) throw stale("Rendered evidence changed during capture.");
      const image = inspectOnly ? undefined : saveImage(this.root, result.data, new Set([...this.sessions.values()].flatMap((s) => [...s.frames.flatMap((f) => f.image ?? []), ...imagesOf(s.evidence), ...s.findings.flatMap((f) => f.generated?.image ?? [])]))).id;
      return { ...frame, image, dimensions: { width: result.width, height: result.height }, issues: result.issues, ...(stateCheck ? { elements: result.elements } : {}), inputs: capture.inputs, outputs: capture.outputs, served: capture.served, nodes: result.review as ReviewEvidence["nodes"] };
    } catch (e) {
      return { ...frame, error: errorText(capture.error ?? e), nodes: [] };
    } finally { close(); }
  }

  /** Captures that check a change before it is written: one Chrome, but every page is rebuilt. */
  private async freshCaptures<T>(run: (capture: (origin: string, frame: ReviewFrame, inspectOnly?: boolean) => Promise<ReviewEvidence>) => Promise<T>): Promise<T> {
    const chrome = sharedChrome();
    try { return await run((origin, frame, inspectOnly) => this.capture(origin, frame, inspectOnly, false, undefined, false, { chrome })); }
    finally { await chrome.close(); }
  }

  /** A frame at its own size, then at each standard width it does not already have. */
  private async captureSizes(origin: string, frame: ReviewFrame, primary?: ReviewEvidence,
    generated?: { signal: AbortSignal; allow: (file: string) => boolean }, shared?: SharedCaptures): Promise<ReviewEvidence> {
    // Preview copies run generated code, so each of their captures keeps a Chrome of its own.
    const own: SharedCaptures | undefined = shared ? undefined : { builds: new Map(), chrome: generated ? undefined : sharedChrome() };
    const using = shared ?? own;
    try {
      const main = primary ?? await this.capture(origin, frame, false, true, generated, false, using);
      if (main.error) return { ...main, sizes: [] };
      const wanted = RESPONSIVE_SIZES.filter(({ width }) => width !== frame.w);
      const size = ({ width, height }: (typeof wanted)[number]) => this.capture(origin, { ...frame, w: width, h: height }, false, true, generated, false, using);
      if (!generated) return { ...main, sizes: await Promise.all(wanted.map(size)) };
      const sizes: ReviewEvidence[] = [];
      for (const one of wanted) {
        generated.signal.throwIfAborted();
        sizes.push(await size(one));
      }
      return { ...main, sizes };
    } finally { await own?.chrome?.close(); }
  }

  /** The notes a start request names, or the open review that already holds them for this same scope. */
  private noteLinks(raw: unknown, key: string): { resume: string } | { links: NoteLink[] } {
    if (!Array.isArray(raw) || !raw.length || raw.length > MAX_NOTES || !raw.every((n) => short(n, 100)) || new Set(raw).size !== raw.length)
      throw bad(`Choose 1 to ${MAX_NOTES} notes.`);
    const claims = this.claims();
    const held = raw.flatMap((n: string) => claims.get(n) ?? []);
    if (held.length) {
      if (held.some((h) => h.key !== key)) throw stale("Some of these notes are in a review of another flow or page. End that review first.");
      return { resume: held[0].id };
    }
    const stored = new Map(readComments(this.root).map((c) => [c.id, c]));
    return { links: raw.map((n: string) => {
      const c = stored.get(n);
      if (!c || c.status !== "draft") throw stale("A note was removed or already sent. Check the notes and try again.");
      return { id: c.id, text: c.text, file: c.file, cdId: c.cdId, uses: c.uses ?? [], page: c.page, createdAt: c.createdAt, targets: [] };
    }) };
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
    const category = typeof body?.category === "string" && (REVIEW_CATEGORIES as readonly string[]).includes(body.category)
      ? (body.category as ReviewCategory)
      : undefined;
    if (body?.frameIds !== undefined && body?.intent !== "notes") {
      if (!Array.isArray(body.frameIds) || !body.frameIds.length || !body.frameIds.every((x: unknown) => typeof x === "string")) {
        throw bad("Select at least one frame to review.");
      }
      const wanted = new Set<string>(body.frameIds);
      const selected = frames.filter((f) => wanted.has(f.id));
      if (selected.length !== wanted.size) throw bad("A selected frame is no longer in this flow.");
      frames = selected;
    }
    frames = frames.map((f) => ({ ...f, captureStatus: "pending" as const }));
    const key = flow?.id ?? frames[0].page;
    const notes = body?.intent === "notes" ? this.noteLinks(body.notes, key) : undefined;
    if (notes && "resume" in notes) return this.read(notes.resume, origin);
    const noteLinks = notes && "links" in notes ? notes.links : undefined;
    const picks = notes ? [] : this.picks(body?.picks, frames);
    const id = randomUUID();
    const scopeLabel = noteLinks ? `${noteLinks.length} ${noteLinks.length === 1 ? "note" : "notes"}`
      : picks.length === 1 ? picks[0].label : picks.length ? `${picks.length} selected`
        : flow && frames.length < flow.frames.length ? `${frames.length} of ${flow.frames.length} frames`
          : flow?.title ?? frames[0].page;
    // A notes review starts on the nearest frames of each note; `run` widens only for notes it does not find there.
    const s: Session = { id, scopeLabel, frames: noteLinks ? firstTiers(noteLinks, frames) : frames, picks, findings: [], evidence: [], warnings: [], sources: prepared?.sources ?? sourceVersions(this.root),
      status: "capturing", layout: flow?.frames, key, brief: short(body.brief, 4000), ...(category ? { category } : {}), agent: body.agent, applying: false,
      intent: notes ? "notes" : ["compare", "improve", "takes"].includes(body?.intent) ? body.intent : undefined, noteLinks,
      origin, seen: Date.now(), live: { startedAt: Date.now(), activityAt: Date.now(), batch: 0, batches: 0, frameIds: [], notes: [] } };
    for (const [key, previous] of this.sessions) {
      if (this.sessions.size < MAX_SESSIONS) break;
      if (["complete", "failed"].includes(previous.status) && !previous.findings.some((f) => f.refining || f.exploring || f.generated?.status === "running" || f.versions?.some((v) => v.generated?.status === "running"))) { this.sessions.delete(key); removeReview(this.root, key); }
    }
    if (this.sessions.size >= MAX_SESSIONS) throw new ChatError(429, "Too many reviews are running.");
    this.sessions.set(id, s);
    this.save(s);
    const fail = (e: unknown) => {
      if (s.canceled || s.closed) return;
      s.status = "failed"; s.error = errorText(e); this.save(s); this.changed();
    };
    try { void this.chat.review(s.agent, (turn) => this.run(origin, s, turn, prepared?.evidence, frames)).catch(fail); }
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
    const manifest = batch.map(({ nodes, inputs: _, outputs: _outputs, sizes, served: _served, ...frame }) => {
      const shown = nodes.filter((n) => s.picks.some((p) => p.frameId === frame.id && p.elementId === n.id) ||
        s.noteLinks?.some((l) => l.targets.some((t) => t.frameId === frame.id && t.nodeIds.includes(n.id))));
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
      return { ...frame, image: undefined, sizes: sizes?.map(({ w, h, issues, error }) => ({ w, h, issues, error })), nodes: summarized };
    });
    const notes = s.noteLinks?.flatMap((l) => {
      const targets = l.targets.filter((t) => batch.some((f) => f.id === t.frameId)).map((t) => ({ frameId: t.frameId, nodeIds: t.nodeIds.slice(0, 20) }));
      return targets.length ? [{ id: l.id, text: l.text, targets }] : [];
    });
    return JSON.stringify({ manifest, componentGroups, selection: s.picks, ...(notes ? { notes } : {}), sourceExcerpts: Object.fromEntries(refs),
      tokens: [...colorTokens(this.root), ...sizeTokens(this.root)].slice(0, 100).map(({ name, var: cssVar }) => ({ name, cssVar })) });
  }

  /** Retries only failed frame captures, preserving all previously successful captures and findings. */
  async retryCaptures(origin: string, id: string, body?: { frameIds?: unknown }) {
    const s = this.get(id);
    if (s.status === "capturing" || s.status === "reviewing") throw stale("Wait for the current review step to finish.");
    const filter = Array.isArray(body?.frameIds) ? new Set(body.frameIds.filter((x): x is string => typeof x === "string")) : null;
    const failed = s.frames.filter((f) => (f.error || f.captureStatus === "failed") && (!filter || filter.has(f.id)));
    if (!failed.length) throw bad("No failed frame captures to retry.");
    for (const f of failed) f.captureStatus = "capturing";
    this.save(s);
    const recaptured = await Promise.all(failed.map((f) => {
      const clean: ReviewFrame = { id: f.id, page: f.page, title: f.title, w: f.w, h: f.h, theme: f.theme };
      return s.noteLinks ? this.capture(origin, clean, false, true) : this.captureSizes(origin, clean);
    }));
    for (const item of recaptured) {
      const idx = s.evidence.findIndex((e) => e.id === item.id);
      if (idx >= 0) s.evidence[idx] = item;
      else s.evidence.push(item);
      s.frames = s.frames.map((f) => {
        if (f.id !== item.id) return f;
        const { nodes: _, inputs: _inputs, outputs: _outputs, sizes: _sizes, served: _served, ...rest } = item;
        return { ...rest, captureStatus: item.error ? "failed" as const : "ready" as const };
      });
    }
    this.save(s);
    return this.view(id);
  }

  private async run(origin: string, s: Session, turn: Parameters<Parameters<ProjectChat["review"]>[1]>[0], prepared: ReviewEvidence[] = [], scope: ReviewFrame[] = s.frames) {
    const collect = async (wanted: ReviewFrame[]) => {
      const shared = { builds: new Map(), chrome: sharedChrome() } satisfies SharedCaptures;
      try { await collectWith(wanted, shared); } finally { await shared.chrome.close(); }
    };
    const collectWith = async (wanted: ReviewFrame[], shared: SharedCaptures) => {
      const frames = [...new Set(wanted)];
      s.frames = [...s.frames, ...frames.filter((f) => !s.frames.some((x) => x.id === f.id))];
      for (const batch of chunks(frames.filter((f) => !s.evidence.some((x) => x.id === f.id)), 3)) {
        if (s.canceled || s.closed) return;
        const batchIds = new Set(batch.map((f) => f.id));
        s.frames = s.frames.map((f) => (batchIds.has(f.id) ? { ...f, captureStatus: "capturing" as const } : f));
        s.live.frameIds = [...batchIds];
        s.live.activityAt = Date.now();
        this.save(s);
        const captured = await Promise.all(batch.map((f) => {
          const ready = prepared.find((x) => x.id === f.id && x.page === f.page);
          // A note is read at the size it was written on; other widths would only slow the review down.
          return s.noteLinks ? ready ?? this.capture(origin, f, false, true, undefined, false, shared) : this.captureSizes(origin, f, ready, undefined, shared);
        }));
        if (s.canceled || s.closed) return;
        s.evidence.push(...captured);
        s.frames = s.frames.map((f) => {
          const item = captured.find((x) => x.id === f.id);
          if (!item) return f;
          const { nodes: _, inputs: _inputs, outputs: _outputs, sizes: _sizes, served: _served, ...rest } = item;
          return { ...rest, captureStatus: item.error ? "failed" as const : "ready" as const };
        });
        this.save(s);
      }
    };
    if (s.noteLinks) {
      // Capture one tier of candidate frames at a time and stop at the first tier that shows each note.
      let pending = s.noteLinks.map((link) => ({ link, tiers: noteTiers(link, scope) }));
      for (let level = 0; pending.length; level++) {
        if (s.canceled || s.closed) return;
        await collect(pending.flatMap((p) => p.tiers[level] ?? []));
        if (s.canceled || s.closed) return;
        pending = pending.filter(({ link, tiers }) => {
          const tier = tiers[level];
          if (!tier) return false;
          link.targets = s.evidence.filter((f) => !f.error && tier.some((t) => t.id === f.id)).flatMap((f) => {
            const nodeIds = f.nodes.filter((n) => noteOnNode(link, n)).map((n) => n.id);
            return nodeIds.length ? [{ frameId: f.id, nodeIds }] : [];
          });
          return !link.targets.length;
        });
      }
    } else await collect(s.frames);
    if (s.canceled || s.closed) return;
    const inputs = evidenceInputs(s.evidence);
    if (!unchanged(this.root, s.sources, this.ignore(s)) || !inputsUnchanged(this.root, inputs))
      throw stale("Prototype source or rendered evidence changed during capture. Start a fresh review.");
    s.status = "reviewing";
    const available = s.evidence.filter((f) => !f.error);
    const noted = s.noteLinks?.filter((l) => l.targets.length);
    if (noted && !noted.length) throw bad("None of these notes are visible on the captured screens. They are still open.");
    const relevant = available.filter((f) => noted ? noted.some((l) => l.targets.some((t) => t.frameId === f.id))
      : !s.picks.length || s.picks.some((p) => p.frameId === f.id));
    if (!relevant.length) throw bad("None of the selected frames could be captured.");
    if (s.picks.some((p) => p.elementId && !relevant.find((f) => f.id === p.frameId)?.nodes.some((n) => n.id === p.elementId)))
      throw stale("A selected rendered occurrence is missing from the captured state.");
    const overview = available.map((f) => ({ id: f.id, page: f.page, w: f.w, h: f.h,
      patterns: [...new Set(f.nodes.filter((n) => /^(h[1-3]|button|a|label)$/.test(n.tag)).map((n) => `${n.tag} ${n.text.slice(0, 48)}`))].slice(0, 16) }));
    const results: ReviewFinding[] = [];
    const task = s.intent === "notes" ? NOTES_PROMPT
      : s.intent === "compare" ? "Compare the selected screens and states. Call out actionable gaps between equivalent patterns."
      : s.intent === "takes" ? "Each selected take is a separate editable variant. Give each take a different actionable design direction. Group repeated issues within a take only."
      : s.intent === "improve" ? "Suggest a practical visual improvement for each selected duplicate while preserving its product intent."
      : "";
    const categoryNote = s.category ? `Focus category: ${s.category}. Prioritize concrete ${s.category} issues.` : "";
    let validBatches = 0;
    // At most 12 findings come back per turn, so notes are asked about at most 12 at a time.
    const batches = noted ? chunks(noted, 12).flatMap((group) =>
      chunks(relevant.filter((f) => group.some((l) => l.targets.some((t) => t.frameId === f.id))), BATCH_SIZE)) : chunks(relevant, BATCH_SIZE);
    for (const [index, batch] of batches.entries()) {
      if (s.canceled || s.closed) return;
      const shown = everySize(batch).filter((f) => f.image && imageFile(this.root, f.image));
      const images = shown.map((f) => imageFile(this.root, f.image!)!);
      const allowed = new Set(batch.map((f) => f.id));
      const evidence = this.evidenceText(s, batch);
      const done = s.live.notes;
      Object.assign(s.live, { batch: index + 1, batches: batches.length, frameIds: [...allowed], activityAt: Date.now() });
      let closed = 0;
      const watch = {
        activity: () => { if (!s.canceled && !s.closed) s.live.activityAt = Date.now(); },
        text: (partial: string) => {
          if (s.canceled || s.closed) return;
          const braces = partial.lastIndexOf("}");
          if (braces === closed) return;
          closed = braces;
          s.live.notes = [...done, ...progressNotes(partial, batch)];
        },
      };
      try {
        const output = await turn(`${s.noteLinks ? REVIEW_PROMPT.slice(0, REVIEW_PROMPT.indexOf(RESPONSIVE_NOTE)) + NOTE_SIZE : REVIEW_PROMPT}\n${task}${categoryNote ? `\n${categoryNote}` : ""}\nDesign brief: ${JSON.stringify(s.brief)}\nImage order (frame and viewport width): ${shown.map((f) => `${f.id} ${f.w}px`).join(", ")}. Primary targets must be in these images. Other captured frames for comparison: ${JSON.stringify(overview)}\nCaptured evidence JSON:\n${evidence}`, images, undefined, watch);
        if (s.canceled || s.closed) return;
        s.live.notes = [...done, ...progressNotes(output, batch)];
        const list = parseList(output);
        for (const item of list) {
          const finding = normalization(this.root, item, available, s.picks, allowed, s.warnings);
          if (finding && (!s.noteLinks || this.linkNotes(s, finding, item, batch))) { results.push(finding); continue; }
          for (const link of s.noteLinks ?? []) if ((item as any)?.noteIds?.includes?.(link.id)) link.incomplete = true;
          s.warnings.push("An invalid or ambiguous agent finding was discarded.");
        }
        validBatches++;
      } catch (e) { s.warnings.push(`Batch ${[...allowed].join(", ")}: ${errorText(e)}`); }
    }
    if (!validBatches) throw new ChatError(502, `The agent returned no valid review batches. ${s.warnings.at(-1) ?? ""}`.trim());
    if (!unchanged(this.root, s.sources, this.ignore(s)) || !inputsUnchanged(this.root, inputs))
      throw stale("Prototype source or rendered evidence changed during the review. Start a fresh review.");
    const seen = new Map<string, ReviewFinding>();
    for (const f of results.sort((a, b) => b.priority - a.priority)) {
      const frame = available.find((x) => x.id === f.frameId)!;
      const node = frame.nodes.find((x) => x.id === f.elementId);
      const intent = f.correction.toLowerCase().replace(/[^a-z0-9]/g, "");
      const key = JSON.stringify([node?.file ?? baseFile(frame.page), node?.cdId, f.operation?.scope === "instance" ? node?.uses[0] : null, f.operation?.changes ?? intent]);
      const previous = seen.get(key);
      if (previous) {
        if (f.noteIds) previous.noteIds = [...new Set([...previous.noteIds ?? [], ...f.noteIds])];
        previous.relatedFrameIds = [...new Set([...previous.relatedFrameIds, f.frameId, ...f.relatedFrameIds])].filter((id) => id !== previous.frameId);
        if (f.frameId === previous.frameId) {
          const merged = [...new Set([...(previous.elementIds ?? (previous.elementId ? [previous.elementId] : [])), ...(f.elementIds ?? (f.elementId ? [f.elementId] : []))])];
          if (merged.length > 1) previous.elementIds = merged;
        }
      }
      else seen.set(key, f);
    }
    s.findings = [...seen.values()].slice(0, MAX_FINDINGS);
    const dropped = [...seen.values()].slice(MAX_FINDINGS).flatMap((f) => f.noteIds ?? []);
    for (const link of s.noteLinks ?? []) if (dropped.includes(link.id)) link.incomplete = true;
    const unaddressed = s.noteLinks?.filter((l) => !linked(s, l.id).length).length;
    if (unaddressed) s.warnings.push(`${unaddressed} ${unaddressed === 1 ? "note has" : "notes have"} no suggestion here and stayed open.`);
    for (const f of s.findings) if (needsGenerated(f)) f.generated = { revision: f.revision, status: "queued", attempts: 0 };
    s.status = "complete";
    this.save(s);
    this.changed();
    this.schedule();
  }

  /** A note finding must name notes of this batch and stay on the elements (or component) they were left on. */
  private linkNotes(s: Session, finding: ReviewFinding, raw: unknown, batch: ReviewEvidence[]) {
    const ids = (raw as { noteIds?: unknown })?.noteIds;
    if (!Array.isArray(ids) || !ids.length) return false;
    const frame = batch.find((f) => f.id === finding.frameId)!;
    const links = [...new Set(ids)].map((id) => s.noteLinks!.find((l) => l.id === id && l.targets.some((t) => t.frameId === frame.id)));
    if (links.some((l) => !l)) return false;
    const targets = finding.elementIds ?? (finding.elementId ? [finding.elementId] : []);
    const source = (nodeId: string) => { const n = frame.nodes.find((x) => x.id === nodeId); return n && `${n.file}:${n.cdId}`; };
    const noted = new Set(links.flatMap((l) => l!.targets.find((t) => t.frameId === frame.id)!.nodeIds.map(source)));
    if (!targets.every((id) => noted.has(source(id)))) return false;
    finding.noteIds = links.map((l) => l!.id);
    return true;
  }

  decide(id: string, body: any) {
    const s = this.get(id);
    const f = s.findings.find((x) => x.id === body?.findingId);
    if (!f || s.status !== "complete") throw bad("Finding not found.");
    if (body.revision !== undefined && f.revision !== body.revision) throw stale("This finding was revised. Review the current changes first.");
    if (s.ended) throw stale("This review has ended.");
    if (s.applying || f.refining || f.decision === "applied") throw stale("This finding cannot change while applying or refining it.");
    if (!["accepted", "dismissed", "pending"].includes(body.decision)) throw bad("Choose accept, dismiss or reset.");
    f.decision = body.decision === "pending" ? undefined : body.decision;
    // A reset makes a dismissed finding's queued previews eligible again.
    if (previewUnits(s).length) this.schedule();
    this.save(s);
    return this.view(id);
  }

  refine(id: string, body: any) {
    const s = this.get(id);
    const f = s.findings.find((x) => x.id === body?.findingId);
    const feedback = short(body?.feedback, 2000);
    if (!f || !feedback) throw bad("Provide feedback on one finding.");
    if (body.revision !== undefined && f.revision !== body.revision) throw stale("The finding was already revised.");
    if (s.applying || f.refining || f.exploring || f.decision === "applied") throw stale("This finding is already being changed or applied.");
    const frame = s.evidence.find((x) => x.id === f.frameId)!;
    const image = frame.image && imageFile(this.root, frame.image);
    f.refining = true;
    const finish = (e?: unknown) => {
      if (e) s.warnings.push(`Could not revise the finding: ${errorText(e)}`);
      f.refining = false;
      this.save(s);
    };
    try {
      void this.chat.review(s.agent, async (turn) => {
        if (!unchanged(this.root, s.sources, this.ignore(s))) throw stale("The source changed. Run a fresh review.");
        const output = await turn(`${REVIEW_PROMPT}\n${REFINE_PROMPT}\nDesign brief: ${JSON.stringify(s.brief)}\nFinding: ${JSON.stringify({ ...f, generated: undefined })}\nFeedback: ${JSON.stringify(feedback)}\nOriginal evidence: ${this.evidenceText(s, [frame])}`, image ? [image] : []);
        const values = parseList(output);
        const raw = values[0] as ReviewFinding;
        const revised = values.length === 1 && raw?.id === f.id
          ? normalization(this.root, raw, s.evidence, s.picks, new Set([f.frameId]), s.warnings) : null;
        if (!revised || revised.elementId !== f.elementId || (revised.operation && f.operation && revised.operation.scope !== f.operation.scope))
          throw bad("The agent did not preserve the finding's ID or target.");
        if (!unchanged(this.root, s.sources, this.ignore(s))) throw stale("The source changed while refining this finding.");
        // With versions, a revision is one more of them, so the original stays as it was.
        const versions = this.syncActive(f);
        Object.assign(f, { elementIds: undefined, componentSource: undefined, operation: undefined, preview: undefined, limitation: undefined, sharedFrames: undefined, ...revised, id: f.id, revision: f.revision + 1, decision: undefined, noteIds: f.noteIds });
        // A revision gets its own preview. Earlier generated copies stay on the board.
        f.generated = needsGenerated(f) ? { revision: f.revision, status: "queued", attempts: 0 } : undefined;
        if (versions) {
          const id = randomUUID();
          versions.push({ ...proposalOf(f), id, status: "ready", direction: feedback, generated: f.generated });
          f.activeVersion = id;
        }
        finish();
        this.schedule();
      }).catch(finish);
    } catch (e) { finish(e); }
    return this.view(id);
  }

  /** Writes the finding's live proposal back into the version it came from. */
  private syncActive(f: ReviewFinding) {
    const active = f.versions?.find((v) => v.id === f.activeVersion);
    if (active) Object.assign(active, proposalOf(f), { generated: f.generated });
    return f.versions;
  }

  private changeable(id: string, body: any) {
    const s = this.get(id);
    const f = s.findings.find((x) => x.id === body?.findingId);
    if (!f || s.status !== "complete") throw bad("Finding not found.");
    if (f.revision !== body.revision) throw stale("This finding was revised. Review the current changes first.");
    if (s.ended || s.applying || f.refining || f.decision === "applied") throw stale("This finding cannot change now.");
    return { s, f };
  }

  /**
   * Proposes other versions of one finding, or retries a failed one. The current proposal, its decision
   * and the design are left as they are: only `select` changes the proposal.
   */
  alternatives(id: string, body: any) {
    const { s, f } = this.changeable(id, body);
    if (f.exploring) throw stale("Versions are already being generated for this finding.");
    this.assertFrames(s);
    if (!this.current(s)) throw stale("The reviewed design changed. Start a fresh review.");
    s.closed = false;
    if (body.retry !== undefined) {
      const version = f.versions?.find((v) => v.id === body.retry && v.id !== f.activeVersion);
      if (!version) throw bad("That version is no longer available.");
      if (version.status === "failed") {
        Object.assign(version, { status: "proposing", error: undefined });
        this.explore(s, f, [version]);
      } else if (version.status === "ready") {
        const previous = version.generated;
        if (previous && (previous.status !== "failed" || previous.retryable === false)) throw stale(previous.error ?? "This preview needs no retry.");
        if (previous && previous.attempts >= PREVIEW_ATTEMPTS) throw new ChatError(429, `The preview failed ${previous.attempts} times.`);
        version.generated = { revision: f.revision, status: "queued", attempts: previous?.attempts ?? 0 };
        this.schedule();
      } else throw stale("That version is still being written.");
    } else {
      const count = body.count === undefined ? DEFAULT_ALTERNATIVES : body.count;
      if (!Number.isInteger(count) || count < 1 || count > MAX_ALTERNATIVES) throw bad(`Ask for 1 to ${MAX_ALTERNATIVES} versions.`);
      if (body.direction !== undefined && (typeof body.direction !== "string" || body.direction.trim().length > 2000))
        throw bad("Use up to 2,000 characters for the direction.");
      const direction: string | null = body.direction?.trim() || null;
      if (!f.versions) {
        f.versions = [{ ...proposalOf(f), id: "original", status: "ready", direction: null, generated: f.generated }];
        f.activeVersion = "original";
      }
      this.syncActive(f);
      f.versions = f.versions.filter((v) => v.status !== "failed" || v.id === f.activeVersion);
      const slots: ReviewVersion[] = Array.from({ length: count }, () => ({ ...proposalOf(f), id: randomUUID(), status: "proposing", direction }));
      f.versions.push(...slots);
      this.explore(s, f, slots);
    }
    this.save(s);
    return this.view(id);
  }

  /** One read-only turn for these slots. An invalid answer fails only its own slot. */
  private explore(s: Session, f: ReviewFinding, slots: ReviewVersion[]) {
    const request = randomUUID();
    f.exploring = { request };
    const frame = s.evidence.find((x) => x.id === f.frameId)!;
    const image = frame.image && imageFile(this.root, frame.image);
    const revision = f.revision;
    /** A slot still waiting for this request: a restart, a retry or an ended review leaves late answers nowhere to go. */
    const waiting = () => f.exploring?.request === request ? slots.filter((v) => v.status === "proposing") : [];
    const finish = (error?: string) => {
      for (const v of waiting()) Object.assign(v, { status: "failed", error: error ?? "The agent returned no usable version." });
      if (f.exploring?.request === request) f.exploring = undefined;
      this.save(s);
      if (previewUnits(s).length) this.schedule();
    };
    const fresh = () => {
      if (s.ended || s.closed) throw stale("The review was closed.");
      if (!unchanged(this.root, s.sources, this.ignore(s))) throw stale("The source changed. Start a fresh review.");
    };
    const fail = (e: unknown) => finish(e instanceof ChatError ? e.message : `Could not generate versions: ${errorText(e)}`);
    try {
      void this.chat.review(s.agent, async (turn) => {
        fresh();
        const direction = slots[0].direction;
        const output = await turn(`${REVIEW_PROMPT}\n${ALTERNATIVES_PROMPT}\nRequested versions: ${slots.length}\nDesign brief: ${JSON.stringify(s.brief)}\nFinding: ${JSON.stringify({ ...f, generated: undefined, versions: undefined, exploring: undefined, decision: undefined })}\n${
          direction ? `Direction: ${JSON.stringify(direction)}` : "No direction given: vary the approach using the current proposal, its target and the evidence."
        }\nOriginal evidence: ${this.evidenceText(s, [frame])}`, image ? [image] : []);
        fresh();
        const values = parseList(output) as ReviewFinding[];
        const same = (a?: string[], b?: string[]) => JSON.stringify([...a ?? []].sort()) === JSON.stringify([...b ?? []].sort());
        const seen = new Set([JSON.stringify([f.correction, f.operation, f.preview])]);
        for (const [i, slot] of slots.entries()) {
          if (!waiting().includes(slot)) continue;
          const raw = values[i];
          const next = raw?.id === f.id ? normalization(this.root, raw, s.evidence, s.picks, new Set([f.frameId]), []) : null;
          const key = next && JSON.stringify([next.correction, next.operation, next.preview]);
          if (!next || next.elementId !== f.elementId || !same(next.elementIds, f.elementIds) ||
              (next.operation && f.operation && next.operation.scope !== f.operation.scope))
            Object.assign(slot, { status: "failed", error: "The agent did not keep the same target." });
          else if (seen.has(key!)) Object.assign(slot, { status: "failed", error: "The agent repeated an existing version." });
          else {
            seen.add(key!);
            Object.assign(slot, proposalOf(next), { status: "ready" },
              needsGenerated(next) ? { generated: { revision, status: "queued", attempts: 0 } } : {});
          }
        }
        finish();
      }).catch(fail);
    } catch (e) { fail(e); }
  }

  /** Makes one version the finding's proposal. Accepting and applying it stays a separate step. */
  select(id: string, body: any) {
    const { s, f } = this.changeable(id, body);
    const version = f.versions?.find((v) => v.id === body.versionId);
    if (!version || version.status !== "ready") throw bad("That version is not ready.");
    if (version.id !== f.activeVersion) {
      this.syncActive(f);
      f.revision++;
      // The same object, so a preview still rendering lands on the finding too.
      if (version.generated) version.generated.revision = f.revision;
      Object.assign(f, proposalOf(version), { generated: version.generated, decision: undefined });
      f.activeVersion = version.id;
      this.save(s);
      if (previewUnits(s).length) this.schedule();
    }
    return this.view(id);
  }

  private assertFrames(s: Session) {
    if (!s.layout) return;
    const frames = listFlows(this.root).find((f) => f.id === s.key)?.frames;
    if (!frames || !sameFrameEntries(s.layout, frames))
      throw stale("The reviewed frame, entry or viewport changed. Run a fresh review.");
  }

  /** Pre-apply summary: counts, affected files, notes and revision conflicts checked before writing. */
  applyPlan(id: string): ApplyPlan {
    const s = this.get(id);
    const accepted = s.findings.filter((f) => f.decision === "accepted");
    const applicable = accepted.filter((f) => !!f.operation && !f.refining);
    const deferred = s.findings.filter((f) => !f.decision);
    const rejected = s.findings.filter((f) => f.decision === "dismissed");
    const applied = s.findings.filter((f) => f.decision === "applied");

    const fileSet = new Set<string>();
    for (const f of applicable) {
      const frame = s.evidence.find((e) => e.id === f.frameId);
      const ids = f.elementIds?.length ? f.elementIds : f.elementId ? [f.elementId] : [];
      for (const eid of ids) {
        const node = frame?.nodes.find((n) => n.id === eid);
        if (!node) continue;
        if (f.operation?.scope === "instance" && node.uses[0]) {
          fileSet.add(node.uses[0].replace(/:\d+:\d+$/, ""));
        } else {
          fileSet.add(node.file);
        }
      }
    }

    const conflicts: { file: string; reason: string }[] = [];
    const ignore = this.ignore(s);
    for (const [file, rev] of s.sources) {
      if (ignore(file)) continue;
      const cur = inputVersion(this.root, file);
      if (cur !== rev) {
        conflicts.push({ file, reason: cur === null ? "File was deleted since capture" : "File changed since capture" });
      }
    }
    try { this.assertFrames(s); } catch (e) {
      conflicts.push({ file: s.key, reason: errorText(e) });
    }

    const notes = (s.noteLinks ? this.notes(s) : []).map((n) => ({ id: n.id, text: n.text, outcome: n.outcome }));
    return {
      counts: {
        accepted: accepted.length,
        applicable: applicable.length,
        deferred: deferred.length,
        rejected: rejected.length,
        applied: applied.length,
      },
      files: [...fileSet].sort(),
      notes,
      conflicts,
    };
  }

  async apply(origin: string, id: string, body: any) {
    const s = this.get(id);
    if (s.status !== "complete" || s.applying || s.ended || this.chat.busy) throw stale("Wait for the project agent before applying.");
    const accepted = s.findings.filter((f) => f.decision === "accepted" && f.operation && !f.refining);
    if (!accepted.length) throw bad("Accept a supported change first.");
    const signature = accepted.map((f) => [f.id, f.revision]);
    if (body?.findings && JSON.stringify(body.findings) !== JSON.stringify(signature))
      throw stale("Accepted decisions changed. Check the current review before applying.");
    if (accepted.some((f) => f.sharedFrames?.length) && (!body?.findings || body.confirmShared !== true))
      throw stale("Confirm the affected shared source first.");
    if (!unchanged(this.root, s.sources, this.ignore(s))) throw stale("Prototype source changed. Start a fresh review before applying.");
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
      await this.freshCaptures(async (capture) => {
        for (const frame of await Promise.all([...originals.values()].map((f) => capture(origin, f, true)))) fresh.set(frame.id, frame);
      });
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
      if (this.chat.busy || !unchanged(this.root, s.sources, this.ignore(s)) || !inputsUnchanged(this.root, inputs))
        throw stale("Prototype source or rendered evidence changed during revalidation. Start a fresh review.");
      this.assertFrames(s);
      const plans = planReviewEdits(this.root, requests, s.sources);
      const last = accepted.at(-1)!, req = requests.at(-1)!;
      const node = s.evidence.find((f) => f.id === last.frameId)!.nodes.find((n) => n.id === last.elementId)!;
      const sourceTarget = variantSourceTarget(this.root, req.file, req.cdId);
      // An edit moves the columns after it. Rebase by source tags.
      const locations = new Map(plans.map((p) => [p.file, sourceTagMapping(p.file, p.before, p.after)]));
      const originalPlan = plans.find((plan) => plan.file === sourceTarget.file && plan.before !== plan.after);
      const beforeFiles = captureFiles(this.root, plans.map((p) => p.file));
      const revisions = commitReviewEdits(this.root, plans, s.sources, inputs, this.ignore(s));
      recordFileUndo(this.root, { label: `Applied ${accepted.length} review ${accepted.length === 1 ? "fix" : "fixes"}`, kind: "review", before: beforeFiles });
      const appliedIds = accepted.map((f) => f.id);
      const skippedIds = s.findings.filter((f) => f.decision === "accepted" && (!f.operation || f.refining)).map((f) => f.id);
      for (const f of accepted) f.decision = "applied";
      const dueNotes = (s.noteLinks ?? []).filter((link) => noteImplemented(s, link)).map((link) => link.id);
      this.resolveNotes(s, "implemented");
      s.lastApplyReport = {
        applied: appliedIds,
        skipped: skippedIds,
        failed: [],
        files: [...revisions.keys()].sort(),
        settledNotes: dueNotes,
      };
      this.rebase(s, locations);
      this.rebaseNotes(locations);
      for (const [file, next] of revisions) {
        s.sources.set(file, next);
        for (const f of everySize(s.evidence)) if (f.inputs?.has(file)) f.inputs.set(file, next);
      }
      this.lastChange = {
        id: randomUUID(), sessionId: id, nodeFile: req.file, file: sourceTarget.file, cdId: sourceTarget.file === node.file ? node.cdId : sourceTarget.cdId,
        prior: originalPlan && { file: sourceTarget.file, cdId: sourceTarget.cdId, revision: sourceDigest(originalPlan.before) },
        tag: node.tag, nodeId: node.id, changes: req.changes, callSite: req.scope === "instance" ? node.uses[0] : undefined,
        title: last.correction, frame: s.frames.find((f) => f.id === last.frameId)!, sources: new Map(s.sources), ignore: this.ignore(s),
      };
      this.matches.clear();
      return this.view(id);
    } finally { s.applying = false; this.save(s); }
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
    for (const f of session.findings.flatMap((f) => [f, ...f.versions ?? []])) {
      if (f.elementId) f.elementId = nodes.get(f.elementId) ?? f.elementId;
      if (f.elementIds) f.elementIds = f.elementIds.map((id) => nodes.get(id) ?? id);
      if (f.componentSource) f.componentSource = { ...f.componentSource, cdId: update(f.componentSource.file, f.componentSource.cdId) };
    }
    for (const p of session.picks) if (p.elementId) p.elementId = nodes.get(p.elementId) ?? p.elementId;
  }

  /** Notes are addressed by source position, which an applied edit can move. */
  private rebaseNotes(locations: Map<string, Record<string, string>>) {
    const moved = (note: { file: string; cdId: string; uses?: string[] }) => ({
      cdId: locations.get(note.file)?.[note.cdId] ?? note.cdId,
      uses: (note.uses ?? []).map((use) => {
        const match = /^(.*):(\d+:\d+)$/.exec(use);
        return match ? `${match[1]}:${locations.get(match[1])?.[match[2]] ?? match[2]}` : use;
      }),
    });
    if (readComments(this.root).length) updateComments(this.root, (list) => {
      for (const c of list) if (c.status !== "done") Object.assign(c, moved(c));
    });
    // Every review's copy moves with them, or an unrelated apply would make its notes look edited.
    for (const s of this.sessions.values()) {
      if (!s.noteLinks) continue;
      for (const link of s.noteLinks) Object.assign(link, moved(link));
      this.save(s);
    }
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
    const title = (f: ReviewFrame) => f.title ?? baseFile(f.page).split("/").at(-1)!.replace(/\.tsx$/, "");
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
    // Ranking is optional: never wait behind a preview batch on the shared review channel.
    if (options.length <= 3 || this.chat.busy || this.generating) return options.slice(0, 3);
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

  /**
   * Queue a generated preview for one finding revision. Idempotent: a queued, running or ready
   * preview is kept. `reason: "retry"` re-queues a failed one, up to PREVIEW_ATTEMPTS in total.
   */
  previewFinding(id: string, body: any) {
    const s = this.get(id);
    const f = s.findings.find((x) => x.id === body?.findingId);
    if (!f || s.status !== "complete") throw bad("Finding not found.");
    if (f.revision !== body.revision) throw stale("This finding was revised. Review the current changes first.");
    if (f.refining || f.decision === "applied" || s.applying) throw stale("The finding is no longer ready to preview.");
    const previous = f.generated?.revision === f.revision ? f.generated : undefined;
    if (previous && (previous.status !== "failed" || body.reason !== "retry")) return this.read(id);
    if (previous?.retryable === false) throw stale(previous.error ?? "This preview cannot be generated automatically.");
    if (previous && previous.attempts >= PREVIEW_ATTEMPTS)
      throw new ChatError(429, `The preview failed ${previous.attempts} times. Refine the suggestion with feedback or implement it from the chat.`);
    this.assertFrames(s);
    if (!this.current(s)) throw stale("The reviewed design changed. Start a fresh review.");
    s.closed = false;
    f.generated = { revision: f.revision, status: "queued", attempts: previous?.attempts ?? 0 };
    this.save(s);
    return this.read(id);
  }

  /** Live copies no current suggestion shows (revised, retried or evicted) are deleted. */
  private pruneSites() {
    pruneSites(this.root, new Set([...this.sessions.values()].flatMap((s) => s.findings.flatMap((f) =>
      [f, ...f.versions ?? []].flatMap((v) => v.generated?.live ?? [])))));
  }

  private schedule(delay = 0) {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.pump(); }, delay);
  }

  /**
   * One preview batch per project at a time, up to PREVIEW_BATCH proposals of one review. Each attempt is
   * its own object: a retry or revision replaces it, so a late result never overwrites a newer attempt.
   */
  private async pump() {
    if (this.generating) return;
    const s = [...this.sessions.values()].find((x) => !x.closed && !x.applying && x.status === "complete" &&
      Date.now() - x.seen < PREVIEW_IDLE_MS && previewUnits(x).length);
    if (!s) return;
    const units = previewUnits(s).slice(0, PREVIEW_BATCH);
    const attempts = units.map(({ owner }) => (owner.generated = { revision: owner.generated!.revision, status: "running", attempts: owner.generated!.attempts + 1 }));
    const batch = units.map((u) => u.finding);
    const abort = new AbortController();
    this.generating = { session: s.id, abort };
    try {
      const results = await this.generate(s, batch, abort.signal);
      // Each attempt is its own object, so this never overwrites a newer one.
      attempts.forEach((attempt, i) => Object.assign(attempt, results[i]));
    } catch (e) {
      attempts.forEach((attempt) => Object.assign(attempt, { status: "failed", error: `Preview generation failed: ${errorText(e)}` }));
    } finally {
      this.generating = null;
      this.save(s);
      this.pruneSites();
      this.schedule();
    }
  }

  /**
   * Previews run on the read-only review channel: the agent has no tools and returns whole files for
   * each copy, which cdesign validates and writes into that copy's own folder. Each copy is then rendered
   * and checked on its own, with one repair round. A copy that passes is kept only as its screenshot;
   * failures affect only their own finding. Copies never join a board or stack, and every copy folder is
   * deleted when the batch ends, so generated code runs only in the isolated capture browser.
   */
  private async generate(s: Session, findings: ReviewFinding[], signal: AbortSignal): Promise<Partial<ReviewGenerated>[]> {
    // Feedback can revise a finding while its preview runs: the copy shows the revision it started with.
    const batch = findings.map((f) => ({ ...f }));
    this.assertFrames(s);
    if (!this.current(s)) throw stale("The reviewed design changed. Start a fresh review.");
    const layout: FlowFrame[] = s.layout ? readFlow(this.root, s.key).frames : s.frames.map(({ id, page, w, h }) => ({ id, page, x: 0, y: 0, w, h }));
    const frames = batch.map((f) => {
      const frame = s.frames.find((x) => x.id === f.frameId);
      const placed = layout.find((x) => x.id === f.frameId);
      if (!frame || !placed) throw stale("The reviewed frame is no longer on the board. Start a fresh review.");
      return { frame, source: { ...placed, page: frame.page } };
    });
    const variants = createReviewVariants(this.root, layout, frames.map((x) => x.source), ["Preview"], PREVIEW_OWNER + randomUUID());
    const folders = variants.added.map((f) => variantDir(baseFile(f.page))!);
    for (const folder of folders) this.owned.add(folder);
    this.save(s);
    const results: Partial<ReviewGenerated>[] = batch.map(() => ({}));
    const issues = new Map<number, string>();
    const changed = new Set<number>();
    const images = new Map<number, string>();
    const sites = new Map<number, SiteFiles>();
    const edited = batch.map(() => new Set<string>());
    /** Copies whose first turn failed: they get no repair turn, and keep that turn's error. */
    const failed = new Map<number, string>();
    try {
      const originals = batch.map((f) => s.evidence.find((x) => x.id === f.frameId && !x.error));
      /** The finding's elements, as rendered in the original. */
      const targetNodes = (i: number) => (batch[i].elementIds ?? (batch[i].elementId ? [batch[i].elementId!] : []))
        .flatMap((id) => originals[i]?.nodes.find((x) => x.id === id) ?? []);
      const copies = variants.added.map((f, i) => {
        const relevant = [...targetNodes(i).flatMap((n) => [n.file, ...(n.uses ?? [])]), ...(batch[i].componentSource ? [batch[i].componentSource!.file] : [])];
        try { return previewCopy(this.root, baseFile(f.page), relevant); }
        catch (e) {
          // A page beyond the prompt budget stays so on retry: say why, and do not offer a retry.
          results[i] = errorText(e).startsWith(PREVIEW_TOO_LARGE) ? { status: "failed", error: errorText(e), retryable: false as const } : { status: "failed", error: PREVIEW_PROBLEM.save };
          return null;
        }
      });
      const digest = (image?: string) => {
        const file = image && imageFile(this.root, image);
        return file ? sourceDigest(readFileSync(file.path)) : null;
      };
      const open = batch.flatMap((_, i) => copies[i] ? [i] : []);
      // A generated copy may read only what its original render looked up (present or absent), plus its own folder.
      const allow = (i: number) => {
        const inputs = new Set(originals[i] ? everySize([originals[i]!]).flatMap((x) => [...x.inputs?.keys() ?? []]) : []);
        return (file: string) => file.startsWith(folders[i]) || inputs.has(file);
      };
      if (open.length) await this.chat.review(s.agent, async (turn) => {
        for (const repair of [false, true]) {
          signal.throwIfAborted();
          const pending = open.filter((i) => !failed.has(i) && (!repair || issues.has(i)));
          if (!pending.length) break;
          // Large copies get their own turns, so each prompt stays bounded.
          for (const todo of previewTurns(copies as { size: number }[], pending)) {
            const payload = todo.map((i, n) => {
              const f = batch[i];
              const targets = targetNodes(i).map(({ file, cdId, tag, text }) => ({ file, cdId, tag, text: text.slice(0, 80) }));
              return { copy: n + 1, suggestion: f.correction, why: f.impact, doneWhen: f.verification, ...(targets.length ? { targets } : {}),
                ...(repair ? { problem: issues.get(i) } : {}), files: [...copies[i]!.files].map(([path, content]) => ({ path, content })) };
            });
            const originalShots = todo.flatMap((i, n) => everySize(originals[i] ? [originals[i]!] : [])
              .flatMap((x) => { const file = x.image && imageFile(this.root, x.image); return file ? [{ label: `copy ${n + 1} at ${x.w}px`, file }] : []; }));
            const shots = originalShots.map((x) => x.file);
            let edits: ReturnType<typeof parsePreviewEdits>;
            try {
              const output = await turn(`${PREVIEW_EDIT_PROMPT}${repair ? "\nRepair: the earlier edits for these copies did not produce a visible, working change. Fix each copy's problem." : ""}
  Design brief: ${JSON.stringify(s.brief)}
  Images, the originals in this order: ${originalShots.map((x) => x.label).join(", ")}.
  Copies JSON:
  ${JSON.stringify(payload)}`, shots, 300_000);
              signal.throwIfAborted();
              edits = parsePreviewEdits(output, todo.map((i) => copies[i]!));
            } catch (e) {
              // A failed or malformed turn fails only the copies it carried; verified siblings keep their screenshots.
              if (signal.aborted) throw e;
              for (const i of todo) {
                if (repair) issues.set(i, PREVIEW_PROBLEM.repair);
                else failed.set(i, `Preview generation failed: ${errorText(e)}`);
              }
              continue;
            }
            for (const [n, i] of todo.entries()) {
              const edit = edits[n];
              if ("error" in edit) { issues.set(i, edit.error); continue; }
              if (edit.files.size) {
                try { writePreviewEdits(this.root, copies[i]!, edit.files); for (const file of edit.files.keys()) edited[i].add(file); }
                catch { issues.set(i, PREVIEW_PROBLEM.save); continue; }
                changed.add(i);
              }
              if (!changed.has(i)) { issues.set(i, PREVIEW_PROBLEM.noEdits); continue; }
              const original = originals[i];
              const rendered = await this.captureSizes(s.origin, { ...frames[i].frame, page: variants.added[i].page }, undefined, { signal, allow: allow(i) });
              signal.throwIfAborted();
              const before = original ? everySize([original]) : [];
              const after = everySize([rendered]);
              const unrendered = after.find((x) => x.error || !x.image);
              /** An issue the original did not have at the same width. */
              const added = (match: (issue: string) => boolean) => after.map((x) => x.issues?.find((y) => match(y) && !before.find((o) => o.w === x.w)?.issues?.includes(y))).find(Boolean);
              const broken = added((x) => x === "Empty page" || x.startsWith("Runtime error"));
              const problem = unrendered ? renderProblem(unrendered.error)
                : broken ? (broken === "Empty page" ? PREVIEW_PROBLEM.empty : PREVIEW_PROBLEM.runtime)
                : added((x) => x === "Horizontal overflow") ? PREVIEW_PROBLEM.overflow
                : before.length && after.every((x) => digest(x.image) === digest(before.find((o) => o.w === x.w)?.image)) ? PREVIEW_PROBLEM.unchanged
                : null;
              if (problem) issues.set(i, problem);
              else {
                issues.delete(i);
                images.set(i, rendered.image!);
                sites.set(i, new Map(after.flatMap((x) => [...x.served ?? []])));
              }
            }
          }
        }
      }, signal);
      if (!this.current(s)) throw stale("The reviewed design changed. Start a fresh review.");
      const live = (i: number) => {
        const entry = "/p/" + baseFile(variants.added[i].page);
        const files = sites.get(i);
        if (!files?.has(entry)) return {};
        const meta = JSON.parse(readFileSync(join(this.root, folders[i], "_variant.json"), "utf8")) as { files?: Record<string, { from: string }> };
        const code = new Map([...edited[i]].map((file) => [meta.files?.[file]?.from ?? file.slice(folders[i].length), copies[i]!.files.get(file)!]));
        return { live: saveSite(this.root, entry, files, code) };
      };
      for (const i of open) results[i] = images.has(i) ? { status: "ready", image: images.get(i), ...live(i) }
        : { status: "failed", error: failed.get(i) ?? issues.get(i) ?? "The preview could not be generated." };
      return results;
    } finally {
      // Folders stay in `owned`: a snapshot taken while they existed must still ignore their removal.
      variants.discard();
    }
  }

  async action(origin: string, flowId: string, body: any) {
    if (body?.actionId === "cross-frame" && this.lastChange && !unchanged(this.root, this.lastChange.sources, this.lastChange.ignore))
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
    const baseTitle = source.title || baseFile(source.page).split("/").pop()?.replace(/\.tsx$/, "") || source.id;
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
      return await this.chat.task(agent, text, "flow:" + flowId, { conversationId, takes, replay, generation });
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
    const before = captureFiles(this.root, [flow.file], folders);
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
    const label = frame.title || baseFile(frame.page).split("/").pop()?.replace(/\.tsx$/, "") || frame.id;
    recordFileUndo(this.root, { label: `Discarded stack "${label}"`, kind: "discard", before });
    return { frames: next.frames, undo: undoState(this.root) };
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

    const before = captureFiles(this.root, [flow.file], variantFoldersInFrames(flow.frames));
    const updatedFiles = promoteVariant(this.root, page, (target) => {
      if (!before.has(target)) {
        for (const [k, v] of captureFiles(this.root, [target])) before.set(k, v);
      }
    });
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
    const chosen = frame.stack?.find((item) => item.page === page);
    const chosenLabel = chosen?.title || baseFile(page).split("/").pop()?.replace(/\.tsx$/, "") || "variant";
    recordFileUndo(this.root, { label: `Replaced original with "${chosenLabel}"`, kind: "replace", before, extraAfterPaths: updatedFiles });
    return { frames: next.frames, updatedFiles, undo: undoState(this.root) };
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
    if (!unchanged(this.root, last.sources, last.ignore)) throw stale("The accepted change or compatible sources have changed. Start a fresh review.");
    const source = new Map(last.sources);
    const { frames, acceptedFrame } = await this.freshCaptures(async (capture) => {
      const frames = await Promise.all(captureFrames(layout, live, theme).map((f) => capture(origin, f)));
      return { frames, acceptedFrame: frames.find((f) => f.page === last.frame.page && f.w === last.frame.w && f.h === last.frame.h && f.theme === last.frame.theme)
        ?? await capture(origin, last.frame) };
    });
    if (!acceptedFrame.nodes.some((n) => n.id === last.nodeId))
      throw stale("The accepted occurrence is no longer present in its reviewed state.");
    // Preview output stays ignored unless a matched frame rendered it.
    const ignore = this.ownedOutput([...frames, acceptedFrame], last.ignore);
    if (!unchanged(this.root, source, ignore) || last !== this.lastChange || !sameFrameEntries(layout, readFlow(this.root, flowId).frames))
      throw stale("The prototype changed while matching call sites.");
    const matches: Compatible[] = frames.flatMap((frame) => frame.nodes.flatMap((node) => {
      const match = this.compatibility(node, frame, last);
      return match ? [{ frameId: frame.id, elementId: node.id, title: frame.title ?? frame.page, callSite: match.callSite }] : [];
    }));
    if (!matches.length) throw bad("No compatible editable call sites were found.");
    const id = randomUUID();
    if (this.matches.size >= 10) this.matches.delete(this.matches.keys().next().value!);
    this.matches.set(id, { flowId, layout, frames, source, ignore, changeId: last.id, matches });
    return { matchId: id, matches, correction: last.title };
  }

  async crossApply(origin: string, id: string, raw: unknown, states?: unknown) {
    const check = this.matches.get(id), last = this.lastChange;
    const assertCurrent = () => {
      if (!check || !last || this.matches.get(id) !== check || this.lastChange !== last || check.changeId !== last.id || this.chat.busy ||
        !unchanged(this.root, check.source, check.ignore) || !sameFrameEntries(check.layout, readFlow(this.root, check.flowId).frames))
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
    const wanted: ReviewFrame[] = [];
    for (const frameId of new Set(matches.map((m) => m.frameId))) {
      const frame = active.check.frames.find((f) => f.id === frameId)!;
      if (live.has(frameId) && live.get(frameId) !== frame.page)
        throw stale("A matched frame changed state. Match call sites again.");
      wanted.push(frame);
    }
    const [accepted, ...captured] = await this.freshCaptures((capture) => Promise.all([active.last.frame, ...wanted].map((f) => capture(origin, f, true))));
    const frames = new Map(captured.map((f) => [f.id, f]));
    if (!accepted.nodes.some((n) => n.id === active.last.nodeId))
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
    const beforeFiles = captureFiles(this.root, plans.map((p) => p.file));
    const changes = commitReviewEdits(this.root, plans, active.check.source, undefined, active.check.ignore);
    recordFileUndo(this.root, { label: `Cross-applied change to ${requests.length} ${requests.length === 1 ? "site" : "sites"}`, kind: "review", before: beforeFiles });
    this.matches.clear();
    const exact = parseNodeId(active.last.nodeId)!;
    const identityFiles = [active.last.file, active.last.nodeFile, ...exact[2].map((u) => u.replace(/:\d+:\d+$/, ""))];
    const versions = new Map(active.check.source);
    for (const [file, version] of changes) versions.set(file, version);
    this.lastChange = identityFiles.some((file) => changes.has(file)) ? undefined : { ...active.last, id: randomUUID(), sources: versions };
    return { applied: requests.length };
  }

  /** Notes this handoff asks an agent to finish: every suggestion for them is decided, and one is accepted but not applied. */
  handoffNotes(id: string) {
    const s = this.get(id);
    const stored = readComments(this.root);
    return (s.noteLinks ?? []).filter((link) => {
      const found = linked(s, link.id);
      return !link.incomplete && sameNote(stored.find((c) => c.id === link.id), link) &&
        found.some((f) => f.decision === "accepted") && found.every((f) => f.decision);
    }).map((link) => link.id);
  }

  handoff(id: string) {
    const s = this.get(id);
    const noteIds = this.handoffNotes(id);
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
        ...(f.generated?.status === "ready" && f.generated.revision === f.revision
          ? [`Reference preview (screenshot of a generated copy, not applied; the original is unchanged): .cdesign/chat-images/${f.generated.image}`,
            ...(f.generated.live ? siteCode(this.root, f.generated.live).map((file) => `Previewed code to reuse: ${file}`) : [])] : []),
        `Expected behavior and verification: ${f.verification}`,
      ].join("\n");
    }), ...(noteIds.length ? [`When the accepted changes are in place, run \`cdesign resolve ${noteIds.join(" ")}\` to close the notes they answer.`] : [])].join("\n\n");
  }
}
