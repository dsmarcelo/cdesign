import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { componentCatalog } from "./catalog";
import { baseFile, listFlows, readFlow } from "./flows";
import { components, listPages } from "./modes";
import { readConfig } from "./project";
import type { TakesAttempt } from "./review-variants";
import { readComments } from "./store";
import type { Item, TurnStatus } from "./chat-providers";

export type AffectedDesign = {
  file: string;
  flowId?: string;
  frameId?: string;
  /** Component name when this page is affected through a shared component edit. */
  via?: string;
  /** True when the file no longer exists on disk (deleted or renamed). */
  missing?: boolean;
};

export type ComparisonLink = {
  label: string;
  flowId: string;
  original: string;
  variant: string;
};

export type TurnSummary = {
  status: TurnStatus;
  /** Project-relative paths confirmed from provider file-edit events or published takes. */
  files: string[];
  /** Project-relative paths seen by the watcher during the run without a confirmed agent edit event. */
  externalFiles?: string[];
  /** Pages and frames affected by confirmed edits, including shared component consumers. */
  affected: AffectedDesign[];
  /** Attached comment counts for this turn. */
  comments?: { attached: number; resolved: number };
  /** Existing comparison artifacts where both original and variant still exist on disk. */
  comparisons?: ComparisonLink[];
  /** Warnings from failed/declined steps, cancellation or partial failure. */
  warnings?: string[];
};

const IGNORED_SEGMENTS = new Set([".cdesign", ".git", "node_modules", ".trail"]);

