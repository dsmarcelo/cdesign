import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { componentIndex, renderPage, snippetFor, type HtmlSource } from "./render";
import { projectFiles, readConfig } from "./project";
import { errorDocument, renderReact, tailwindCss } from "./react";
import { jsxSnippet, tsxInfo, directComponents } from "./tsx";
import { variantComponentIndex, variantDir, visibleVariantEntry } from "./review-variants";
import { componentPreview, isReactComponent } from "./previews";

const SKIP = new Set(["node_modules", ".git", ".cdesign", "dist", ".next", ".astro", "build"]);

function isValidReactPage(f: string): boolean {
  return f.endsWith(".tsx") && !f.split("/").pop()!.startsWith("_") && (/^design\/(pages|prototype)\//.test(f) || /\/previews\/[^/]+\.preview\.tsx$/.test(f) || isReactComponent(f));
}

function isValidHtmlPage(f: string): boolean {
  return f.endsWith(".html") && !f.split("/").pop()!.startsWith("_");
}

function allPages(root: string): string[] {
  const variantMeta = new Map<string, { staged?: boolean; entry?: string } | null>();
  const visible = (file: string) => {
    const folder = variantDir(file);
    if (!folder) return true;
    let meta = variantMeta.get(folder);
    if (meta === undefined) {
      try { meta = JSON.parse(readFileSync(join(root, folder, "_variant.json"), "utf8")); }
      catch { meta = null; }
      variantMeta.set(folder, meta ?? null);
    }
    return !!meta && !meta.staged && meta.entry === file;
  };
  return projectFiles(root, join(root, "design"))
    .filter(f => (isValidHtmlPage(f) || isValidReactPage(f)) && visible(f))
    .sort();
}

/** O(path depth) equivalent of `listPages(root).includes(rel)` without walking the whole design tree. */
export function isPreviewPage(root: string, rel: string): boolean {
  if (!rel.startsWith("design/") || rel.includes("\\")) return false;
  const parts = rel.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || SKIP.has(p))) return false;
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      if (i === parts.length - 1 ? !st.isFile() : !st.isDirectory()) return false;
    } catch { return false; }
  }
  if (!isValidHtmlPage(rel) && !isValidReactPage(rel)) return false;
  return visibleVariantEntry(root, rel);
}

export function insideProject(root: string, file: string): boolean {
  try { const real = realpathSync(resolve(root, file)); return real.startsWith(realpathSync(root) + sep); } catch { return false; }
}
export type RenderAdapter = {
  pages(root: string): string[];
  components(root: string, duplicates?: string[]): Map<string, string>;
  render(root: string, file: string, readSource?: HtmlSource): Promise<string>;
  snippet(source: string, id: string): string;
  /** Builds every page, or only `pages`. */
  diagnostics(root: string, pages?: string[]): Promise<string[]>;
};
const html: RenderAdapter = {
  pages: root => projectFiles(root, join(root, "design")).filter(f => visibleVariantEntry(root, f) && f.endsWith(".html") && !f.split("/").pop()!.startsWith("_")),
  components: componentIndex,
  async render(root, file, readSource) {
    let content = renderPage(root, file, false, variantComponentIndex(root, file), readSource);
    if (readConfig(root).tailwind) content = content.replace(/<\/head>/i, '<link rel="stylesheet" href="/__cd/tailwind.css"></head>');
    return content;
  },
  snippet: snippetFor,
  async diagnostics(root, pages = html.pages(root)) {
    const errors: string[] = [];
    for (const file of pages) try { renderPage(root, file); } catch (e) { errors.push(`${file}: ${e}`); }
    return errors;
  },
};
const react: RenderAdapter = {
  pages: root => projectFiles(root, join(root, "design")).filter(f => visibleVariantEntry(root, f) && f.endsWith(".tsx") && !f.split("/").pop()!.startsWith("_") && (/^design\/(pages|prototype)\//.test(f) || /\/previews\/[^/]+\.preview\.tsx$/.test(f) || isReactComponent(f))),
  components(root, duplicates = []) {
    const index = new Map<string, string>();
    for (const file of projectFiles(root, join(root, "design"))) {
      if (!isReactComponent(file)) continue;
      const name = file.split("/").pop()!.slice(0, -4);
      if (index.has(name)) duplicates.push(name);
      index.set(name, file);
    }
    return index;
  },
  async render(root, file) { return (await renderReact(root, file)).html; },
  snippet: jsxSnippet,
  async diagnostics(root, pages = react.pages(root)) {
    const errors = projectFiles(root, join(root, "design")).filter(f => f.endsWith(".jsx")).map(f => `${f}: React mode supports TSX only`);
    const checked = new Set<string>();
    for (const file of pages) {
      const entry = isReactComponent(file) ? componentPreview(root, file)?.file : file;
      if (!entry || checked.has(entry)) continue;
      checked.add(entry);
      const doc = await react.render(root, file);
      if (doc.includes('<pre id="__cd-error"')) errors.push(`${file}: ${doc.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)?.[1] ?? "build failed"}`);
    }
    return errors;
  },
};
export const adapter = (root: string): RenderAdapter => ({
  pages: allPages,
  components: readConfig(root).mode === "react" ? react.components : html.components,
  render: (root, file, readSource) => (file.endsWith(".tsx") ? react : html).render(root, file, readSource),
  snippet: readConfig(root).mode === "react" ? react.snippet : html.snippet,
  diagnostics: readConfig(root).mode === "react" ? react.diagnostics : html.diagnostics,
});
export const listPages = (root: string) => allPages(root);
export const components = (root: string, dups?: string[]) => adapter(root).components(root, dups);
export const sourceSnippet = (root: string, file: string, id: string) => insideProject(root, file) ? (file.endsWith(".tsx") ? (s: string, i: string) => jsxSnippet(s, i, 600, file) : snippetFor)(readFileSync(resolve(root, file), "utf8"), id) : "";
export { tsxInfo, directComponents, tailwindCss, errorDocument };
