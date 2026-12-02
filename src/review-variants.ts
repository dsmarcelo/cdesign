import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { baseFile, nextSlot, type FlowFrame } from "./flows";
import { insideProject } from "./modes";
import { componentPreview, isReactComponent } from "./previews";
import { componentIndex, htmlSourceTags } from "./render";

const VARIANTS = "design/prototype/variants";
const slash = (path: string) => path.split(sep).join("/");
const stamp = (text: string) => createHash("sha256").update(text).digest("hex");
export const variantDir = (file: string) => file.match(/^design\/prototype\/variants\/[a-f0-9-]{36}\//)?.[0];
type Copy = { from: string; fromRevision: string; revision: string; locations: Record<string, string> };
type Variant = { entry: string; source: string; direction: string; files: Record<string, Copy> };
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
  try { return JSON.parse(readFileSync(join(root, folder, "_variant.json"), "utf8")).entry === file; }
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
      writeFileSync(join(root, dest), readFileSync(join(root, original)), { flag: "wx" });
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

export function createReviewVariants(root: string, layout: FlowFrame[], sources: FlowFrame[], directions: string[]) {
  if (!sources.length) throw new Error("Select an existing frame.");
  const added: FlowFrame[] = [];
  const created: string[] = [];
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
      const title = f.title ?? original.split("/").at(-1)!.replace(/\.(tsx|html)$/, "");
      writeFileSync(join(root, folder, "_variant.json"), JSON.stringify({ entry, source: f.page, direction, files }, null, 2), { flag: "wx" });
      added.push({ ...f, ...nextSlot([...layout, ...added]), id: "take-" + variant,
        page: entry + f.page.slice(original.length), title: title + " · " + direction });
    }
    return { added, discard };
  } catch (e) {
    discard();
    throw e;
  }
}

/** Removes a take's copied sources once no flow frame shows it any more. */
export function discardVariant(root: string, folder: string, frames: FlowFrame[]) {
  if (!variantDir(folder) || frames.some((f) => baseFile(f.page).startsWith(folder)) || !insideProject(root, folder)) return false;
  rmSync(join(root, folder), { recursive: true, force: true });
  return true;
}
