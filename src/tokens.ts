import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import postcss from "postcss";
import { projectFiles, readConfig } from "./project";

// design/tokens.json uses the Claude Design shape:
//   color:  { themes, tokens: [{ name, value: { light, dark }, usage }] }
//   type:   { families: { sans, mono }, groups: [{ name, styles: [{ name, fontSize, lineHeight, fontWeight, usage }] }] }
//   other:  { note, tokens: [{ name, value, usage }] }   (spacing radius size shadow fontSize duration easing)

type Themed = { light: string; dark: string };
export type Tok = { name: string; value: string | Themed; usage?: string };
type Style = { name: string; family?: string; fontSize: string; lineHeight: string; fontWeight: number | string; letterSpacing?: string; usage?: string; sample?: string };
type Group = { name: string; family?: string; styles: Style[] };
export type Doc = {
  meta?: { note?: string };
  color?: { note?: string; themes?: unknown[]; tokens: Tok[] };
  type?: { note?: string; fonts?: unknown[]; families?: Record<string, string>; groups?: Group[] };
  [section: string]: any;
};

export const FLAT = ["spacing", "radius", "size", "shadow", "fontSize", "duration", "easing"] as const;
const PREFIX: Record<string, string> = { spacing: "space-", radius: "radius-", size: "size-", shadow: "shadow-", fontSize: "font-", duration: "duration-", easing: "ease-" };

export const tokensPath = (root: string) => join(root, "design", "tokens.json");
export const cssPath = (root: string) => join(root, "design", "tokens.css");

export const tailwindPath = (root: string) => join(root, "design", "tailwind.css");
export const hasTailwindTokens = (root: string) => readConfig(root).tailwind && existsSync(tailwindPath(root));

function cssRows(root: string): Row[] {
  const out: Row[] = [];
  const ast = postcss.parse(readFileSync(tailwindPath(root), "utf8"));
  const usage = (node: postcss.ChildNode) => {
    const prev = node.prev();
    return prev?.type === "comment" ? prev.text.replace(/^\s*\* ?/gm, "").trim() : "";
  };
  ast.walkDecls(/^--/, d => {
    const name = d.prop.slice(2);
    const prefix = name.split("-")[0];
    const section = ({ color: "color", spacing: "spacing", radius: "radius", shadow: "shadow", text: "fontSize", font: "type", ease: "easing", duration: "duration" } as Record<string, string>)[prefix] ?? "custom";
    out.push({ section, name: section === "color" ? name.slice(6) : name, value: d.value, usage: usage(d), context: d.parent?.type === "rule" ? d.parent.selector : "@theme" });
  });
  ast.walkAtRules("utility", rule => {
    if (rule.params.startsWith("type-")) out.push({ section: "type", name: rule.params.slice(5), value: rule.nodes?.filter(n => n.type === "decl").map(n => n.toString()).join("; ") ?? "", usage: usage(rule), context: "@utility" });
  });
  const descriptions = new Map(out.filter(r => r.usage).map(r => [r.section + "/" + r.name, r.usage]));
  return out.map(r => ({ ...r, usage: r.usage || descriptions.get(r.section + "/" + r.name) || "" }));
}

