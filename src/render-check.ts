import type { Diagnostic } from "./diagnose";
import { baseFile, listFlows } from "./flows";
import { listPages } from "./modes";
import { componentPreview, isReactComponent } from "./previews";
import { IGNORED_STATE, renderPages } from "./shot";

export type RenderedPage = { page: string; width: number; height: number };

/** Everything a user can open: each frame with its states and stack at the frame's size, then the pages on no board. */
export function renderedPages(root: string, only?: string): RenderedPage[] {
  const out = new Map<string, RenderedPage>();
  const add = (page: string, width: number, height: number) => {
    if (!only || baseFile(page) === only) out.set(`${page}|${width}x${height}`, { page, width, height });
  };
  for (const flow of listFlows(root)) for (const f of flow.frames) {
    add(f.page, f.w, f.h);
    for (const item of f.stack ?? []) add(item.page, f.w, f.h);
    for (const state of Object.keys(f.states ?? {})) add(baseFile(f.page) + (state ? `#${state}` : ""), f.w, f.h);
  }
  const placed = new Set([...out.values()].map((p) => baseFile(p.page)));
  for (const page of listPages(root)) {
    if (placed.has(page) || (page !== only && page.startsWith("design/prototype/variants/"))) continue;
    // a component without a preview has nothing to render; `check` already reports it
    if (isReactComponent(page) && !componentPreview(root, page)) continue;
    add(page, 1280, 900);
  }
  return [...out.values()];
}

/** What only shows once a page runs. Layout guesses that need a human eye stay in `shot --inspect`. */
const REPORTED = /^(Runtime error|Empty page|Broken image|Horizontal overflow)/;

export async function renderFindings(root: string, origin: string, only?: string): Promise<{ pages: string[]; count: number; found: Diagnostic[] }> {
  const pages = renderedPages(root, only);
  if (!pages.length) return { pages: [], count: 0, found: [] };
  const results = await renderPages(pages.map(({ page, width, height }) => {
    const [file, ...state] = page.split("#");
    return { url: `${origin}/p/${file.split("/").map(encodeURIComponent).join("/")}?raw=1${state.length ? `#${state.join("#")}` : ""}`, width, height };
  }));
  const found: Diagnostic[] = [];
  const again = (p: RenderedPage) => `Fix it, then confirm with \`cdesign shot "${p.page}" --inspect --width ${p.width} --height ${p.height}\`.`;
  results.forEach((r, i) => {
    const p = pages[i], path = baseFile(p.page), where = `${p.page} (${p.width}×${p.height})`;
    if (r.error) return void found.push({ severity: "error", message: `${where}: ${r.error.split("\n")[0]}`, path, fix: again(p) });
    for (const issue of r.issues) {
      if (issue.startsWith(IGNORED_STATE)) { found.push({ severity: "warning", message: `${where}: ${issue}`, path, fix: "Render the state from location.hash, or remove it from the flow." }); continue; }
      if (!REPORTED.test(issue)) continue;
      // a phone-only component is legitimately blank at this width
      if (issue === "Empty page" && isReactComponent(path)) continue;
      const at = r.elements.filter((e) => e.issue === issue).slice(0, 2).map((e) => `<${e.tag}> ${e.file}:${e.cdId}`).join(", ");
      found.push({ severity: issue.startsWith("Runtime error") ? "error" : "warning", message: `${where}: ${issue}${at ? ` from ${at}` : ""}`, path, fix: again(p) });
    }
  });
  return { pages: [...new Set(pages.map((p) => baseFile(p.page)))], count: pages.length, found };
}
