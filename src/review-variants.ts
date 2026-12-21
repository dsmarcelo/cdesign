import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { baseFile, nextSlot, readFlow, updateFlow, type FlowFrame } from "./flows";
import { insideProject } from "./modes";
import { privatePreviewFolder } from "./review-capture";
import { componentPreview, isReactComponent } from "./previews";
import { projectFiles } from "./project";
import { componentIndex, htmlSourceTags } from "./render";

const VARIANTS = "design/prototype/variants";
const slash = (path: string) => path.split(sep).join("/");
const stamp = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export const variantDir = (file: string) => file.match(/^design\/prototype\/variants\/[a-f0-9-]{36}\//)?.[0];
type Copy = { from: string; fromRevision: string; revision: string; locations: Record<string, string> };
type Variant = { staged?: boolean; owner?: string; entry: string; source: string; direction: string; files: Record<string, Copy> };
type Location = { file: string; cdId: string };

function copies(root: string, file: string): Variant["files"] | undefined {
  const folder = variantDir(file);
  if (!folder) return;
  try {
    const meta = join(folder, "_variant.json");
    if (insideProject(root, meta)) return JSON.parse(readFileSync(join(root, meta), "utf8")).files;
  } catch {}
}

type PriorSource = { file: string; revision: string };

function copyState(root: string, file: string, copy: Copy | undefined, prior?: PriorSource) {
  try {
    if (!copy?.locations || !insideProject(root, file) || !insideProject(root, copy.from) ||
      stamp(readFileSync(join(root, file), "utf8")) !== copy.revision) return null;
    if (stamp(readFileSync(join(root, copy.from), "utf8")) === copy.fromRevision) return "current";
    if (prior?.file === copy.from && prior.revision === copy.fromRevision) return "prior";
  } catch {}
  return null;
}

function tsxSourceTags(text: string, file: string) {
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const tags: ReturnType<typeof htmlSourceTags> = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const pos = ast.getLineAndCharacterOfPosition(node.getStart(ast));
      tags.push({ name: node.tagName.getText(ast), id: `${pos.line + 1}:${pos.character + 1}` });
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return tags;
}

export function sourceTagMapping(file: string, before: string, after: string) {
  const locations: Record<string, string> = {};
  if (file.endsWith(".html") || file.endsWith(".tsx")) {
    const tags = (text: string) => file.endsWith(".html") ? htmlSourceTags(text) : tsxSourceTags(text, file);
    const original = tags(before), clone = tags(after);
    if (original.length !== clone.length || original.some((n, i) => n.name !== clone[i].name))
      throw new Error(`The transform changed the source tags in ${file}.`);
    for (const [i, node] of original.entries()) locations[node.id] = clone[i].id;
  }
  return locations;
}

function recordCopy(file: string, before: string, after: string): Copy {
  return { from: file, fromRevision: stamp(before), revision: stamp(after), locations: sourceTagMapping(file, before, after) };
}

/** Follow only intact clone transforms, using their recorded source positions. */
export function variantSourceTarget(root: string, file: string, cdId: string, prior?: PriorSource): Location & { prior?: true } {
  const seen = new Set<string>();
  while (!seen.has(file)) {
    seen.add(file);
    const copy = copies(root, file)?.[file];
    const state = copyState(root, file, copy, prior);
    if (!copy || !state) break;
    const original = Object.keys(copy.locations).find((id) => copy.locations[id] === cdId);
    if (!original) break;
    ({ file, cdId } = { file: copy.from, cdId: original });
    if (state === "prior") return { file, cdId, prior: true };
  }
  return { file, cdId };
}

/** Map both the stamped element and each source call site before matching its runtime occurrence. */
export function variantTarget(root: string, entry: string, file: string, cdId: string): Location | null {
  const hits = Object.entries(copies(root, entry) ?? {}).filter(([path, copy]) =>
    copy.from === file && Object.hasOwn(copy.locations ?? {}, cdId) && copyState(root, path, copy) === "current");
  return hits.length === 1 ? { file: hits[0][0], cdId: hits[0][1].locations[cdId] } : null;
}

export function isolatedVariantSource(entry: string, source: string) {
  const folder = variantDir(entry);
  return !!folder && source.startsWith(folder);
}

export function visibleVariantEntry(root: string, file: string) {
  const folder = variantDir(file);
  if (!folder) return true;
  try {
    const meta: Variant = JSON.parse(readFileSync(join(root, folder, "_variant.json"), "utf8"));
    return !meta.staged && meta.entry === file;
  }
  catch { return false; }
}

export function stagedVariantEntry(root: string, file: string) {
  const folder = variantDir(file);
  if (!folder) return false;
  try {
    const meta: Variant = JSON.parse(readFileSync(join(root, folder, "_variant.json"), "utf8"));
    return meta.staged === true && meta.entry === file;
  }
  catch { return false; }
}

export function isStagedVariant(root: string, folder: string) {
  if (!variantDir(folder)) return false;
  const metaFile = join(folder, "_variant.json");
  if (!insideProject(root, metaFile)) return false;
  try {
    const meta: Variant = JSON.parse(readFileSync(join(root, metaFile), "utf8"));
    return meta.staged === true;
  }
  catch { return false; }
}

/** Collects every unique variant folder referenced by frame covers, originalPage links, or stacks. */
export function variantFoldersInFrames(frames: FlowFrame[]) {
  const folders = new Set<string>();
  for (const f of frames) {
    for (const p of [f.page, f.originalPage, ...(f.stack ?? []).map((item) => item.page)]) {
      if (!p) continue;
      const folder = variantDir(baseFile(p));
      if (folder) folders.add(folder);
    }
  }
  return [...folders];
}

/** Clears `staged` when an explicit board/stack placement publishes a staged variant entry. */
export function unstageVariant(root: string, page: string) {
  const file = baseFile(page);
  const folder = variantDir(file);
  if (!folder || privatePreviewFolder(root, file)) return false;
  const metaFile = join(folder, "_variant.json");
  if (!insideProject(root, metaFile)) return false;
  try {
    const meta: Variant = JSON.parse(readFileSync(join(root, metaFile), "utf8"));
    if (meta.staged !== true || meta.entry !== file) return false;
    delete meta.staged;
    writeFileSync(join(root, metaFile), JSON.stringify(meta, null, 2));
    return true;
  }
  catch { return false; }
}

/** Use the same import graph shape inside each take. Share installed packages and static app URLs. */
function cloneTsx(root: string, input: string, folder: string, files: Variant["files"]) {
  const replaced = new Map<string, string>();
  const configPath = ts.findConfigFile(root, ts.sys.fileExists);
  const config = configPath && ts.readConfigFile(configPath, ts.sys.readFile);
  const options = config && !config.error ? ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath)).options : {};
  function clone(original: string): string {
    if (replaced.has(original)) return replaced.get(original)!;
    if (!insideProject(root, original)) throw new Error(`Variant dependency is outside the project: ${original}`);
    const dest = folder + "/" + original;
    replaced.set(original, dest);
    mkdirSync(dirname(join(root, dest)), { recursive: true });
    if (!/\.[mc]?[jt]sx?$/.test(original)) {
      const bytes = readFileSync(join(root, original));
      const revision = stamp(bytes);
      files[dest] = { from: original, fromRevision: revision, revision, locations: {} };
      writeFileSync(join(root, dest), bytes, { flag: "wx" });
      return dest;
    }
    const text = readFileSync(join(root, original), "utf8");
    const imports = ts.preProcessFile(text, true, true).importedFiles;
    let result = text;
    for (const item of imports.sort((a, b) => b.pos - a.pos)) {
      const name = item.fileName;
      let absolute: string | undefined;
      try { absolute = Bun.resolveSync(name, dirname(join(root, original))); } catch {}
      absolute ??= ts.resolveModuleName(name, join(root, original), options, ts.sys).resolvedModule?.resolvedFileName;
      if (!absolute || !isAbsolute(absolute)) continue;
      const rel = slash(relative(root, absolute));
      if (rel.startsWith("../") || rel.split("/").includes("node_modules") || /\.d\.[mc]?ts$/.test(rel)) continue;
      const copy = clone(rel);
      const linkage = slash(relative(dirname(dest), copy));
      const prefix = linkage.startsWith(".") ? "" : "./";
      if (!name.startsWith(".") && /['"]/.test(text[item.pos] ?? "")) {
        const quote = text[item.pos];
        const end = item.pos + name.length + 2;
        result = result.slice(0, item.pos) + quote + prefix + linkage + quote + result.slice(end);
      }
    }
    files[dest] = recordCopy(original, text, result);
    writeFileSync(join(root, dest), result, { flag: "wx" });
    return dest;
  }
  const show = isReactComponent(input) ? componentPreview(root, input) : { file: input, inline: false };
  if (!show) throw new Error("This component needs a preview before it can be duplicated.");
  const source = clone(show.file);
  if (!show.inline) return source;
  const wrapper = folder + "/Preview.tsx";
  writeFileSync(join(root, wrapper), `export { Preview as default } from "./${relative(folder, source)}";\n`, { flag: "wx" });
  return wrapper;
}

