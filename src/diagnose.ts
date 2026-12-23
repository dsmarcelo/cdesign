/**
 * The one set of project checks behind `cdesign check` (CLI and MCP) and the viewer's Project check.
 * Read-only. `error` breaks the project, `warning` is drift; `info` is optional tooling or state and never fails the check.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { guidanceFiles } from "./context";
import { listFlows } from "./flows";
import { adapter, components as componentIndex, listPages, tsxInfo } from "./modes";
import { componentPreview } from "./previews";
import { projectFiles, readConfig } from "./project";
import { previewOf, sourceOfPreview } from "./render";
import { findBrowser } from "./shot";
import * as tk from "./tokens";

export type Severity = "error" | "warning" | "info";
export type Diagnostic = { severity: Severity; message: string; path?: string; fix: string };
export type Report = { ok: boolean; errors: number; warnings: number; items: Diagnostic[]; omitted: number };

/** Large projects repeat the same finding; counts stay exact, the listing does not grow without bound. */
const LIMIT = 100;

function report(all: Diagnostic[], only?: string): Report {
  const found = only ? all.filter((d) => d.path === only || d.message.includes(only)) : all;
  const count = (s: Severity) => found.filter((d) => d.severity === s).length;
  const errors = count("error"), warnings = count("warning");
  const order = { error: 0, warning: 1, info: 2 };
  const items = [...found].sort((a, b) => order[a.severity] - order[b.severity]).slice(0, LIMIT);
  return { ok: !errors && !warnings, errors, warnings, items, omitted: found.length - items.length };
}

/**
 * `only` limits the report to findings about one project-relative file. `rendered` holds what running the pages
 * showed, build failures included, so those pages are not built a second time here.
 */
