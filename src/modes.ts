import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { projectFiles } from "./project";
import { errorDocument, renderReact, tailwindCss } from "./react";
import { jsxSnippet, tsxInfo, directComponents } from "./tsx";
import { variantDir, visibleVariantEntry } from "./review-variants";
import { componentPreview, isReactComponent } from "./previews";

const SKIP = new Set(["node_modules", ".git", ".cdesign", "dist", ".next", ".astro", "build"]);

function isPage(f: string): boolean {
  return f.endsWith(".tsx") && !f.split("/").pop()!.startsWith("_") && (/^design\/(pages|prototype)\//.test(f) || /\/previews\/[^/]+\.preview\.tsx$/.test(f) || isReactComponent(f));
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
    .filter(f => isPage(f) && visible(f))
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
  if (!isPage(rel)) return false;
  return visibleVariantEntry(root, rel);
}

export function insideProject(root: string, file: string): boolean {
  try { const real = realpathSync(resolve(root, file)); return real.startsWith(realpathSync(root) + sep); } catch { return false; }
}
/** Component name -> file. Names used by more than one file are pushed to `duplicates`. */
export function components(root: string, duplicates: string[] = []): Map<string, string> {
  const index = new Map<string, string>();
  for (const file of projectFiles(root, join(root, "design"))) {
    if (!isReactComponent(file)) continue;
    const name = file.split("/").pop()!.slice(0, -4);
    if (index.has(name)) duplicates.push(name);
    index.set(name, file);
  }
  return index;
}

export const renderPage = async (root: string, file: string) => (await renderReact(root, file)).html;

/** Build problems of every page, or only `pages`. */
export async function buildErrors(root: string, pages = listPages(root)): Promise<string[]> {
  const errors = projectFiles(root, join(root, "design")).filter(f => f.endsWith(".jsx")).map(f => `${f}: cdesign supports TSX only`);
  const checked = new Set<string>();
  for (const file of pages) {
    const entry = isReactComponent(file) ? componentPreview(root, file)?.file : file;
    if (!entry || checked.has(entry)) continue;
    checked.add(entry);
    const doc = await renderPage(root, file);
    if (doc.includes('<pre id="__cd-error"')) errors.push(`${file}: ${doc.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)?.[1] ?? "build failed"}`);
  }
  return errors;
}
export const listPages = (root: string) => allPages(root);
export const sourceSnippet = (root: string, file: string, id: string) => file.endsWith(".tsx") && insideProject(root, file) ? jsxSnippet(readFileSync(resolve(root, file), "utf8"), id, 600, file) : "";
export { tsxInfo, directComponents, tailwindCss, errorDocument };