/** Keep template components editable inside an HTML take. The renderer receives this take's component index. */
function cloneHtml(root: string, source: string, folder: string, files: Variant["files"]) {
  const index = componentIndex(root);
  const earlier = variantDir(source);
  if (earlier) for (const [name, file] of variantComponents(earlier, root)) index.set(name, file);
  const copied = new Set<string>();
  const clone = (entry: string, output: string) => {
    if (copied.has(output)) return;
    copied.add(output);
    if (!insideProject(root, entry)) throw new Error(`Variant dependency is outside the project: ${entry}`);
    const text = readFileSync(join(root, entry), "utf8");
    for (const match of text.matchAll(/<c-([a-z][\w-]*)\b/gi)) {
      const name = match[1].toLowerCase();
      const child = index.get(name);
      if (child) clone(child, folder + "/components/" + name + ".html");
    }
    // Keep hash-only links local to this take. Resolve relative assets against the original path.
    const resolved = text.replace(/\b(src|href|poster)=(["'])([^"'#][^"']*)\2/gi, (raw, attr, quote, value) => {
      if (/^(?:[a-z]+:|\/)/i.test(value)) return raw;
      const url = new URL(value, "http://variant.local/p/" + entry);
      return attr + "=" + quote + url.pathname + url.search + url.hash + quote;
    });
    mkdirSync(dirname(join(root, output)), { recursive: true });
    files[output] = recordCopy(entry, text, resolved);
    writeFileSync(join(root, output), resolved, { flag: "wx" });
  };
  const dest = folder + "/" + source.split("/").at(-1);
  clone(source, dest);
  return dest;
}

