import ts from "typescript";
import postcss from "postcss";

/**
 * Generated preview code is model output. It may run in cdesign's isolated capture browser, but it must
 * never make the daemon's own compilers load or execute anything: no stylesheet-selected modules
 * (Tailwind `@plugin`/`@config`), no stylesheet imports, and no bundler macros. Every refusal starts with
 * this marker, so the review reports a fixed category instead of compiler output.
 */
export const GENERATED_BLOCKED = "Generated previews cannot load this:";

/** At-rules that cannot select a file or module. Anything else in a generated stylesheet is refused. */
const SAFE_AT_RULES = new Set(["media", "supports", "container", "layer", "keyframes", "-webkit-keyframes", "font-face",
  "font-feature-values", "font-palette-values", "property", "page", "counter-style", "starting-style", "scope", "charset",
  "apply", "theme", "utility", "variant", "custom-variant"]);

export function blocked(what: string) {
  return new Error(`${GENERATED_BLOCKED} ${what}`);
}

/**
 * Checks stylesheet text that will reach the Tailwind compiler for a generated preview. Both the parsed
 * at-rules and every raw `@name` must be on the allowlist, so escapes or parser differences fail closed.
 */
export function assertGeneratedCss(css: string) {
  let root: postcss.Root;
  try { root = postcss.parse(css); }
  catch { throw blocked("a stylesheet that does not parse."); }
  root.walkAtRules((rule) => {
    if (!SAFE_AT_RULES.has(rule.name.toLowerCase())) throw blocked(`the stylesheet rule @${rule.name.slice(0, 40)}.`);
  });
  for (const [, name] of css.matchAll(/@([^\s;{}()"'@,:]*)/g))
    if (!SAFE_AT_RULES.has(name.toLowerCase())) throw blocked(`the stylesheet rule @${name.slice(0, 40)}.`);
}

/** Refuses import attributes (`with { type: "macro" }` runs code inside the bundler) in a generated script module. */
export function assertGeneratedScript(file: string, source: string) {
  if (/\b(?:with|assert)\s*\{/.test(source) && /\bmacro\b/.test(source)) throw blocked(`a bundler macro in ${file}.`);
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".ts") || file.endsWith(".mts") || file.endsWith(".cts") ? ts.ScriptKind.TS : ts.ScriptKind.JSX;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, kind);
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.attributes)
      throw blocked(`import attributes in ${file}.`);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 1)
      throw blocked(`import options in ${file}.`);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
