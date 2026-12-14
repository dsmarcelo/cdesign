import { readFileSync } from "node:fs";
import { join } from "node:path";
import { components, listPages, tsxInfo, directComponents } from "./modes";
import { readConfig } from "./project";
import { componentPreview } from "./previews";

export type CatalogComponent = {
  name: string;
  file: string;
  folder: string;
  preview: "inline" | "sidecar" | "none";
  previewFile: string | null;
  header: string;
  props: string[];
  /** Pages that render this component, directly or through other components. */
  usedIn: string[];
};
export type Catalog = { mode: "react" | "html"; groups: { folder: string; components: CatalogComponent[] }[] };

const isPage = (f: string) => /^design\/(pages|prototype)\//.test(f) && f.endsWith(".tsx");

/** The Components space: every reusable React component grouped by folder. HTML projects get an empty catalog, not an error. */
export function componentCatalog(root: string): Catalog {
  if (readConfig(root).mode !== "react") return { mode: "html", groups: [] };
  const index = components(root);
  /** One TypeScript parse per file: the dependency graph is built once and reversed for `usedIn`. */
  const deps = new Map<string, string[]>();
  const depsOf = (file: string) => {
    if (!deps.has(file)) { try { deps.set(file, directComponents(root, file, index)); } catch { deps.set(file, []); } }
    return deps.get(file)!;
  };
  const usedIn = new Map<string, Set<string>>();
  for (const page of listPages(root).filter(isPage)) {
    const seen = new Set<string>(), queue = [...depsOf(page)];
    while (queue.length) {
      const name = queue.shift()!;
      if (seen.has(name)) continue;
      seen.add(name);
      (usedIn.get(name) ?? usedIn.set(name, new Set()).get(name)!).add(page);
      const file = index.get(name);
      if (file) queue.push(...depsOf(file));
    }
  }
  const groups = new Map<string, CatalogComponent[]>();
  for (const [name, file] of [...index].sort((a, b) => a[1].localeCompare(b[1]))) {
    let info = { header: "", props: [] as string[] }, preview: ReturnType<typeof componentPreview>;
    try { info = tsxInfo(readFileSync(join(root, file), "utf8"), file); preview = componentPreview(root, file); } catch {}
    const folder = file.replace(/^design\//, "").split("/").slice(0, -1).join("/");
    const list = groups.get(folder) ?? groups.set(folder, []).get(folder)!;
    list.push({
      name, file, folder,
      preview: preview ? (preview.inline ? "inline" : "sidecar") : "none",
      previewFile: preview?.file ?? null,
      header: info.header, props: info.props,
      usedIn: [...(usedIn.get(name) ?? [])].sort(),
    });
  }
  return { mode: "react", groups: [...groups].map(([folder, components]) => ({ folder, components })) };
}