function variantComponents(folder: string, root?: string): Map<string, string> {
  const entries = new Map<string, string>();
  if (root) {
    try {
      const meta: Variant = JSON.parse(readFileSync(join(root, folder, "_variant.json"), "utf8"));
      for (const file of Object.keys(meta.files)) {
        if (file.startsWith(folder + "components/") && !file.slice(folder.length + "components/".length).includes("/") && insideProject(root, file))
          entries.set(file.split("/").at(-1)!.slice(0, -5), file);
      }
    } catch {}
  }
  return entries;
}

export function variantComponentIndex(root: string, entry: string) {
  const folder = variantDir(entry);
  return folder ? variantComponents(folder, root) : undefined;
}

export function createReviewVariants(root: string, layout: FlowFrame[], sources: FlowFrame[], directions: string[], owner?: string) {
  if (!sources.length) throw new Error("Select an existing frame.");
  const added: FlowFrame[] = [];
  const created: string[] = [];
  const inputs = new Map<string, string>();
  const discard = () => {
    for (const folder of created) if (insideProject(root, folder)) rmSync(join(root, folder), { recursive: true, force: true });
  };
  try {
    for (const f of sources) for (const direction of directions) {
      const variant = randomUUID();
      const folder = `${VARIANTS}/${variant}`;
      created.push(folder);
      mkdirSync(join(root, folder), { recursive: true });
      if (!insideProject(root, folder)) throw new Error("Variant folder is outside the project.");
      const original = baseFile(f.page);
      const files: Variant["files"] = Object.create(null);
      const entry = original.endsWith(".tsx") ? cloneTsx(root, original, folder, files) : cloneHtml(root, original, folder, files);
      if (owner) for (const copy of Object.values(files)) inputs.set(copy.from, copy.fromRevision);
      const title = f.title ?? original.split("/").at(-1)!.replace(/\.(tsx|html)$/, "");
      writeFileSync(join(root, folder, "_variant.json"), JSON.stringify({ entry, source: f.page, direction, files, ...(owner ? { staged: true, owner } : {}) }, null, 2), { flag: "wx" });
      added.push({ ...f, ...nextSlot([...layout, ...added]), id: "take-" + variant,
        page: entry + f.page.slice(original.length), title: title + " · " + direction });
    }
    return { added, discard, inputs: [...inputs] };
  } catch (e) {
    discard();
    throw e;
  }
}

