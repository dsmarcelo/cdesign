import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { components, listPages, directComponents } from "./modes";
import { readConfig } from "./project";
import { componentPreview, previewSaveTarget } from "./previews";
import { previewOf } from "./render";
import { tsxAnalyze, type PropField } from "./tsx";

export type CatalogUsage = { page: string; direct: boolean };
export type CatalogComponent = {
  name: string;
  file: string;
  folder: string;
  preview: "inline" | "sidecar" | "none";
  previewFile: string | null;
  suggestedSidecar: string;
  header: string;
  props: string[];
  hasDefaultExport: boolean;
  propFields: PropField[];
  saveTarget: { file: string; kind: "create" | "update" } | null;
  saveBlockedReason: string | null;
  /** Pages that render this component, directly or through other components. */
  usedIn: string[];
  usages: CatalogUsage[];
};
export type Catalog = { mode: "react" | "html"; groups: { folder: string; components: CatalogComponent[] }[] };

const isPage = (f: string) => /^design\/(pages|prototype)\//.test(f) && f.endsWith(".tsx");

/** The Components space: every reusable React component grouped by folder. HTML projects get an empty catalog, not an error. */
export function componentCatalog(root: string): Catalog {
  if (readConfig(root).mode !== "react") return { mode: "html", groups: [] };
  const index = components(root);
  const byAbsPath = new Map<string, string>();
  for (const [name, path] of index) byAbsPath.set(resolve(root, path), name);
  /** One TypeScript parse per file: the dependency graph is built once and reversed for `usedIn`. */
  const deps = new Map<string, string[]>();
  const depsOf = (file: string) => {
    if (!deps.has(file)) { try { deps.set(file, directComponents(root, file, index, byAbsPath)); } catch { deps.set(file, []); } }
    return deps.get(file)!;
  };
  const usedIn = new Map<string, Map<string, boolean>>();
  for (const page of listPages(root).filter(isPage)) {
    const direct = new Set(depsOf(page));
    const seen = new Set<string>(), queue = [...direct];
    while (queue.length) {
      const name = queue.shift()!;
      if (seen.has(name)) continue;
      seen.add(name);
      const map = usedIn.get(name) ?? usedIn.set(name, new Map()).get(name)!;
      map.set(page, (map.get(page) ?? false) || direct.has(name));
      const file = index.get(name);
      if (file) queue.push(...depsOf(file));
    }
  }
  const groups = new Map<string, CatalogComponent[]>();
  for (const [name, file] of [...index].sort((a, b) => a[1].localeCompare(b[1]))) {
    let info = { header: "", props: [] as string[] }, preview: ReturnType<typeof componentPreview>;
    let propInfo: { hasDefaultExport: boolean; fields: PropField[] } = { hasDefaultExport: false, fields: [] };
    let saveTarget: { file: string; kind: "create" | "update" } | null = null;
    let saveBlockedReason: string | null = null;
    try {
      const source = readFileSync(join(root, file), "utf8");
      const analyzed = tsxAnalyze(source, file);
      info = analyzed.info;
      propInfo = analyzed.propFields;
      preview = componentPreview(root, file, analyzed.info.preview);
      const target = previewSaveTarget(root, file, analyzed.info.preview);
      if ("blocked" in target) saveBlockedReason = target.blocked;
      else saveTarget = target;
    } catch {}
    const folder = file.replace(/^design\//, "").split("/").slice(0, -1).join("/");
    const list = groups.get(folder) ?? groups.set(folder, []).get(folder)!;
    const usageMap = usedIn.get(name);
    const usages: CatalogUsage[] = usageMap
      ? [...usageMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([page, direct]) => ({ page, direct }))
      : [];
    list.push({
      name, file, folder,
      preview: preview ? (preview.inline ? "inline" : "sidecar") : "none",
      previewFile: preview?.file ?? null,
      suggestedSidecar: previewOf(file),
      header: info.header, props: info.props,
      hasDefaultExport: propInfo.hasDefaultExport,
      propFields: propInfo.fields,
      saveTarget,
      saveBlockedReason,
      usedIn: usages.map((u) => u.page),
      usages,
    });
  }
  return { mode: "react", groups: [...groups].map(([folder, components]) => ({ folder, components })) };
}
