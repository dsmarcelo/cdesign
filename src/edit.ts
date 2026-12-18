// Direct style edits from the viewer's Select panel: rewrite one element's classes (Tailwind) or inline style in its source file.
// Elements are addressed like everywhere else: file + data-cd-id ("line:col" of the start tag in that file).
import ts from "typescript";
import postcss from "postcss";
import { parse, parseFragment } from "parse5";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readConfig } from "./project";
import { insideProject } from "./modes";
import { TAILWIND_SIZE_NAMES, sizeTokens } from "./tokens";

export type Prop = "color" | "background-color" | "border-color" | "font-size" | "font-weight" | "padding" | "margin" | "border-radius" | "opacity";
/** `token`: a color, font-size, spacing or radius token name; `value`: the raw CSS value (used when there is no token). */
export type Change = { prop: Prop; token?: string; value: string };
export type Scope = "element" | "instance";
type Target = { file: string; id: string };
type Result = { ok: boolean; text?: string; edits?: SourceEdit[]; reason?: string };
type N = any;

export const PROPS: Prop[] = ["color", "background-color", "border-color", "font-size", "font-weight", "padding", "margin", "border-radius", "opacity"];
const CAMEL: Record<Prop, string> = {
  color: "color",
  "background-color": "backgroundColor",
  "border-color": "borderColor",
  "font-size": "fontSize",
  "font-weight": "fontWeight",
  padding: "padding",
  margin: "margin",
  "border-radius": "borderRadius",
  opacity: "opacity",
};
const WEIGHTS: Record<string, string> = { "100": "thin", "200": "extralight", "300": "light", "400": "normal", "500": "medium", "600": "semibold", "700": "bold", "800": "extrabold", "900": "black" };
const fail = (reason: string): Result => ({ ok: false, reason });
const parseUse = (use: string): Target | null => { const m = use.match(/^(.*):(\d+:\d+)$/); return m ? { file: m[1], id: m[2] } : null; };
export const fileHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