export async function diagnose(root: string, only?: string, rendered?: { pages: string[]; found: Diagnostic[] }): Promise<Report> {
  const found: Diagnostic[] = [];
  const add = (severity: Severity, message: string, fix: string, path?: string) => found.push({ severity, message, fix, ...(path ? { path } : {}) });
  const failed = (e: unknown, fix: string, path?: string) => add("error", `${path ? `${path}: ` : ""}${(e as Error).message}`, fix, path);

  let reactMode: boolean;
  try { reactMode = readConfig(root).mode === "react"; }
  catch (e) {
    // every other check depends on the mode, so nothing else can be judged yet
    failed(e, 'Correct or delete the file; it looks like {"version": 1, "mode": "react", "tailwind": true}.', "design/cdesign.json");
    return report(found); // applies to every file
  }

  const dir = join(root, "design");
  const files = projectFiles(root, dir).filter((f) => (reactMode ? /\.(tsx|css)$/ : /\.(html|css)$/).test(f));
  const read = (f: string) => readFileSync(join(root, f), "utf8");
  const md = existsSync(join(dir, "design-system.md")) ? read("design/design-system.md") : "";
  if (!md) add("error", "design/design-system.md is missing", "Run `cdesign init` in the project folder.", "design/design-system.md");

  try {
    const pages = listPages(root), ran = new Set(rendered?.pages);
    // one page needs only its own build; a shared file can break any page
    const build = (only && pages.includes(only) ? [only] : pages).filter((p) => !ran.has(p));
    for (const problem of await adapter(root).diagnostics(root, build))
      add("error", problem, "Open the file and fix the reported import or syntax; `cdesign shot <page>` confirms it renders.", /^(design\/[^\s:]+)/.exec(problem)?.[1]);
    if (existsSync(dir) && !pages.length) add("info", "no pages yet", "Ask your agent to design one, or use Create a first page in the viewer.");
  } catch (e) { failed(e, "Fix the reported file, then run the check again."); }

  try {
    for (const flow of listFlows(root))
      for (const problem of flow.errors) add("error", `${flow.file}: ${problem}`, `Restore the page or remove the frame: cdesign flows rm ${flow.id} <frame>.`, flow.file);
  } catch (e) { failed(e, "Fix the flow file.", "design/flows"); }

  try {
    const docs = guidanceFiles(root).map((f) => ({ file: f, text: read(f) }));
    const documented = docs.map((d) => d.text).join("\n");
    const defined = new Set<string>(), used = new Map<string, string>();
    for (const f of files) {
      const t = read(f);
      for (const m of t.matchAll(/(--[\w-]+)\s*:/g)) defined.add(m[1]);
      for (const m of t.matchAll(/var\(\s*(--[\w-]+)/g)) used.set(m[1], f);
    }
    for (const [v, f] of used) if (!defined.has(v)) add("error", `${v} used in ${f} but never defined`, "Define the token (`cdesign tokens set`) or use an existing one (`cdesign tokens search`).", f);
    let hasTokens = false;
    try {
      hasTokens = tk.hasTailwindTokens(root) || tk.loadTokens(root) !== null;
      if (hasTokens) {
        for (const w of tk.tokenWarnings(root)) add("warning", w, "Document the token's usage, then `cdesign tokens build` if tokens.css is stale.");
        for (const f of files.filter((f) => /\.(html|tsx)$/.test(f)))
          for (const w of tk.hardcoded(f, read(f))) add("warning", w, "Replace the literal value with a token.", f);
      }
    } catch (e) { failed(e, "Fix the token file.", "design/tokens.json"); }
    for (const v of defined) if (!hasTokens && md && !documented.includes(v)) add("warning", `${v} is defined but not documented in design guidance`, "Mention it in a design guidance document.");

    const dups: string[] = [];
    const idx = componentIndex(root, dups);
    for (const n of new Set(dups)) add("warning", `component name "${n}" is used by more than one file`, "Rename one of the files.");
    for (const f of files) {
      if (!/\.preview\.(html|tsx)$/.test(f)) continue;
      if (!/(^|\/)previews\//.test(f)) add("warning", `${f} must live in a previews/ folder (run \`cdesign check --fix\`)`, "Run `cdesign check --fix`.", f);
      else if (!existsSync(join(root, sourceOfPreview(f)))) add("warning", `${f} has no ${sourceOfPreview(f)}`, "Delete the preview or restore its component.", f);
    }
    for (const f of files.filter((f) => !reactMode && f.endsWith(".html")))
      for (const m of read(f).matchAll(/<c-([\w-]+)/g)) if (!idx.has(m[1])) add("error", `<c-${m[1]}> used in ${f} has no component file`, `Add design/components/**/${m[1]}.html or remove the tag.`, f);
    for (const [n, rel] of idx) {
      if (reactMode ? !componentPreview(root, rel) : !existsSync(join(root, previewOf(rel))))
        add("warning", `component "${n}" has no ${reactMode ? `named Preview export or ${previewOf(rel)}` : previewOf(rel)}`, "Add the preview so the component can be seen on its own.", rel);
      const contract = rel.endsWith(".tsx") ? !!tsxInfo(read(rel), rel).header : /^\s*<!--[\s\S]*?\b(?:props|slots|purpose|contract)\s*:/i.test(read(rel));
      if (md && !documented.includes(n) && !contract) add("warning", `component "${n}" needs a header contract or design guidance`, "Add a short leading comment describing purpose and props.", rel);
    }
    for (const doc of docs) {
      const prose = doc.text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, "").replace(/`[^`\n]*`/g, "");
      for (const match of prose.matchAll(/\[[^\]]*\]\((<[^>]*>|[^\s)]+)(?:\s+[^)]*)?\)/g)) {
        const target = match[1].replace(/^<|>$/g, "").split("#")[0];
        if (!target || /^(?:[a-z][\w+.-]*:|\/)/i.test(target)) continue;
        const link = (what: string) => add("warning", `${doc.file}: ${what} ${target}`, "Correct the link or restore the file.", doc.file);
        let decoded: string;
        try { decoded = decodeURIComponent(target); } catch { link("invalid link"); continue; }
        if (!existsSync(resolve(dirname(join(root, doc.file)), decoded))) link("broken guidance link");
      }
    }
  } catch (e) { failed(e, "Fix the reported file, then run the check again."); }

  const unbuilt = new Set(found.filter((d) => d.severity === "error").map((d) => d.path));
  found.push(...(rendered?.found ?? []).filter((d) => !unbuilt.has(d.path)));

  if (!findBrowser()) add("info", "no Chrome or Chromium found: screenshots and design review are unavailable", "Install Chromium or set CDESIGN_CHROME.");
  if (!["claude", "codex", "agy"].some((bin) => Bun.which(bin, { PATH: process.env.PATH ?? "" })))
    add("info", "no chat agent CLI found: the viewer chat is unavailable", "Install and sign in to Claude Code, Codex or agy.");
  return report(found, only);
}

const LABEL = { error: "ERROR  ", warning: "WARN   ", info: "INFO   " };

export function reportText({ ok, items, omitted }: Report, only?: string): string {
  const lines: string[] = [];
  items.forEach((d, i) => {
    lines.push(LABEL[d.severity] + d.message);
    // a run of the same finding shares one recovery line
    if (items[i + 1]?.fix !== d.fix) lines.push("       fix: " + d.fix);
  });
  if (omitted) lines.push(`… ${omitted} more`);
  if (ok) lines.push(only ? `${only}: no problems found` : "design system in sync");
  return lines.join("\n");
}