/** One-time migration; existing editable stylesheets are never overwritten. */
export function initTailwind(root: string): string {
  if (existsSync(tailwindPath(root))) return "exists  design/tailwind.css";
  const doc = loadTokens(root);
  mkdirSync(dirname(tailwindPath(root)), { recursive: true });
  const theme = doc ? buildTailwind(doc).replace(/\/\*[\s\S]*?\*\//, "/* Shared design tokens and themes. Edit this file directly. */") : '@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));\n@theme {\n  --font-sans: system-ui, sans-serif;\n}\n';
  writeFileSync(tailwindPath(root), '@import "tailwindcss";\n\n' + theme + (doc ? '\n/* Compatibility for existing components migrated from JSON tokens. */\n' + buildCss({ ...doc, color: undefined }).replace(/\/\*[\s\S]*?\*\//, '') : ''));
  return "created design/tailwind.css";
}

export function loadTokens(root: string): Doc | null {
  try { return JSON.parse(readFileSync(tokensPath(root), "utf8")); } catch { return null; }
}
const save = (root: string, doc: Doc) => {
  mkdirSync(dirname(tokensPath(root)), { recursive: true });
  writeFileSync(tokensPath(root), JSON.stringify(doc, null, 2) + "\n");
};

const isThemed = (v: unknown): v is Themed => typeof v === "object" && v !== null && "light" in v;
const fmt = (v: Tok["value"]) => (isThemed(v) ? `light ${v.light}  dark ${v.dark}` : String(v));
const varName = (section: string, name: string) => (section === "color" ? `--color-${name}` : `--${name}`);
const styles = (doc: Doc) => (doc.type?.groups ?? []).flatMap((g) => g.styles.map((s) => ({ ...s, group: g.name, family: s.family ?? g.family ?? "sans" })));

type Row = { section: string; name: string; value: string; usage: string; context?: string };
function rows(doc: Doc): Row[] {
  const out: Row[] = [];
  if (doc.color) for (const t of doc.color.tokens) out.push({ section: "color", name: t.name, value: fmt(t.value), usage: t.usage ?? "" });
  for (const s of FLAT) for (const t of doc[s]?.tokens ?? []) out.push({ section: s, name: t.name, value: fmt(t.value), usage: t.usage ?? "" });
  for (const s of styles(doc)) out.push({ section: "type", name: s.name, value: `${s.family} ${s.fontSize}/${s.lineHeight} w${s.fontWeight}${s.letterSpacing ? ` ls ${s.letterSpacing}` : ""}`, usage: s.usage ?? "" });
  return out;
}
const line = (r: Row) => `${r.name}  ${r.value}${r.usage ? `  - ${r.usage}` : ""}${r.context ? `  (${r.context})` : ""}`;

// ---------- digest: what `cdesign open` prints instead of the whole file ----------
function compact(names: string[]): string {
  const groups = new Map<string, string[]>();
  for (const n of names) {
    const i = n.indexOf("-");
    const seg = i < 0 ? n : n.slice(0, i);
    (groups.get(seg) ?? groups.set(seg, []).get(seg)!).push(i < 0 ? "" : n.slice(i + 1));
  }
  // segments that share the same set of suffixes print once: (danger|success)-{background,border}
  const byRest = new Map<string, string[]>();
  for (const [seg, rest] of groups) {
    const r = rest.filter(Boolean);
    const key = r.length ? (rest.includes("") ? ["", ...r] : r).join(",") : "";
    (byRest.get(key) ?? byRest.set(key, []).get(key)!).push(seg);
  }
  return [...byRest].map(([key, segs]) => (key === "" ? segs.join(" ") : `${segs.length > 1 ? `(${segs.join("|")})` : segs[0]}-{${key}}`)).join(" ");
}

export function digest(root: string): string {
  if (hasTailwindTokens(root)) return "=== DESIGN TOKENS (design/tailwind.css) ===\nEditable Tailwind v4 entry: tokens in @theme, themes in CSS. Query with tokens search|show; edit the stylesheet directly.\n";
  const doc = loadTokens(root);
  if (!doc) return "";
  const size = Math.round(readFileSync(tokensPath(root)).length / 1024);
  const o = [`=== DESIGN TOKENS (design/tokens.json, ${size} KB: never read it directly, query it) ===`];
  o.push("cdesign tokens search <words>   find tokens by name/usage (returns value + usage)");
  o.push("cdesign tokens show <section> [prefix]   full lines for one section");
  o.push("cdesign tokens set|rm ...   change tokens (rebuilds design/tokens.css); cdesign tokens export css|tailwind for the real project");
  if (doc.meta?.note) o.push(`note: ${doc.meta.note}`);
  const note = (n?: string) => (n ? `\n  note: ${n}` : "");
  if (doc.color) o.push(`color (${doc.color.tokens.length}, light+dark) var --color-<name>: ${compact(doc.color.tokens.map((t) => t.name))}${note(doc.color.note)}`);
  for (const s of FLAT) if (doc[s]?.tokens?.length) o.push(`${s} (${doc[s].tokens.length}) var --<name>: ${doc[s].tokens.map((t: Tok) => t.name).join(" ")}${note(doc[s].note)}`);
  if (doc.type) {
    const fam = Object.keys(doc.type.families ?? {}).map((k) => `--font-${k}`).join(" ");
    o.push(`type: families ${fam}; classes .type-<name>${note(doc.type.note)}`);
    for (const g of doc.type.groups ?? []) o.push(`  ${g.name}: ${g.styles.map((s) => s.name).join(" ")}`);
  }
  return o.join("\n") + "\n";
}

// ---------- queries ----------
export function search(root: string, terms: string[], limit: number): string {
  const doc = loadTokens(root);
  if (!doc && !hasTailwindTokens(root)) return "no design tokens (run `cdesign init`)";
  const all = hasTailwindTokens(root) ? cssRows(root) : rows(doc!);
  const hit = all.filter((r) => terms.every((t) => `${r.section} ${r.name} ${r.value} ${r.usage}`.toLowerCase().includes(t.toLowerCase())));
  const shown = hit.slice(0, limit).map((r) => `[${r.section}] ${line(r)}`);
  return (shown.join("\n") || "no matches") + (hit.length > limit ? `\n… ${hit.length - limit} more (use --all)` : "");
}

export function show(root: string, section?: string, prefix?: string): string {
  const doc = loadTokens(root);
  if (!doc && !hasTailwindTokens(root)) return "no design tokens (run `cdesign init`)";
  const all = hasTailwindTokens(root) ? cssRows(root) : rows(doc!);
  if (!section) return [...new Set(all.map((r) => r.section))].map((s) => `${s} (${all.filter((r) => r.section === s).length})`).join("\n");
  const out = all.filter((r) => r.section === section && (!prefix || r.name.startsWith(prefix)));
  return out.map(line).join("\n") || `nothing in "${section}"${prefix ? ` with prefix "${prefix}"` : ""}`;
}

// ---------- writes ----------
export function set(root: string, target: string, f: Record<string, string>): string {
  if (hasTailwindTokens(root)) return "Edit design/tailwind.css directly; tokens set/rm is for legacy JSON projects.";
  const doc = loadTokens(root) ?? ({} as Doc);
  const [section, ...restPath] = target.split("/");
  let name = restPath.join("/");
  if (!section || !name) return "usage: cdesign tokens set <section>/<name> --value v [--light v --dark v] --usage text";

  if (section === "type") {
    doc.type ??= { families: {}, groups: [] };
    doc.type.groups ??= [];
    const all = doc.type.groups.flatMap((g) => g.styles);
    const cur = all.find((s) => s.name === name);
    const usage = f.usage ?? cur?.usage;
    if (!usage) return "new tokens need --usage (what is it for?)";
    if (cur) Object.assign(cur, { fontSize: f.size ?? cur.fontSize, lineHeight: f.line ?? cur.lineHeight, fontWeight: f.weight ? +f.weight : cur.fontWeight, usage, ...(f.family && { family: f.family }), ...(f.ls && { letterSpacing: f.ls }), ...(f.sample && { sample: f.sample }) });
    else {
      if (!f.size || !f.line || !f.weight) return "new type styles need --size --line --weight";
      const gname = f.group ?? "Other";
      let g = doc.type.groups.find((x) => x.name === gname);
      if (!g) doc.type.groups.push((g = { name: gname, family: "sans", styles: [] }));
      g.styles.push({ name, fontSize: f.size, lineHeight: f.line, fontWeight: +f.weight, usage, ...(f.family && { family: f.family }), ...(f.ls && { letterSpacing: f.ls }), ...(f.sample && { sample: f.sample }) });
    }
  } else if (section === "color" || (FLAT as readonly string[]).includes(section)) {
    if (section !== "color" && !name.startsWith(PREFIX[section])) name = PREFIX[section] + name;
    doc[section] ??= section === "color" ? { themes: [{ id: "light", name: "Light" }, { id: "dark", name: "Dark" }], tokens: [] } : { tokens: [] };
    const list: Tok[] = doc[section].tokens;
    const cur = list.find((t) => t.name === name);
    let value: Tok["value"] | undefined = cur?.value;
    if (section === "color") {
      const base = isThemed(cur?.value) ? cur!.value as Themed : undefined;
      const light = f.light ?? f.value ?? base?.light, dark = f.dark ?? f.value ?? base?.dark;
      if (!light || !dark) return "color tokens need --light and --dark (or --value for both)";
      value = { light, dark };
    } else if (f.value) value = f.value;
    const usage = f.usage ?? cur?.usage;
    if (value === undefined) return "missing --value";
    if (!usage) return "new tokens need --usage (what is it for?)";
    if (cur) Object.assign(cur, { value, usage });
    else list.push({ name, value, usage });
  } else return `unknown section "${section}". sections: color, type, ${FLAT.join(", ")}`;

  save(root, doc);
  writeFileSync(cssPath(root), buildCss(doc));
  return `saved ${target}; rebuilt design/tokens.css`;
}

export function remove(root: string, target: string): string {
  if (hasTailwindTokens(root)) return "Edit design/tailwind.css directly; tokens set/rm is for legacy JSON projects.";
  const doc = loadTokens(root);
  if (!doc) return "no design/tokens.json";
  const [section, ...p] = target.split("/");
  let name = p.join("/");
  let n = 0;
  if (section === "type") for (const g of doc.type?.groups ?? []) { const b = g.styles.length; g.styles = g.styles.filter((s) => s.name !== name); n += b - g.styles.length; }
  else if (doc[section]?.tokens) {
    if (section !== "color" && !name.startsWith(PREFIX[section] ?? "")) name = (PREFIX[section] ?? "") + name;
    const b = doc[section].tokens.length;
    doc[section].tokens = doc[section].tokens.filter((t: Tok) => t.name !== name);
    n = b - doc[section].tokens.length;
  }
  if (!n) return `no token ${target}`;
  save(root, doc);
  writeFileSync(cssPath(root), buildCss(doc));
  return `removed ${target}; rebuilt design/tokens.css`;
}

// ---------- generators ----------
const HEADER = "Generated from design/tokens.json by `cdesign tokens`. Do not edit by hand.";
const decls = (pairs: [string, string][], indent = "  ") => pairs.map(([k, v]) => `${indent}${k}: ${v};`).join("\n");
const darkPairs = (doc: Doc): [string, string][] => (doc.color?.tokens ?? []).filter((t) => isThemed(t.value)).map((t) => [`--color-${t.name}`, (t.value as Themed).dark]);
const lightPairs = (doc: Doc): [string, string][] => (doc.color?.tokens ?? []).map((t) => [`--color-${t.name}`, isThemed(t.value) ? t.value.light : String(t.value)]);
const typeDecls = (s: Style & { family: string }, fam: (f: string) => string) =>
  `font-family: ${fam(s.family)}; font-size: ${s.fontSize}; line-height: ${s.lineHeight}; font-weight: ${s.fontWeight};${s.letterSpacing ? ` letter-spacing: ${s.letterSpacing};` : ""}`;

function darkBlocks(doc: Doc): string {
  const d = darkPairs(doc);
  if (!d.length) return "";
  return `@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) {\n${decls(d, "    ")}\n    color-scheme: dark;\n  }\n}\n:root[data-theme="dark"] {\n${decls(d)}\n  color-scheme: dark;\n}\n:root[data-theme="light"] { color-scheme: light; }\n`;
}

/** Plain CSS: custom properties (light, dark via media query and [data-theme]) and .type-* classes. */
export function buildCss(doc: Doc): string {
  const flat: [string, string][] = [];
  for (const s of FLAT) for (const t of doc[s]?.tokens ?? []) flat.push([varName(s, t.name), String(t.value)]);
  for (const [k, v] of Object.entries(doc.type?.families ?? {})) flat.push([`--font-${k}`, v]);
  const cls = styles(doc).map((s) => `.type-${s.name} { ${typeDecls(s, (f) => `var(--font-${f})`)} }`).join("\n");
  return `/* ${HEADER} */\n:root {\n${decls([...lightPairs(doc), ...flat])}\n  color-scheme: light dark;\n}\n${darkBlocks(doc)}${cls ? "\n" + cls + "\n" : ""}`;
}

/** Tailwind v4 (CSS-first). Import it after `@import "tailwindcss";`. */
export function buildTailwind(doc: Doc): string {
  const strip = (n: string, p: string) => (n.startsWith(p) ? n.slice(p.length) : n);
  const theme: [string, string][] = [...lightPairs(doc)];
  const plain: [string, string][] = [];
  for (const [k, v] of Object.entries(doc.type?.families ?? {})) theme.push([`--font-${k}`, v]);
  for (const t of doc.fontSize?.tokens ?? []) theme.push([`--text-${strip(t.name, "font-")}`, String(t.value)]);
  for (const t of doc.radius?.tokens ?? []) theme.push([`--radius-${strip(t.name, "radius-")}`, String(t.value)]);
  for (const t of doc.shadow?.tokens ?? []) theme.push([`--shadow-${strip(t.name, "shadow-")}`, String(t.value)]);
  for (const t of doc.easing?.tokens ?? []) theme.push([`--ease-${strip(t.name, "ease-")}`, String(t.value)]);
  for (const t of doc.size?.tokens ?? []) theme.push([`--spacing-${strip(t.name, "size-")}`, String(t.value)]);
  for (const t of doc.spacing?.tokens ?? []) plain.push([`--${t.name}`, String(t.value)]);
  for (const t of doc.duration?.tokens ?? []) plain.push([`--${t.name}`, String(t.value)]);
  const utils = styles(doc).map((s) => `@utility type-${s.name} {\n  ${typeDecls(s, (f) => `var(--font-${f})`)}\n}`).join("\n");
  const output = `/* ${HEADER}
 * Tailwind v4. Use after \`@import "tailwindcss";\`
 *   colors   bg-background-primary text-foreground-primary border-border-default ...
 *   radius   rounded-md  | shadow  shadow-sm | easing  ease-standard | font  font-sans
 *   text     text-14 (font size only) and type-<style> for full text styles (type-page-title)
 *   size     h-touch w-xs size-md ... (size-* tokens live in the spacing scale; default p-4 = 16px is untouched)
 *   spacing  4px grid = Tailwind's default unit (space-16 = p-4, space-2 = p-0.5); also --space-N vars
 *   motion   duration-(--duration-fast)
 * Dark mode: [data-theme="dark"] or prefers-color-scheme; use the dark: variant (data-theme based).
 */
@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));

@theme static {
${decls(theme)}
}

:root {
${decls(plain)}
}
${darkBlocks(doc)}${utils ? "\n" + utils + "\n" : ""}`;
  // Keep human meaning adjacent to the declarations, including exported styles.
  const descriptions = new Map<string, string>();
  for (const t of doc.color?.tokens ?? []) if (t.usage) descriptions.set("--color-" + t.name, t.usage);
  const namespaces: Record<string, [string, string]> = {
    fontSize: ["font-", "text-"], radius: ["radius-", "radius-"],
    shadow: ["shadow-", "shadow-"], easing: ["ease-", "ease-"],
    size: ["size-", "spacing-"], spacing: ["", ""], duration: ["", ""],
  };
  for (const [section, [from, to]] of Object.entries(namespaces))
    for (const t of doc[section]?.tokens ?? []) if (t.usage) descriptions.set("--" + to + strip(t.name, from), t.usage);
  const ast = postcss.parse(output);
  const comment = (text: string) => postcss.comment({ text: text.replace(/\*\//g, "* /") });
  ast.walkDecls(/^--/, d => { const text = descriptions.get(d.prop); if (text) d.before(comment(text)); });
  const typeUsage = new Map(styles(doc).map(s => [s.name, s.usage]));
  ast.walkAtRules("utility", rule => { const text = typeUsage.get(rule.params.replace(/^type-/, "")); if (text) rule.before(comment(text)); });
  return ast.toString();
}

export function exportTokens(root: string, kind: string, out?: string): string {
  const doc = loadTokens(root);
  if (!doc && !hasTailwindTokens(root)) return "no design tokens (run `cdesign init`)";
  if (kind !== "css" && kind !== "tailwind") return "usage: cdesign tokens export <css|tailwind> [-o path]";
  if (hasTailwindTokens(root)) {
    const text = readFileSync(tailwindPath(root), "utf8");
    if (kind !== "tailwind") return "Tailwind projects: export tailwind, or compile design/tailwind.css with Tailwind for plain CSS.";
    if (!out) return text;
    mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, text); return `wrote ${out} (tailwind)`;
  }
  const text = kind === "css" ? buildCss(doc!) : buildTailwind(doc!);
  if (!out) return text;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text);
  return `wrote ${out} (${kind})`;
}

// ---------- checks ----------
export function tokenWarnings(root: string): string[] {
  if (hasTailwindTokens(root)) {
    return [...new Set(cssRows(root).filter(r => (r.section === "color" || r.context === "@utility") && !r.usage.trim()).map(r => `token ${r.section}/${r.name} has no usage: add a preceding CSS comment in design/tailwind.css`))];
  }
  const doc = loadTokens(root);
  if (!doc) return [];
  const w: string[] = [];
  for (const r of rows(doc)) if (!r.usage.trim()) w.push(`token ${r.section}/${r.name} has no usage`);
  if (existsSync(cssPath(root)) && readFileSync(cssPath(root), "utf8") !== buildCss(doc)) w.push("design/tokens.css is out of date: run `cdesign tokens build`");
  return w;
}

export function hardcoded(file: string, text: string): string[] {
  const out: string[] = [];
  const hex = [...text.matchAll(/(?<![&\w])#[0-9a-fA-F]{3,8}\b(?![-\w])/g)].map((m) => m[0]).filter((h) => [4, 5, 7, 9].includes(h.length));
  if (hex.length) out.push(`${file}: hardcoded colors ${[...new Set(hex)].slice(0, 5).join(", ")}: use color tokens (var(--color-…))`);
  const px = [...text.matchAll(/(font-size|border-radius)\s*:\s*\d+px/g)].map((m) => m[1]);
  if (px.length) out.push(`${file}: hardcoded ${[...new Set(px)].join(", ")} in px: use font-*/radius-* tokens`);
  return out;
}

export function init(root: string): string {
  const doc: Doc = {
    meta: { note: "Source of truth for design tokens. Edit with `cdesign tokens set`, never by hand." },
    color: { themes: [{ id: "light", name: "Light" }, { id: "dark", name: "Dark" }], tokens: [] },
    type: { families: { sans: '"Inter", system-ui, sans-serif', mono: "ui-monospace, Menlo, monospace" }, groups: [] },
    spacing: { note: "4px grid.", tokens: [] },
    radius: { tokens: [] },
    size: { tokens: [] },
    shadow: { tokens: [] },
    fontSize: { tokens: [] },
    duration: { tokens: [] },
    easing: { tokens: [] },
  };
  save(root, doc);
  writeFileSync(cssPath(root), buildCss(doc));
  return "created design/tokens.json and design/tokens.css";
}

/** Color tokens for the viewer's picker: CSS variable plus light/dark values (from tokens.json or design/tailwind.css). */
export type ColorToken = { name: string; var: string; light: string; dark: string; usage: string };
export function colorTokens(root: string): ColorToken[] {
  if (hasTailwindTokens(root)) {
    const out = new Map<string, ColorToken>();
    for (const r of cssRows(root)) {
      if (r.section !== "color") continue;
      const dark = /dark/.test(r.context ?? "");
      const t = out.get(r.name) ?? { name: r.name, var: `--color-${r.name}`, light: r.value, dark: r.value, usage: r.usage };
      if (dark) t.dark = r.value;
      else if (out.has(r.name)) t.light = r.value;
      t.usage ||= r.usage;
      out.set(r.name, t);
    }
    return [...out.values()];
  }
  return (loadTokens(root)?.color?.tokens ?? []).map((t) => {
    const v = isThemed(t.value) ? t.value : { light: String(t.value), dark: String(t.value) };
    return { name: t.name, var: `--color-${t.name}`, light: v.light, dark: v.dark, usage: t.usage ?? "" };
  });
}

/** Font sizes for the viewer's picker. `cls` is the Tailwind utility (Tailwind projects); `var` the CSS variable. */
export type SizeToken = { name: string; value: string; var: string; cls?: string };
const TW_SIZES: [string, string][] = [["xs", "0.75rem"], ["sm", "0.875rem"], ["base", "1rem"], ["lg", "1.125rem"], ["xl", "1.25rem"], ["2xl", "1.5rem"], ["3xl", "1.875rem"], ["4xl", "2.25rem"], ["5xl", "3rem"], ["6xl", "3.75rem"], ["7xl", "4.5rem"], ["8xl", "6rem"], ["9xl", "8rem"]];
export const TAILWIND_SIZE_NAMES = TW_SIZES.map(([n]) => n);
export function sizeTokens(root: string): SizeToken[] {
  const tw = (n: string, value: string): SizeToken => ({ name: n, value, var: `--text-${n}`, cls: `text-${n}` });
  if (hasTailwindTokens(root)) {
    const seen = new Map<string, SizeToken>();
    for (const r of cssRows(root)) if (r.section === "fontSize" && r.name.startsWith("text-") && !r.name.includes("--") && !seen.has(r.name)) seen.set(r.name, tw(r.name.slice(5), r.value));
    return seen.size ? [...seen.values()] : TW_SIZES.map(([n, v]) => tw(n, v));
  }
  const doc = loadTokens(root), list = doc?.fontSize?.tokens ?? [];
  if (readConfig(root).tailwind) return list.length ? list.map((t) => tw(t.name.replace(/^font-/, ""), String(t.value))) : TW_SIZES.map(([n, v]) => tw(n, v));
  return list.map((t) => ({ name: t.name, value: String(t.value), var: `--${t.name}` }));
}

// ---------- visual token browser: incremental queries, usages, preview & safe edits (#47) ----------
export type TokenRecord = {
  section: string;
  name: string;
  varName: string;
  value: string;
  light?: string;
  dark?: string;
  hasDarkOverride?: boolean;
  type?: { family?: string; fontSize?: string; lineHeight?: string; fontWeight?: string | number; letterSpacing?: string };
  usage: string;
  undocumented: boolean;
  context?: string;
  editable: boolean;
};
export type TokenQueryResult = {
  source: "tailwind" | "json" | "none";
  sourceFile: string | null;
  generatedFile: string | null;
  hash: string | null;
  sections: { name: string; count: number }[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  items: TokenRecord[];
  warnings: string[];
};

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

function tokenRecords(root: string): { source: "tailwind" | "json" | "none"; sourceFile: string | null; generatedFile: string | null; hash: string | null; records: TokenRecord[] } {
  if (hasTailwindTokens(root)) {
    const raw = readFileSync(tailwindPath(root), "utf8");
    const list = cssRows(root);
    const byKey = new Map<string, TokenRecord>();
    for (const r of list) {
      const key = `${r.section}/${r.name}`;
      const isDark = /dark/.test(r.context ?? "");
      const vn = r.section === "color" ? `--color-${r.name}` : r.context === "@utility" ? `.type-${r.name}` : `--${r.name}`;
      const existing = byKey.get(key);
      if (existing) {
        if (r.section === "color") {
          if (isDark) existing.dark = r.value;
          else existing.light = r.value;
          existing.hasDarkOverride = existing.light !== existing.dark;
          existing.value = existing.hasDarkOverride ? `light ${existing.light}  dark ${existing.dark}` : (existing.light ?? r.value);
        }
        if (!existing.usage && r.usage) { existing.usage = r.usage; existing.undocumented = false; }
        continue;
      }
      const rec: TokenRecord = {
        section: r.section,
        name: r.name,
        varName: vn,
        value: r.value,
        usage: r.usage,
        undocumented: !r.usage.trim(),
        context: r.context,
        editable: r.context !== "@utility",
      };
      if (r.section === "color") {
        rec.light = r.value;
        rec.dark = r.value;
        rec.hasDarkOverride = false;
      } else if (r.context === "@utility") {
        const decl = (p: string) => r.value.match(new RegExp(`${p}\\s*:\\s*([^;]+)`))?.[1]?.trim();
        rec.type = { family: decl("font-family"), fontSize: decl("font-size"), lineHeight: decl("line-height"), fontWeight: decl("font-weight"), letterSpacing: decl("letter-spacing") };
      }
      byKey.set(key, rec);
    }
    return { source: "tailwind", sourceFile: "design/tailwind.css", generatedFile: null, hash: sha(raw), records: [...byKey.values()] };
  }
  const doc = loadTokens(root);
  if (!doc) return { source: "none", sourceFile: null, generatedFile: null, hash: null, records: [] };
  const raw = readFileSync(tokensPath(root), "utf8");
  const out: TokenRecord[] = [];
  for (const t of doc.color?.tokens ?? []) {
    const v = isThemed(t.value) ? t.value : { light: String(t.value), dark: String(t.value) };
    out.push({
      section: "color", name: t.name, varName: `--color-${t.name}`, value: fmt(t.value),
      light: v.light, dark: v.dark, hasDarkOverride: v.light !== v.dark,
      usage: t.usage ?? "", undocumented: !(t.usage ?? "").trim(), editable: true,
    });
  }
  for (const s of FLAT) {
    for (const t of doc[s]?.tokens ?? []) {
      out.push({
        section: s, name: t.name, varName: varName(s, t.name), value: fmt(t.value),
        usage: t.usage ?? "", undocumented: !(t.usage ?? "").trim(), editable: true,
      });
    }
  }
  for (const s of styles(doc)) {
    out.push({
      section: "type", name: s.name, varName: `.type-${s.name}`,
      value: `${s.family} ${s.fontSize}/${s.lineHeight} w${s.fontWeight}${s.letterSpacing ? ` ls ${s.letterSpacing}` : ""}`,
      type: { family: doc.type?.families?.[s.family] ?? s.family, fontSize: s.fontSize, lineHeight: s.lineHeight, fontWeight: s.fontWeight, letterSpacing: s.letterSpacing },
      usage: s.usage ?? "", undocumented: !(s.usage ?? "").trim(), editable: false,
    });
  }
  return { source: "json", sourceFile: "design/tokens.json", generatedFile: "design/tokens.css", hash: sha(raw), records: out };
}

/** Targeted, paginated token query so large token files are never sent whole to the viewer. */
export function queryTokens(root: string, opts: { q?: string; section?: string; offset?: number; limit?: number } = {}): TokenQueryResult {
  const { source, sourceFile, generatedFile, hash, records } = tokenRecords(root);
  const terms = (opts.q ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matchedAll = terms.length
    ? records.filter((r) => terms.every((t) => `${r.section} ${r.name} ${r.varName} ${r.value} ${r.usage}`.toLowerCase().includes(t)))
    : records;
  const counts = new Map<string, number>();
  for (const r of matchedAll) counts.set(r.section, (counts.get(r.section) ?? 0) + 1);
  const sections = [...counts.entries()].map(([name, count]) => ({ name, count }));
  const filtered = opts.section ? matchedAll.filter((r) => r.section === opts.section) : matchedAll;
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  const items = filtered.slice(offset, offset + limit);
  const warnings = source === "none" ? [] : tokenWarnings(root);
  return { source, sourceFile, generatedFile, hash, sections, total: filtered.length, offset, limit, hasMore: offset + items.length < filtered.length, items, warnings };
}

export type TokenUsageResult = {
  matches: { file: string; line: number; text: string }[];
  total: number;
  truncated: boolean;
  incomplete: boolean;
  note: string;
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Static usage scan across design/ pages, components and stylesheets; flags dynamic patterns as potentially incomplete. */
export function tokenUsages(root: string, section: string, name: string, max = 50): TokenUsageResult {
  const files = projectFiles(root, join(root, "design")).filter((f) =>
    /\.(tsx|ts|jsx|js|html|css)$/.test(f) && f !== "design/tokens.css" && f !== "design/tailwind.css" && f !== "design/tokens.json"
  );
  const patterns: RegExp[] = [];
  const esc = escapeRe(name);
  if (section === "color") {
    patterns.push(new RegExp(`--color-${esc}(?![\\w-])`));
    patterns.push(new RegExp(`(?<![\\w-])(?:bg|text|border|ring|fill|stroke|outline|divide|decoration|accent|caret|from|via|to)-${esc}(?![\\w-])`));
  } else if (section === "type") {
    patterns.push(new RegExp(`(?<![\\w-])type-${esc}(?![\\w-])`));
    patterns.push(new RegExp(`--${esc}(?![\\w-])`));
  } else if (section === "fontSize") {
    const short = escapeRe(name.replace(/^(?:font|text)-/, ""));
    patterns.push(new RegExp(`--(?:text-${short}|${esc})(?![\\w-])`));
    patterns.push(new RegExp(`(?<![\\w-])text-${short}(?![\\w-])`));
  } else if (section === "radius") {
    const short = escapeRe(name.replace(/^radius-/, ""));
    patterns.push(new RegExp(`--(?:radius-${short}|${esc})(?![\\w-])`));
    patterns.push(new RegExp(`(?<![\\w-])rounded-${short}(?![\\w-])`));
  } else if (section === "spacing" || section === "size") {
    const short = escapeRe(name.replace(/^(?:space|spacing|size)-/, ""));
    patterns.push(new RegExp(`--${esc}(?![\\w-])`));
    patterns.push(new RegExp(`(?<![\\w-])(?:p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|w|h|size|space-x|space-y)-${short}(?![\\w-])`));
  } else {
    patterns.push(new RegExp(`--${esc}(?![\\w-])`));
  }
  const dynamicRe = /`[^`]*(?:--color-|--space-|--radius-|--text-|\b(?:bg|text|border|rounded|type)-)\$\{|\bvar\(\s*["'`][^"'`]*\$\{/;
  const matches: { file: string; line: number; text: string }[] = [];
  let total = 0, dynamicFiles = 0;
  for (const file of files) {
    let text: string;
    try { text = readFileSync(join(root, file), "utf8"); } catch { continue; }
    if (dynamicRe.test(text)) dynamicFiles++;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (patterns.some((re) => re.test(lines[i]))) {
        total++;
        if (matches.length < max) matches.push({ file, line: i + 1, text: lines[i].trim().slice(0, 140) });
      }
    }
  }
  const incomplete = dynamicFiles > 0;
  const note = incomplete
    ? `Static scan only: ${dynamicFiles} file${dynamicFiles === 1 ? "" : "s"} build class or CSS variable names dynamically, so some usages may not appear.`
    : "Static scan across design/ files. Dynamically constructed class or variable names are not detected.";
  return { matches, total, truncated: total > matches.length, incomplete, note };
}

export type TokenEditInput = {
  section: string;
  name: string;
  value?: string;
  light?: string;
  dark?: string;
  usage?: string;
  baseHash?: string;
};
export type TokenEditPreview = {
  ok: true;
  sourceFile: string;
  affectedFiles: string[];
  before: { value: string; light?: string; dark?: string; usage: string };
  after: { value: string; light?: string; dark?: string; usage: string };
  hash: string;
} | { ok: false; code?: string; error: string };

function updateTailwindCss(raw: string, req: TokenEditInput): { ok: true; next: string } | { ok: false; error: string } {
  const ast = postcss.parse(raw);
  const prop = req.section === "color" ? `--color-${req.name}` : `--${req.name}`;
  let matched = 0, darkMatched = 0;
  let firstNode: postcss.Declaration | null = null;
  ast.walkDecls(prop, (d) => {
    const isDark = d.parent?.type === "rule" && /dark/.test(d.parent.selector);
    if (!firstNode && !isDark) firstNode = d;
    if (req.section === "color") {
      if (isDark && req.dark !== undefined) { d.value = req.dark.trim(); darkMatched++; matched++; }
      else if (!isDark && req.light !== undefined) { d.value = req.light.trim(); matched++; }
      else if (!isDark && req.value !== undefined) { d.value = req.value.trim(); matched++; }
    } else if (req.value !== undefined) {
      d.value = req.value.trim();
      matched++;
    }
  });
  if (!matched) return { ok: false, error: `Declaration ${prop} not found in design/tailwind.css` };
  if (req.section === "color" && req.dark !== undefined && !darkMatched && req.dark.trim() !== (req.light ?? req.value ?? "").trim()) {
    return { ok: false, error: `No dark-theme override block found for ${prop} in design/tailwind.css; add one in the stylesheet directly.` };
  }
  if (req.usage !== undefined && firstNode) {
    const clean = req.usage.trim().replace(/\*\//g, "* /");
    const prev = (firstNode as postcss.Declaration).prev();
    if (prev?.type === "comment") {
      if (clean) prev.text = clean;
      else prev.remove();
    } else if (clean) {
      (firstNode as postcss.Declaration).before(postcss.comment({ text: clean }));
    }
  }
  return { ok: true, next: ast.toString() };
}

/** Preview a token edit and its affected files without writing anything to disk. */
export function previewTokenEdit(root: string, req: TokenEditInput): TokenEditPreview {
  const { source, sourceFile, generatedFile, hash, records } = tokenRecords(root);
  if (source === "none" || !sourceFile || !hash) return { ok: false, error: "No design token source found in this project." };
  const rec = records.find((r) => r.section === req.section && r.name === req.name);
  if (!rec) return { ok: false, error: `Token ${req.section}/${req.name} not found.` };
  if (!rec.editable) return { ok: false, error: `Edit ${rec.varName} directly in ${sourceFile}.` };
  if (req.baseHash && req.baseHash !== hash) return { ok: false, code: "conflict", error: `${sourceFile} changed on disk since you loaded it. Refresh tokens before saving.` };
  const nextUsage = req.usage !== undefined ? req.usage.trim() : rec.usage;
  if (req.section === "color") {
    const light = (req.light ?? req.value ?? rec.light ?? "").trim();
    const dark = (req.dark ?? req.value ?? rec.dark ?? light).trim();
    if (!light || !dark) return { ok: false, error: "Color tokens require light and dark values." };
    if (source === "tailwind") {
      const check = updateTailwindCss(readFileSync(tailwindPath(root), "utf8"), { ...req, light, dark, usage: nextUsage });
      if (!check.ok) return { ok: false, error: (check as { error: string }).error };
    }
    return {
      ok: true, sourceFile, affectedFiles: generatedFile ? [sourceFile, generatedFile] : [sourceFile], hash,
      before: { value: rec.value, light: rec.light, dark: rec.dark, usage: rec.usage },
      after: { value: light === dark ? light : `light ${light}  dark ${dark}`, light, dark, usage: nextUsage },
    };
  }
  const value = (req.value ?? rec.value).trim();
  if (!value) return { ok: false, error: "Token value cannot be empty." };
  if (source === "tailwind") {
    const check = updateTailwindCss(readFileSync(tailwindPath(root), "utf8"), { ...req, value, usage: nextUsage });
    if (!check.ok) return { ok: false, error: (check as { error: string }).error };
  }
  return {
    ok: true, sourceFile, affectedFiles: generatedFile ? [sourceFile, generatedFile] : [sourceFile], hash,
    before: { value: rec.value, usage: rec.usage },
    after: { value, usage: nextUsage },
  };
}

/** Apply a confirmed token edit, delegating legacy JSON writes to `set()` and guarding against external changes. */
export function applyTokenEdit(root: string, req: TokenEditInput): { ok: true; message: string; hash: string; affectedFiles: string[] } | { ok: false; code?: string; error: string } {
  const pre = previewTokenEdit(root, req);
  if (!pre.ok) return pre as { ok: false; code?: string; error: string };
  if (hasTailwindTokens(root)) {
    const res = updateTailwindCss(readFileSync(tailwindPath(root), "utf8"), req);
    if (!res.ok) return { ok: false, error: (res as { error: string }).error };
    writeFileSync(tailwindPath(root), res.next);
    return { ok: true, message: `Updated ${req.section}/${req.name} in design/tailwind.css`, hash: sha(res.next), affectedFiles: pre.affectedFiles };
  }
  const flags: Record<string, string> = {};
  if (req.section === "color") {
    if (pre.after.light) flags.light = pre.after.light;
    if (pre.after.dark) flags.dark = pre.after.dark;
  } else {
    flags.value = pre.after.value;
  }
  if (req.usage !== undefined && req.usage.trim()) flags.usage = req.usage.trim();
  const msg = set(root, `${req.section}/${req.name}`, flags);
  if (!msg.startsWith("saved ")) return { ok: false, error: msg };
  return { ok: true, message: msg, hash: sha(readFileSync(tokensPath(root), "utf8")), affectedFiles: pre.affectedFiles };
}