// ---------- Tailwind classes ----------
/** Which edited property a utility class sets (plain utilities only: variants like hover:/dark:/md: are left alone). */
export function classGroup(cls: string, sizeNames: Set<string>): Prop | null {
  if (cls.includes(":")) return null;
  const c = cls.replace(/^!|!$/g, "");
  let m: RegExpMatchArray | null;
  if ((m = c.match(/^text-(.+)$/))) {
    const v = m[1].split("/")[0];
    if (/^(left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip)$/.test(v)) return null;
    if (sizeNames.has(v) || /^\[(length:|[\d.]|calc\(|clamp\(|min\(|max\()/.test(v) || /^\(length:/.test(v)) return "font-size";
    return "color";
  }
  if ((m = c.match(/^bg-(.+)$/))) {
    if (/^(none|fixed|local|scroll|cover|contain|auto|repeat|repeat-.*|no-repeat|space|round|center|top|bottom|left|right|(top|bottom|left|right)-.*|clip-.*|origin-.*|blend-.*|gradient-.*|linear-.*|radial.*|conic.*|size-.*|position-.*|\[url.*|\[image:.*|\(image:.*)$/.test(m[1])) return null;
    return "background-color";
  }
  if ((m = c.match(/^border-(.+)$/))) {
    if (/^(x|y|t|r|b|l|s|e|bs|be)(-|$)/.test(m[1]) || /^(\d+|\[[\d.].*|\(length:.*|\[length:.*|solid|dashed|dotted|double|hidden|none|collapse|separate|spacing.*)$/.test(m[1])) return null;
    return "border-color";
  }
  if (/^font-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black|\[\d+\])$/.test(c)) return "font-weight";
  if (/^p(?:[xytrblse])?-(?:\d+(?:\.\d+)?|px|\[.+\])$/.test(c)) return "padding";
  if (/^-?m(?:[xytrblse])?-(?:\d+(?:\.\d+)?|px|auto|\[.+\])$/.test(c)) return "margin";
  if (/^rounded(?:-(?:none|xs|sm|md|lg|xl|2xl|3xl|4xl|full|\[.+\]))?$/.test(c)) return "border-radius";
  if (/^opacity-(?:\d+|\[[\d.]+\])$/.test(c)) return "opacity";
  return null;
}
const arbitrary = (v: string) => `[${v.trim().replace(/\s+/g, "_")}]`;
function utility(ch: Change, important: boolean): string {
  let c: string;
  if (ch.prop === "font-weight") c = WEIGHTS[ch.value] ? `font-${WEIGHTS[ch.value]}` : `font-${arbitrary(ch.value)}`;
  else if (ch.prop === "font-size") c = `text-${ch.token ?? arbitrary(ch.value)}`;
  else if (ch.prop === "padding") c = `p-${ch.token ?? arbitrary(ch.value)}`;
  else if (ch.prop === "margin") c = `m-${ch.token ?? arbitrary(ch.value)}`;
  else if (ch.prop === "border-radius") c = ch.token ? `rounded-${ch.token}` : ch.value === "0px" ? "rounded-none" : `rounded-${arbitrary(ch.value)}`;
  else if (ch.prop === "opacity") {
    const n = Number(ch.value), pct = Math.round(n * 100);
    c = Number.isFinite(n) && n >= 0 && n <= 1 && Math.abs(n * 100 - pct) < 1e-6 && pct % 5 === 0 ? `opacity-${pct}` : `opacity-${arbitrary(ch.value)}`;
  }
  else c = `${{ color: "text", "background-color": "bg", "border-color": "border" }[ch.prop]}-${ch.token ?? arbitrary(ch.value)}`;
  return important ? c + "!" : c;
}
/** Drop the classes these changes replace; returns the remaining list. */
const strip = (list: string, props: Set<Prop>, sizes: Set<string>) => list.split(/\s+/).filter((c) => c && !props.has(classGroup(c, sizes)!));
const conflicts = (list: string, props: Set<Prop>, sizes: Set<string>) => list.split(/\s+/).some((c) => c && props.has(classGroup(c, sizes)!));

// ---------- inline style ----------
const cssValue = (ch: Change) => (ch.token ? (ch.prop === "font-size" ? ch.token : ch.prop === "color" || ch.prop === "background-color" || ch.prop === "border-color" ? `var(--color-${ch.token})` : `var(--${ch.token})`) : ch.value);
function editStyleText(style: string, changes: Change[]): string {
  const root = postcss.parse(style);
  for (const ch of changes) {
    const v = cssValue(ch);
    let found = false;
    root.walkDecls(ch.prop, (d) => { if (!found) { d.value = v; found = true; } else d.remove(); });
    if (!found) root.append({ prop: ch.prop, value: v });
  }
  root.raws.semicolon = true;
  return root.toString().replace(/\s*\n\s*/g, " ").trim();
}

type Ctx = { tailwind: boolean; sizes: Set<string>; important: boolean; fontVars: Map<string, string> };
const resolveChange = (ch: Change, ctx: Ctx): Change => (ch.prop === "font-size" && ch.token && !ctx.tailwind ? { ...ch, token: `var(${ctx.fontVars.get(ch.token) ?? `--${ch.token}`})` } : ch);

// ---------- TSX ----------
const sf = (text: string, file: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function jsxAt(src: ts.SourceFile, id: string): ts.JsxOpeningElement | ts.JsxSelfClosingElement | undefined {
  let found: ts.JsxOpeningElement | ts.JsxSelfClosingElement | undefined;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const p = src.getLineAndCharacterOfPosition(n.getStart(src));
      if (`${p.line + 1}:${p.character + 1}` === id) { found = n; return; }
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return found;
}
const jsxAttr = (el: ts.JsxOpeningElement | ts.JsxSelfClosingElement, name: string) =>
  el.attributes.properties.find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === name);
type SourceEdit = { start: number; end: number; text: string };
const applyEdits = (text: string, edits: SourceEdit[]) => edits.sort((a, b) => b.start - a.start).reduce((t, e) => t.slice(0, e.start) + e.text + t.slice(e.end), text);

function tsxClassEdits(src: ts.SourceFile, el: ts.JsxOpeningElement | ts.JsxSelfClosingElement, changes: Change[], ctx: Ctx): SourceEdit[] | string {
  const props = new Set(changes.map((c) => c.prop)), add = changes.map((c) => utility(c, ctx.important));
  const attr = jsxAttr(el, "className");
  const quote = (s: string) => JSON.stringify(s);
  if (!attr) return [{ start: el.attributes.end, end: el.attributes.end, text: ` className=${quote(add.join(" "))}` }];
  let init: ts.Node | undefined = attr.initializer;
  if (init && ts.isJsxExpression(init)) init = init.expression;
  if (!init) return "className has no value";
  const literal = (n: ts.Node) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
  if (literal(init)) {
    const lit = init as ts.StringLiteral;
    const next = [...strip(lit.text, props, ctx.sizes), ...add].join(" ");
    return [{ start: lit.getStart(src), end: lit.end, text: ts.isNoSubstitutionTemplateLiteral(lit) ? "`" + next + "`" : quote(next) }];
  }
  if (ts.isTemplateExpression(init)) {
    const edits: SourceEdit[] = [];
    const parts: ts.Node[] = [init.head, ...init.templateSpans.map((s) => s.literal)];
    parts.forEach((p, i) => {
      const raw = (p as ts.TemplateLiteralLikeNode).rawText ?? "";
      if (!conflicts(raw, props, ctx.sizes) && i) return;
      const lead = raw.match(/^\s*/)![0], trail = raw.match(/\s*$/)![0];
      let body = strip(raw, props, ctx.sizes);
      if (!i) body = [...body, ...add];
      const text = body.length ? lead + body.join(" ") + (trail || (!i && init!.templateSpans.length ? " " : "")) : lead || trail;
      const start = p.getStart(src) + 1, end = p.end - (p.kind === ts.SyntaxKind.TemplateTail ? 1 : 2); // inside ` / } and ${ / `
      edits.push({ start, end, text });
    });
    return edits;
  }
  if (ts.isCallExpression(init)) {
    // cn("...", cond && "...", className): edit the plain string arguments
    const lits = init.arguments.filter((a) => literal(a)) as (ts.StringLiteral | ts.NoSubstitutionTemplateLiteral)[];
    const others = init.arguments.filter((a) => !literal(a)).map((a) => a.getText(src)).join(" ");
    if (others && conflicts(others.replace(/[^\w\s:/[\]#.!-]/g, " "), props, ctx.sizes) && !ctx.important) return "className sets these styles conditionally in code";
    if (!lits.length) return [{ start: init.arguments.pos, end: init.arguments.pos, text: quote(add.join(" ")) + (init.arguments.length ? ", " : "") }];
    const edits: SourceEdit[] = [];
    lits.forEach((l, i) => {
      const keep = strip(l.text, props, ctx.sizes), body = i ? keep : [...keep, ...add];
      if (i && !conflicts(l.text, props, ctx.sizes)) return;
      edits.push({ start: l.getStart(src), end: l.end, text: ts.isNoSubstitutionTemplateLiteral(l) ? "`" + body.join(" ") + "`" : quote(body.join(" ")) });
    });
    return edits;
  }
  return "className is computed in code";
}

function tsxStyleEdits(src: ts.SourceFile, el: ts.JsxOpeningElement | ts.JsxSelfClosingElement, changes: Change[]): SourceEdit[] | string {
  const pairs = changes.map((c) => `${CAMEL[c.prop]}: ${JSON.stringify(cssValue(c))}`);
  const attr = jsxAttr(el, "style");
  if (!attr) return [{ start: el.attributes.end, end: el.attributes.end, text: ` style={{ ${pairs.join(", ")} }}` }];
  const init = attr.initializer && ts.isJsxExpression(attr.initializer) ? attr.initializer.expression : undefined;
  if (!init || !ts.isObjectLiteralExpression(init)) return "style is computed in code";
  const edits: SourceEdit[] = [], append: string[] = [];
  changes.forEach((c, i) => {
    const p = init.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && [CAMEL[c.prop], c.prop].includes(p.name.text));
    if (p) edits.push({ start: p.initializer.getStart(src), end: p.initializer.end, text: JSON.stringify(cssValue(c)) });
    else append.push(pairs[i]);
  });
  if (append.length) {
    const last = init.properties[init.properties.length - 1];
    edits.push(last ? { start: last.end, end: last.end, text: ", " + append.join(", ") } : { start: init.getStart(src) + 1, end: init.end - 1, text: ` ${append.join(", ")} ` });
  }
  return edits;
}

function editTsx(text: string, file: string, id: string, changes: Change[], ctx: Ctx): Result {
  const src = sf(text, file), el = jsxAt(src, id);
  if (!el) return fail(`element ${id} not found in ${file}`);
  const edits = ctx.tailwind ? tsxClassEdits(src, el, changes, ctx) : tsxStyleEdits(src, el, changes);
  if (typeof edits === "string") return fail(edits);
  const out = applyEdits(text, edits);
  if ((sf(out, file) as any).parseDiagnostics?.length) return fail("the edit would break the file");
  return { ok: true, text: out, edits };
}

// ---------- HTML ----------
// The renderer parses `<c-x />` as `<c-x></c-x>`; edit that normalized text but map offsets back to the original.
function normalizeMapped(s: string) {
  const shifts: { at: number; delta: number }[] = [];
  let out = "", last = 0;
  for (const m of s.matchAll(/<(c-[\w-]+)([^<>]*?)\s*\/>/g)) {
    const rep = `<${m[1]}${m[2]}></${m[1]}>`;
    out += s.slice(last, m.index) + rep;
    last = m.index! + m[0].length;
    shifts.push({ at: out.length, delta: rep.length - m[0].length });
  }
  out += s.slice(last);
  return { text: out, toOriginal: (o: number) => o - shifts.filter((x) => x.at <= o).reduce((a, x) => a + x.delta, 0) };
}
const isDoc = (s: string) => /<!doctype|<html[\s>]/i.test(s);
function htmlAt(norm: string, id: string): { el: N; top: boolean } | null {
  const tree: N = isDoc(norm) ? parse(norm, { sourceCodeLocationInfo: true }) : parseFragment(norm, { sourceCodeLocationInfo: true });
  let hit: { el: N; top: boolean } | null = null;
  const walk = (n: N) => {
    const l = n.sourceCodeLocation;
    if (!hit && n.tagName && l?.startTag && `${l.startLine}:${l.startCol}` === id) hit = { el: n, top: n.parentNode === tree };
    for (const c of n.childNodes ?? []) if (!hit) walk(c);
  };
  walk(tree);
  return hit;
}
const escAttr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
function editHtml(text: string, id: string, changes: Change[], ctx: Ctx): Result {
  const { text: norm, toOriginal } = normalizeMapped(text);
  const hit = htmlAt(norm, id);
  if (!hit) return fail(`element ${id} not found`);
  const { el } = hit, loc = el.sourceCodeLocation;
  const name = ctx.tailwind ? "class" : "style";
  const cur: string | undefined = el.attrs.find((a: N) => a.name === name)?.value;
  let next: string;
  if (ctx.tailwind) next = [...strip(cur ?? "", new Set(changes.map((c) => c.prop)), ctx.sizes), ...changes.map((c) => utility(c, ctx.important))].join(" ");
  else {
    try { next = editStyleText(cur ?? "", changes); } catch { return fail("the style attribute could not be parsed"); }
  }
  const at = loc.startTag.attrs?.[name];
  const edit: SourceEdit = at ? { start: toOriginal(at.startOffset), end: toOriginal(at.endOffset), text: `${name}="${escAttr(next)}"` }
    : (() => { // before the closing > (or />) of the start tag, after the last attribute
      let o = loc.startTag.endOffset - 1;
      if (norm[o - 1] === "/") o--;
      while (/\s/.test(norm[o - 1])) o--;
      return { start: toOriginal(o), end: toOriginal(o), text: ` ${name}="${escAttr(next)}"` };
    })();
  return { ok: true, text: applyEdits(text, [edit]), edits: [edit] };
}

// ---------- scopes ----------
function context(root: string, important: boolean): Ctx {
  const sizes = sizeTokens(root);
  return { tailwind: readConfig(root).tailwind, important, sizes: new Set([...TAILWIND_SIZE_NAMES, ...sizes.map((s) => s.name)]), fontVars: new Map(sizes.map((s) => [s.name, s.var])) };
}
const read = (root: string, file: string) => {
  if (!/\.(tsx|html)$/.test(file) || !insideProject(root, file)) throw new Error(`cannot edit ${file}`);
  return readFileSync(resolve(root, file), "utf8");
};
const componentName = (file: string) => file.split("/").pop()!.replace(/\.(tsx|html)$/, "");
const posOf = (id: string) => id.split(":").map(Number) as [number, number];
const before = (a: string, b: string) => { const [x, y] = posOf(a), [u, v] = posOf(b); return x < u || (x === u && y < v); };

/** Does the instance tag's class/style reach the picked element? (it must be the component's root and pass className/style through) */
function forwards(el: Target, tailwind: boolean, readSource: (file: string) => string): string | null {
  const text = readSource(el.file);
  if (el.file.endsWith(".tsx")) {
    const src = sf(text, el.file), node = jsxAt(src, el.id);
    if (!node) return "element not found";
    const name = tailwind ? "className" : "style";
    const spread = node.attributes.properties.some((a) => ts.isJsxSpreadAttribute(a));
    const attr = jsxAttr(node, name)?.initializer?.getText(src) ?? "";
    if (spread || new RegExp(`\\b${name}\\b`).test(attr)) return null;
    return `${componentName(el.file)} doesn't pass ${name} through to this element`;
  }
  const { text: norm } = normalizeMapped(text), hit = htmlAt(norm, el.id);
  if (!hit) return "element not found";
  const name = tailwind ? "class" : "style", own = hit.el.attrs.find((a: N) => a.name === name)?.value ?? "";
  if (own.includes(`{{${name}`) || (hit.top && !text.includes(`{{${name}`))) return null;
  return `only the component's outer element takes a ${name} from the instance`;
}

/** Properties explicitly set on this element in source (`className`/`class` or inline `style`). */
function explicitProps(t: Target, ctx: Ctx, readSource: (file: string) => string): Prop[] {
  let text: string;
  try { text = readSource(t.file); } catch { return []; }
  const found = new Set<Prop>();
  const addClasses = (list: string) => {
    for (const c of list.split(/\s+/)) {
      const g = c && classGroup(c, ctx.sizes);
      if (g) found.add(g);
    }
  };
  if (t.file.endsWith(".tsx")) {
    const src = sf(text, t.file), node = jsxAt(src, t.id);
    if (!node) return [];
    const cls = jsxAttr(node, "className")?.initializer;
    const expr = cls && ts.isJsxExpression(cls) ? cls.expression : cls;
    if (expr) {
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) addClasses(expr.text);
      else if (ts.isTemplateExpression(expr)) {
        addClasses(expr.head.rawText ?? "");
        for (const sp of expr.templateSpans) addClasses(sp.literal.rawText ?? "");
      } else if (ts.isCallExpression(expr)) {
        for (const a of expr.arguments) if (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) addClasses(a.text);
      }
    }
    const st = jsxAttr(node, "style")?.initializer;
    const stExpr = st && ts.isJsxExpression(st) ? st.expression : undefined;
    if (stExpr && ts.isObjectLiteralExpression(stExpr)) {
      for (const p of stExpr.properties) {
        if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
          const nm = p.name.text;
          const hit = PROPS.find((k) => CAMEL[k] === nm || k === nm);
          if (hit) found.add(hit);
        }
      }
    }
    return [...found];
  }
  const { text: norm } = normalizeMapped(text), hit = htmlAt(norm, t.id);
  if (!hit) return [];
  const cls = hit.el.attrs.find((a: N) => a.name === "class")?.value;
  if (cls) addClasses(cls);
  const st = hit.el.attrs.find((a: N) => a.name === "style")?.value;
  if (st) {
    try {
      postcss.parse(st).walkDecls((d) => {
        const p = d.prop.toLowerCase() as Prop;
        if (PROPS.includes(p)) found.add(p);
      });
    } catch {}
  }
  return [...found];
}

export type EditInfo = {
  element: { ok: boolean; reason?: string; file: string; hash?: string; explicit?: Prop[] };
  /** set when the element belongs to a shared component */
  instance: { ok: boolean; reason?: string; file: string; where: string; component: string; hash?: string; explicit?: Prop[] } | null;
};
export function editInfo(root: string, file: string, id: string, uses: string[] = [], readSource = (f: string) => read(root, f)): EditInfo {
  const ctx = context(root, false);
  const probe = (t: Target, important: boolean) => plan(t, [{ prop: "color", value: "#000" }], { ...ctx, important }, readSource);
  const hashOf = (f: string) => { try { return fileHash(readSource(f)); } catch { return undefined; } };
  const el = probe({ file, id }, false);
  const info: EditInfo = {
    element: { ok: el.ok, reason: el.ok ? undefined : el.reason, file, hash: hashOf(file), explicit: explicitProps({ file, id }, ctx, readSource) },
    instance: null,
  };
  const use = uses[0] ? parseUse(uses[0]) : null;
  if (!use) return info;
  // content passed into a component from the same file (children/slots) is not shared
  if (use.file === file && !before(id, use.id)) {
    const text = readSource(file);
    if (file.endsWith(".tsx")) {
      const src = sf(text, file), tag = jsxAt(src, use.id);
      const elStart = jsxAt(src, id)?.getStart(src) ?? -1, parent = tag && ts.isJsxOpeningElement(tag) ? tag.parent : tag;
      if (parent && elStart > parent.getStart(src) && elStart < parent.end) return info;
    } else return info;
  }
  const reason = forwards({ file, id }, ctx.tailwind, readSource) ?? (() => { const r = probe(use, true); return r.ok ? null : r.reason; })();
  info.instance = {
    ok: !reason,
    reason: reason ?? undefined,
    file: use.file,
    where: `${use.file}:${use.id.split(":")[0]}`,
    component: componentName(file),
    hash: hashOf(use.file),
    explicit: explicitProps(use, ctx, readSource),
  };
  return info;
}

function plan(t: Target, changes: Change[], ctx: Ctx, readSource: (file: string) => string): Result {
  let text: string;
  try { text = readSource(t.file); } catch (e) { return fail(String((e as Error).message)); }
  return planText(text, t, changes, ctx);
}

function planText(text: string, t: Target, changes: Change[], ctx: Ctx): Result {
  const resolved = changes.filter((c) => PROPS.includes(c.prop)).map((c) => resolveChange(c, ctx));
  return t.file.endsWith(".tsx") ? editTsx(text, t.file, t.id, resolved, ctx) : editHtml(text, t.id, resolved, ctx);
}

export type EditRequest = { file: string; cdId: string; uses?: string[]; scope?: Scope; changes: Change[] };

function sourceTarget(root: string, req: EditRequest, readSource: (file: string) => string) {
  if (req.scope !== "instance") return { file: req.file, id: req.cdId };
  const info = editInfo(root, req.file, req.cdId, req.uses, readSource);
  if (!info.instance?.ok) throw new Error(info.instance?.reason ?? "This element has no independently editable call site.");
  return parseUse(req.uses![0])!;
}

/** Merge changes by source tag, then generate all replacements against their original offsets. */
export function planEdits(root: string, requests: EditRequest[], source = (file: string) => read(root, file)): { file: string; before: string; after: string }[] {
  const texts = new Map<string, string>();
  const readSource = (file: string) => {
    if (!texts.has(file)) texts.set(file, source(file));
    return texts.get(file)!;
  };
  const byFile = new Map<string, Map<string, EditRequest>>();
  for (const req of requests) {
    const target = sourceTarget(root, req, readSource);
    if (!byFile.has(target.file)) byFile.set(target.file, new Map());
    const group = byFile.get(target.file)!;
    const old = group.get(target.id);
    const changes = new Map(old?.changes.map((c) => [c.prop, c]));
    for (const change of req.changes) {
      const other = changes.get(change.prop);
      if (other && (other.value !== change.value || other.token !== change.token))
        throw new Error(`Accepted changes disagree on ${target.file}:${target.id} (${change.prop}).`);
      changes.set(change.prop, change);
    }
    group.set(target.id, { file: target.file, cdId: target.id, scope: old?.scope === "instance" ? old.scope : req.scope, changes: [...changes.values()] });
  }
  const plans = [];
  for (const [file, group] of byFile) {
    const before = readSource(file);
    const edits: SourceEdit[] = [];
    for (const [id, req] of group) {
      const planned = planText(before, { file, id }, req.changes, context(root, req.scope === "instance"));
      if (!planned.ok || !planned.edits) throw new Error(planned.reason ?? "The change could not be planned");
      edits.push(...planned.edits);
    }
    edits.sort((a, b) => a.start - b.start || a.end - b.end);
    if (edits.some((edit, i) => i > 0 && (edit.start < edits[i - 1].end || edit.start === edits[i - 1].start)))
      throw new Error(`Accepted edits overlap in ${file}.`);
    const after = applyEdits(before, edits);
    if (file.endsWith(".tsx") && (sf(after, file) as any).parseDiagnostics?.length) throw new Error(`Combined edits would break ${file}.`);
    plans.push({ file, before, after });
  }
  return plans;
}

export type Applied = { ok: true; file: string; before: string; after: string; hash: string } | { ok: false; code?: string; reason: string };
export function applyEdit(root: string, req: { file: string; cdId: string; uses?: string[]; scope?: Scope; changes: Change[]; baseHash?: string }): Applied {
  if (!req.changes?.length) return { ok: false, reason: "nothing to change" };
  let target: Target = { file: req.file, id: req.cdId }, important = false;
  if (req.scope === "instance") {
    const info = editInfo(root, req.file, req.cdId, req.uses);
    if (!info.instance) return { ok: false, reason: "this element is not inside a component instance" };
    if (!info.instance.ok) return { ok: false, reason: info.instance.reason! };
    target = parseUse(req.uses![0])!;
    important = true; // the instance's classes must beat the component's own ones
  }
  const ctx = context(root, important);
  const r = plan(target, req.changes, ctx, (file) => read(root, file));
  if (!r.ok) return { ok: false, reason: r.reason! };
  const path = resolve(root, target.file), prev = readFileSync(path, "utf8");
  if (req.baseHash && fileHash(prev) !== req.baseHash) {
    return { ok: false, code: "conflict", reason: `${target.file} changed since you selected this element. Re-select it to avoid overwriting external edits.` };
  }
  if (prev !== r.text) writeFileSync(path, r.text!);
  return { ok: true, file: target.file, before: prev, after: r.text!, hash: fileHash(r.text!) };
}