/** Removes a take's copied sources once no flow frame shows it any more. A review preview copy is left to its own batch. */
export function discardVariant(root: string, folder: string, frames: FlowFrame[]) {
  if (privatePreviewFolder(root, folder)) return false;
  const referenced = frames.some((f) =>
    baseFile(f.page).startsWith(folder)
    || (!!f.originalPage && baseFile(f.originalPage).startsWith(folder))
    || (f.stack?.some((item) => baseFile(item.page).startsWith(folder)) ?? false)
  );
  if (!variantDir(folder) || referenced || !insideProject(root, folder)) return false;
  rmSync(join(root, folder), { recursive: true, force: true });
  return true;
}

/** Deletes any non-staged variant folders from `candidateFolders` that are no longer referenced by any board. */
export function pruneUnreferencedVariants(root: string, candidateFolders: Iterable<string>, remainingFrames: FlowFrame[]) {
  const removed: string[] = [];
  for (const folder of new Set(candidateFolders)) {
    if (isStagedVariant(root, folder)) continue;
    if (discardVariant(root, folder, remainingFrames)) removed.push(folder);
  }
  return removed;
}

const stripVariantPrefixes = (path: string) =>
  path.replace(/^(?:design\/prototype\/variants\/[a-f0-9-]{36}\/)+/, "");

function readVariantMeta(root: string, folder: string | undefined): Variant | null {
  if (!folder) return null;
  const metaFile = join(folder, "_variant.json");
  if (!insideProject(root, metaFile)) return null;
  try { return JSON.parse(readFileSync(join(root, metaFile), "utf8")) as Variant; }
  catch { return null; }
}