/** Normalize a raw absolute or relative path into a POSIX project-relative path, or null if outside/ignored. */
export function normalizeProjectPath(root: string, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const rel = isAbsolute(trimmed) ? relative(root, trimmed) : trimmed;
  const posix = rel.split(sep).join("/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!posix || posix.startsWith("..") || posix.includes("/../")) return null;
  const segs = posix.split("/");
  if (segs.some((s) => IGNORED_SEGMENTS.has(s))) return null;
  return posix;
}

/** Extract confirmed project-relative file paths from a provider file-change item. */
export function filesFromItem(root: string, item: Item): string[] {
  if (item.kind !== "file") return [];
  const raw = item.files?.length
    ? item.files
    : item.title && item.title !== "file changes"
      ? item.title.split(",").map((s) => s.trim())
      : [];
  const out: string[] = [];
  for (const r of raw) {
    const p = normalizeProjectPath(root, r);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

const isDesignPagePath = (f: string) =>
  (/^design\/(pages|prototype)\/.+\.tsx$/.test(f) && !f.split("/").pop()!.startsWith("_")) ||
  (/^design\/.+\.html$/.test(f) && !f.startsWith("design/components/") && !f.split("/").pop()!.startsWith("_"));

/** Find HTML pages that use a given `<c-name>` component (directly or transitively through other HTML components). */
function htmlComponentConsumers(root: string, compFile: string): { name: string; pages: string[] } | null {
  const index = components(root);
  let targetName: string | null = null;
  for (const [name, file] of index) {
    if (file === compFile) { targetName = name; break; }
  }
  if (!targetName) return null;
  // Build reverse dependency graph: component name -> components/pages that reference `<c-name`
  const usedTags = (file: string): string[] => {
    try {
      const src = readFileSync(join(root, file), "utf8");
      const found = new Set<string>();
      for (const m of src.matchAll(/<c-([a-z0-9-]+)(?=[\s/>])/gi)) found.add(m[1].toLowerCase());
      return [...found];
    } catch { return []; }
  };
  const affectedNames = new Set<string>([targetName.toLowerCase()]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, file] of index) {
      const low = name.toLowerCase();
      if (affectedNames.has(low)) continue;
      if (usedTags(file).some((t) => affectedNames.has(t))) {
        affectedNames.add(low);
        grew = true;
      }
    }
  }
  const pages = listPages(root)
    .filter((p) => p.endsWith(".html") && usedTags(p).some((t) => affectedNames.has(t)))
    .sort();
  return { name: targetName, pages };
}

/** Map page path -> first matching canvas flow & frame so the card can link directly to the board. */
function pageFrameIndex(root: string): Map<string, { flowId: string; frameId: string }> {
  const map = new Map<string, { flowId: string; frameId: string }>();
  for (const flow of listFlows(root)) {
    try {
      const data = readFlow(root, flow.id);
      for (const frame of data.frames) {
        const page = baseFile(frame.page);
        if (!map.has(page)) map.set(page, { flowId: flow.id, frameId: frame.id });
      }
    } catch { /* unreadable flow */ }
  }
  return map;
}

export type SummaryInput = {
  root: string;
  status: TurnStatus;
  error?: string;
  confirmedFiles: Iterable<string>;
  watchedFiles: Iterable<string>;
  warnings: string[];
  commentIds: string[];
  takes?: TakesAttempt;
};

/**
 * Derive a compact turn-level summary from confirmed provider edits, concurrent watcher events,
 * shared-component usage, canvas flows and existing comparison artifacts.
 */
export function buildTurnSummary(input: SummaryInput): TurnSummary {
  const { root, status, error, takes } = input;
  const confirmed = new Set<string>();
  for (const f of input.confirmedFiles) {
    const n = normalizeProjectPath(root, f);
    if (n) confirmed.add(n);
  }
  if (takes && status === "completed") {
    for (const entry of takes.deck.stack ?? []) {
      const n = normalizeProjectPath(root, baseFile(entry.page));
      if (n && existsSync(join(root, n))) confirmed.add(n);
    }
  }
  const files = [...confirmed].sort();

  const external = new Set<string>();
  for (const f of input.watchedFiles) {
    const n = normalizeProjectPath(root, f);
    if (n && !confirmed.has(n)) external.add(n);
  }
  const externalFiles = [...external].sort();

  const knownPages = new Set(listPages(root));
  const frameByPage = pageFrameIndex(root);
  const mode = readConfig(root).mode;
  const reactCompByFile = new Map<string, { name: string; usedIn: string[] }>();
  if (mode === "react") {
    try {
      for (const g of componentCatalog(root).groups) {
        for (const c of g.components) reactCompByFile.set(c.file, { name: c.name, usedIn: c.usedIn });
      }
    } catch { /* catalog unavailable */ }
  }

  const affectedMap = new Map<string, AffectedDesign>();
  const addAffected = (file: string, via?: string) => {
    const existing = affectedMap.get(file);
    if (existing) {
      if (!via && existing.via) existing.via = undefined;
      return;
    }
    const frame = frameByPage.get(file);
    const missing = !existsSync(join(root, file));
    affectedMap.set(file, {
      file,
      ...(frame ? { flowId: frame.flowId, frameId: frame.frameId } : {}),
      ...(via ? { via } : {}),
      ...(missing ? { missing: true } : {}),
    });
  };

  for (const file of files) {
    const reactComp = reactCompByFile.get(file);
    if (reactComp) {
      for (const page of reactComp.usedIn) addAffected(page, reactComp.name);
      continue;
    }
    if (mode === "html" && file.startsWith("design/components/") && file.endsWith(".html")) {
      const htmlComp = htmlComponentConsumers(root, file);
      if (htmlComp) {
        for (const page of htmlComp.pages) addAffected(page, htmlComp.name);
        continue;
      }
    }
    if (knownPages.has(file) || isDesignPagePath(file)) {
      addAffected(file);
    }
  }

  const affected = [...affectedMap.values()].sort((a, b) => a.file.localeCompare(b.file));

  // Existing comparison artifacts: only include when both original and variant exist on disk.
  const comparisons: ComparisonLink[] = [];
  if (takes) {
    const orig = normalizeProjectPath(root, baseFile(takes.recipe.source.page));
    const variants = (takes.deck.stack ?? [])
      .map((e) => normalizeProjectPath(root, baseFile(e.page)))
      .filter((p): p is string => !!p && existsSync(join(root, p)));
    if (orig && existsSync(join(root, orig)) && variants.length > 0) {
      comparisons.push({
        label: variants.length === 1 ? "Compare with original" : `Compare ${variants.length} variants with original`,
        flowId: takes.recipe.flowId,
        original: orig,
        variant: variants[0],
      });
    }
  }

  // Attached comments summary
  let comments: TurnSummary["comments"];
  if (input.commentIds.length > 0) {
    const idSet = new Set(input.commentIds);
    const all = readComments(root);
    const resolved = all.filter((c) => idSet.has(c.id) && c.status === "done").length;
    comments = { attached: idSet.size, resolved };
  }

  const warnings: string[] = [];
  for (const w of input.warnings) {
    if (w && !warnings.includes(w)) warnings.push(w);
  }
  if (status === "interrupted") warnings.push("Run stopped before completion.");
  else if (status === "failed") warnings.push(error ? `Run failed: ${error}` : "Run failed before completion.");

  return {
    status,
    files,
    ...(externalFiles.length ? { externalFiles } : {}),
    affected,
    ...(comments ? { comments } : {}),
    ...(comparisons.length ? { comparisons } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