/** Copies modified and newly created files from a variant back onto their canonical design/ targets. */
export function promoteVariant(root: string, variantPage: string, onBeforeWrite?: (target: string) => void): string[] {
  const file = baseFile(variantPage);
  const folder = variantDir(file);
  if (!folder || !insideProject(root, folder) || privatePreviewFolder(root, file)) throw new Error("Only generated variants can replace the original.");
  const meta = readVariantMeta(root, folder);
  if (!meta || meta.entry !== file) throw new Error("Could not read variant metadata.");

  const canonicalTarget = (curFile: string) => {
    let cur = curFile;
    const seen = new Set<string>();
    while (variantDir(cur) && !seen.has(cur)) {
      seen.add(cur);
      const copy = readVariantMeta(root, variantDir(cur))?.files?.[cur];
      if (!copy) return stripVariantPrefixes(cur);
      cur = copy.from;
    }
    return stripVariantPrefixes(cur);
  };

  const modifiedInChain = (curFile: string, bytes: Buffer, target: string, seen = new Set<string>()): boolean => {
    if (seen.has(curFile)) return false;
    seen.add(curFile);
    const copy = readVariantMeta(root, variantDir(curFile))?.files?.[curFile];
    if (!copy) return true;
    if (stamp(bytes) !== copy.revision) return true;
    if (!variantDir(copy.from)) return false;
    if (insideProject(root, copy.from) && existsSync(join(root, copy.from))) {
      return modifiedInChain(copy.from, readFileSync(join(root, copy.from)), target, seen);
    }
    if (!insideProject(root, target) || !existsSync(join(root, target))) return true;
    return stamp(bytes) !== stamp(readFileSync(join(root, target)));
  };

  const safeTarget = (target: string) => {
    if (!target.startsWith("design/") || target.split("/").includes("..") || variantDir(target)) return false;
    let cur = target;
    while (cur && cur !== "." && !existsSync(join(root, cur))) cur = dirname(cur);
    return cur !== "" && cur !== "." && insideProject(root, cur);
  };

  const updated: string[] = [];
  for (const f of projectFiles(root, join(root, folder))) {
    if (f === folder + "_variant.json" || f === folder + "Preview.tsx") continue;
    const bytes = readFileSync(join(root, f));
    const tracked = Object.hasOwn(meta.files, f);
    const target = tracked ? canonicalTarget(f) : stripVariantPrefixes(f);
    if (!safeTarget(target)) continue;
    if (tracked && !modifiedInChain(f, bytes, target)) continue;
    onBeforeWrite?.(target);
    mkdirSync(dirname(join(root, target)), { recursive: true });
    writeFileSync(join(root, target), bytes);
    updated.push(target);
  }
  return updated;
}

export type TakesRecipe = {
  mode?: "visual" | "ux" | "mixed" | "polish" | "improve" | "reimagine";
  theme?: "light" | "dark";
  duplicates?: FlowFrame[];
  reference?: string;
  previewSession?: string;
  targets?: { frameId: string; elementId?: string; label: string }[];
  flowId: string; source: FlowFrame; intent: string | null; inputs?: [string, string][];
};
export type TakesAttempt = { recipe: TakesRecipe; deck: FlowFrame; owner: string };

export function takesInputsCurrent(root: string, recipe: TakesRecipe) {
  return (recipe.inputs ?? []).every(([file, revision]) => {
    try { return insideProject(root, file) && stamp(readFileSync(join(root, file))) === revision; }
    catch { return false; }
  });
}

function ownedTake(root: string, page: string, owner: string) {
  const folder = variantDir(page);
  if (!folder || !owner) throw new Error("Could not identify the generated take.");
  if (!existsSync(join(root, folder))) return null;
  const file = join(folder, "_variant.json");
  if (!insideProject(root, file)) throw new Error("A generated take is missing its metadata.");
  const meta: Variant = JSON.parse(readFileSync(join(root, file), "utf8"));
  if (meta.owner !== owner || meta.entry !== baseFile(page)) throw new Error("A generated take changed its ownership metadata.");
  return { file, folder, meta };
}

export function sourceFramesCurrent(frames: FlowFrame[], recipe: TakesRecipe) {
  return (recipe.duplicates ?? [recipe.source]).every((source) => frames.some((f) =>
    f.id === source.id && (baseFile(f.page) === baseFile(source.page) || f.stack?.some(item => item.page === source.page)) &&
    (!recipe.reference || f.stack?.some(item => item.page === recipe.reference)) && f.w === source.w && f.h === source.h));
}

function variantUnchanged(root: string, folder: string, meta: Variant) {
  const recorded = Object.entries(meta.files);
  for (const [file, copy] of recorded) {
    if (!file.startsWith(folder) || !insideProject(root, file)) return false;
    try {
      if (stamp(readFileSync(join(root, file))) !== copy.revision) return false;
    } catch { return false; }
  }
  const current = projectFiles(root, join(root, folder)).filter((f) => f !== folder + "_variant.json");
  if (current.some((f) => !Object.hasOwn(meta.files, f))) return false;
  return true;
}

export function takesStillStaged(root: string, { recipe, deck, owner }: TakesAttempt) {
  const entries = deck.stack ?? [];
  if (!entries.length || entries.length !== (recipe.duplicates?.length ?? 5)) return false;
  return entries.every((entry) => {
    try { return ownedTake(root, entry.page, owner)?.meta.staged === true; }
    catch { return false; }
  });
}

export function hasStagedEdits(root: string, takes: TakesAttempt) {
  if (!takesStillStaged(root, takes)) return false;
  return (takes.deck.stack ?? []).some((entry) => {
    try {
      const take = ownedTake(root, entry.page, takes.owner);
      return !!take?.meta.staged && !variantUnchanged(root, take.folder, take.meta);
    } catch { return false; }
  });
}

export function stagedFingerprint(root: string, takes: TakesAttempt) {
  const parts: string[] = [];
  for (const entry of takes.deck.stack ?? []) {
    const folder = variantDir(entry.page);
    if (!folder || !insideProject(root, folder)) continue;
    const files = projectFiles(root, join(root, folder))
      .filter((f) => f !== folder + "_variant.json")
      .sort();
    for (const file of files) {
      try { parts.push(`${file}:${stamp(readFileSync(join(root, file)))}`); }
      catch { parts.push(`${file}:missing`); }
    }
  }
  return stamp(parts.join("\n"));
}

export function publishTakes(root: string, { recipe, deck, owner }: TakesAttempt) {
  const flow = readFlow(root, recipe.flowId);
  if (!takesInputsCurrent(root, recipe) || flow.errors.length || !sourceFramesCurrent(flow.frames, recipe))
    throw new Error("The source frame changed while the takes were running.");
  const entries = deck.stack ?? [];
  const takes = entries.map((entry) => {
    const take = ownedTake(root, entry.page, owner);
    if (!take?.meta.staged) throw new Error("The staged takes are incomplete.");
    return take;
  });
  if (takes.length !== (recipe.duplicates?.length ?? 5)) throw new Error("The staged takes are incomplete.");
  // An unchanged member should never hide the completed work in a batch.
  const unchanged = takes.map(({ folder, meta }) => variantUnchanged(root, folder, meta));
  if (unchanged.every(Boolean)) throw new Error("No edits found in the generated copies.");
  const designs = entries.map((entry, i) => unchanged[i] ? { ...entry, rationale: "Warning: No edits detected in this copy." } : entry);
  const sources = recipe.duplicates ?? [recipe.source];
  const frames = flow.frames.map(frame => {
    const index = sources.findIndex(source => source.id === frame.id);
    if (index < 0) return frame;
    const source = sources[index];
    const originalPage = frame.originalPage ?? source.page;
    // The selected live hash may differ from the saved cover. Include that
    // state once, and leave the saved frame URL alone.
    const stack = [...(frame.stack ?? [])];
    if (!stack.some(item => item.page === originalPage)) stack.unshift({ page: originalPage, title: "Original" });
    if (!stack.some(item => item.page === source.page)) stack.push({ page: source.page, title: source.title });
    stack.push(...(recipe.duplicates ? [designs[index]] : designs));
    return { ...frame, originalPage, stack };
  });

  // A rejected board update must leave the copies staged and recoverable.
  try {
    for (const { file, meta } of takes) {
      delete meta.staged;
      writeFileSync(join(root, file), JSON.stringify(meta, null, 2));
    }
    updateFlow(root, flow.id, { frames });
  } catch (error) {
    for (const { file, meta } of takes)
      writeFileSync(join(root, file), JSON.stringify({ ...meta, staged: true }, null, 2));
    throw error;
  }
}

export function takesPublished(frames: FlowFrame[], { deck }: TakesAttempt) {
  return !!deck.stack?.length && deck.stack.every(entry =>
    frames.some(f => f.page === entry.page || f.stack?.some(item => item.page === entry.page)));
}
