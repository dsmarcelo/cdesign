import ts from "typescript";
import { readFileSync } from "node:fs";
import { dirname, resolve, relative, sep } from "node:path";

const CACHE_LIMIT = 500;
type CacheEntry<T> = { source: string; value: T };

function lruGet<T>(cache: Map<string, CacheEntry<T>>, key: string, source: string): T | undefined {
  const entry = cache.get(key);
  if (!entry || entry.source !== source) return undefined;
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function lruSet<T>(cache: Map<string, CacheEntry<T>>, key: string, source: string, value: T): T {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { source, value });
  return value;
}

const cacheKey = (file: string, source: string) => `${file}\0${source.length}\0${Bun.hash(source)}`;
const parsedCache = new Map<string, CacheEntry<ts.SourceFile>>();
const analyzeCache = new Map<string, CacheEntry<TsxAnalysis>>();
const instrumentCache = new Map<string, CacheEntry<string>>();

/** Content-verified SourceFile cache shared across instrumentation, catalog analysis, and comment snippets. */
const sourceFile = (source: string, file = "source.tsx"): ts.SourceFile => {
  const key = cacheKey(file, source);
  const hit = lruGet(parsedCache, key, source);
  if (hit) return hit;
  return lruSet(parsedCache, key, source, ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
};

export function jsxSnippets(source: string, ids: ReadonlySet<string>, max = 600, file = "source.tsx"): Map<string, string> {
  const out = new Map<string, string>();
  if (!ids.size) return out;
  const sf = sourceFile(source, file);
  const visit = (node: ts.Node) => {
    if (out.size >= ids.size) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      const loc = `${pos.line + 1}:${pos.character + 1}`;
      if (ids.has(loc) && !out.has(loc)) {
        const result = source.slice(node.getStart(sf), node.end);
        out.set(loc, result.length > max ? result.slice(0, max) + "…" : result);
      }
    }
    if (out.size < ids.size) ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export function jsxSnippet(source: string, id: string, max = 600, file = "source.tsx"): string {
  return jsxSnippets(source, new Set([id]), max, file).get(id) ?? "";
}

function tsxInfoFromAst(sf: ts.SourceFile, source: string) {
  const imports: { name: string; from: string }[] = [], props: string[] = [], defaults: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const c = node.importClause, from = node.moduleSpecifier.text;
      if (c?.name) imports.push({ name: c.name.text, from });
      if (c?.namedBindings && ts.isNamedImports(c.namedBindings))
        for (const e of c.namedBindings.elements) imports.push({ name: e.name.text, from });
    }
    if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && /Props$/.test(node.name.text)) props.push(node.getText(sf));
    if (ts.isBindingElement(node) && node.initializer) defaults.push(node.getText(sf));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const preview = sf.statements.some(node => {
    if (ts.isExportDeclaration(node)) return !node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)
      && node.exportClause.elements.some(e => !e.isTypeOnly && e.name.text === "Preview");
    if (!ts.canHaveModifiers(node)) return false;
    const modifiers = ts.getModifiers(node);
    if (!modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) || modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword || m.kind === ts.SyntaxKind.DeclareKeyword)) return false;
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) return node.name?.text === "Preview";
    return ts.isVariableStatement(node) && node.declarationList.declarations.some(d => ts.isIdentifier(d.name) && d.name.text === "Preview");
  });
  return { header: source.match(/^\s*(\/\*\*[\s\S]*?\*\/)/)?.[1] ?? "", imports, props, defaults, preview };
}

export type PropField = {
  name: string;
  type: string;
  optional: boolean;
  kind: "boolean" | "enum" | "text" | "unsupported";
  options?: string[];
  defaultValue?: string | boolean;
  reason?: string;
};

/** Classifies a TypeScript prop type into an interactive control or an explanation of why it is source-only. */
function classifyPropType(node: ts.TypeNode | undefined, sf: ts.SourceFile): Pick<PropField, "kind" | "options" | "reason"> {
  if (!node) return { kind: "unsupported", reason: "Untyped prop — edit in source." };
  // Strip `| undefined` so optional-style unions still map to their control.
  let t: ts.TypeNode = node;
  if (ts.isParenthesizedTypeNode(t)) t = t.type;
  if (ts.isUnionTypeNode(t)) {
    const members = t.types.filter((m) => m.kind !== ts.SyntaxKind.UndefinedKeyword && !(ts.isLiteralTypeNode(m) && m.literal.kind === ts.SyntaxKind.NullKeyword));
    if (members.length === 1) t = members[0];
    else if (members.length > 1 && members.every((m) => ts.isLiteralTypeNode(m) && ts.isStringLiteral(m.literal))) {
      return { kind: "enum", options: members.map((m) => ((m as ts.LiteralTypeNode).literal as ts.StringLiteral).text) };
    } else if (members.length > 1 && members.every((m) => ts.isLiteralTypeNode(m) && (m.literal.kind === ts.SyntaxKind.TrueKeyword || m.literal.kind === ts.SyntaxKind.FalseKeyword))) {
      return { kind: "boolean" };
    } else {
      return { kind: "unsupported", reason: `Complex union (${t.getText(sf)}) — edit in source.` };
    }
  }
  if (t.kind === ts.SyntaxKind.BooleanKeyword) return { kind: "boolean" };
  if (t.kind === ts.SyntaxKind.StringKeyword) return { kind: "text" };
  if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) return { kind: "enum", options: [t.literal.text] };
  if (t.kind === ts.SyntaxKind.NumberKeyword) return { kind: "unsupported", reason: "Number prop — edit in source." };
  if (ts.isFunctionTypeNode(t)) return { kind: "unsupported", reason: "Callback prop — edit in source." };
  const text = t.getText(sf);
  if (/ReactNode|ReactElement|JSX\.Element/.test(text)) return { kind: "unsupported", reason: "React element/children prop — edit in source." };
  return { kind: "unsupported", reason: `Complex type (${text}) — edit in source.` };
}

/** Extracts editable and unsupported prop metadata for a React component's default export. */
function tsxPropFieldsFromAst(sf: ts.SourceFile): { hasDefaultExport: boolean; fields: PropField[] } {
  const typeDecls = new Map<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>();
  const varFns = new Map<string, ts.ArrowFunction | ts.FunctionExpression>();
  const fnDecls = new Map<string, ts.FunctionDeclaration>();
  let defaultFn: ts.FunctionLikeDeclaration | undefined;
  let hasDefaultExport = false;

  for (const st of sf.statements) {
    if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) typeDecls.set(st.name.text, st);
    if (ts.isFunctionDeclaration(st)) {
      if (st.name) fnDecls.set(st.name.text, st);
      const mods = ts.getModifiers(st);
      if (mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) { hasDefaultExport = true; defaultFn = st; }
    }
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) {
          varFns.set(d.name.text, d.initializer);
        }
      }
    }
    if (ts.isExportAssignment(st) && !st.isExportEquals) {
      hasDefaultExport = true;
      const expr = st.expression;
      if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) defaultFn = expr;
      else if (ts.isIdentifier(expr)) defaultFn = fnDecls.get(expr.text) ?? varFns.get(expr.text);
    }
  }

  const defaults = new Map<string, string | boolean>();
  const firstParam = defaultFn?.parameters[0];
  if (firstParam && ts.isObjectBindingPattern(firstParam.name)) {
    for (const el of firstParam.name.elements) {
      if (!ts.isIdentifier(el.name) || !el.initializer) continue;
      const key = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
      if (ts.isStringLiteral(el.initializer) || ts.isNoSubstitutionTemplateLiteral(el.initializer)) defaults.set(key, el.initializer.text);
      else if (el.initializer.kind === ts.SyntaxKind.TrueKeyword) defaults.set(key, true);
      else if (el.initializer.kind === ts.SyntaxKind.FalseKeyword) defaults.set(key, false);
    }
  }

  const members: ts.PropertySignature[] = [];
  const seenTypes = new Set<string>();
  const collectType = (node: ts.TypeNode | undefined) => {
    if (!node) return;
    if (ts.isParenthesizedTypeNode(node)) return collectType(node.type);
    if (ts.isTypeLiteralNode(node)) {
      for (const m of node.members) if (ts.isPropertySignature(m)) members.push(m);
      return;
    }
    if (ts.isIntersectionTypeNode(node)) {
      for (const t of node.types) collectType(t);
      return;
    }
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      const name = node.typeName.text;
      if (seenTypes.has(name)) return;
      seenTypes.add(name);
      const decl = typeDecls.get(name);
      if (decl && ts.isInterfaceDeclaration(decl)) {
        for (const m of decl.members) if (ts.isPropertySignature(m)) members.push(m);
      } else if (decl && ts.isTypeAliasDeclaration(decl)) {
        collectType(decl.type);
      }
    }
  };

  if (firstParam?.type) collectType(firstParam.type);
  if (!members.length) {
    for (const [name, decl] of typeDecls) {
      if (!/Props$/.test(name)) continue;
      if (ts.isInterfaceDeclaration(decl)) {
        for (const m of decl.members) if (ts.isPropertySignature(m)) members.push(m);
      } else collectType(decl.type);
      if (members.length) break;
    }
  }

  const byName = new Map<string, PropField>();
  for (const m of members) {
    const propName = ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) ? m.name.text : m.name.getText(sf);
    if (!propName || byName.has(propName)) continue;
    const classified = classifyPropType(m.type, sf);
    const def = defaults.get(propName);
    const field: PropField = {
      name: propName,
      type: m.type ? m.type.getText(sf) : "unknown",
      optional: !!m.questionToken || def !== undefined,
      ...classified,
    };
    if (field.kind === "boolean" && typeof def === "boolean") field.defaultValue = def;
    else if ((field.kind === "text" || field.kind === "enum") && typeof def === "string") field.defaultValue = def;
    byName.set(propName, field);
  }
  return { hasDefaultExport, fields: [...byName.values()] };
}

export type TsxAnalysis = {
  info: ReturnType<typeof tsxInfoFromAst>;
  propFields: ReturnType<typeof tsxPropFieldsFromAst>;
};

export function tsxAnalyze(source: string, file: string): TsxAnalysis {
  const key = cacheKey(file, source);
  const hit = lruGet(analyzeCache, key, source);
  if (hit) return hit;
  const sf = sourceFile(source, file);
  return lruSet(analyzeCache, key, source, {
    info: tsxInfoFromAst(sf, source),
    propFields: tsxPropFieldsFromAst(sf),
  });
}

export const tsxInfo = (source: string, file: string) => tsxAnalyze(source, file).info;
export const tsxPropFields = (source: string, file: string) => tsxAnalyze(source, file).propFields;

export function directComponents(root: string, file: string, index: Map<string, string>, byAbsPath?: Map<string, string>): string[] {
  const info = tsxInfo(readFileSync(resolve(root, file), "utf8"), file);
  const found = new Set<string>();
  for (const dep of info.imports) {
    if (!dep.from.startsWith(".")) continue;
    const base = resolve(dirname(resolve(root, file)), dep.from);
    if (byAbsPath) {
      const name = byAbsPath.get(base) ?? byAbsPath.get(base + ".tsx") ?? byAbsPath.get(resolve(base, "index.tsx"));
      if (name) found.add(name);
    } else {
      for (const [name, path] of index) if ([base, base + ".tsx", resolve(base, "index.tsx")].includes(resolve(root, path))) found.add(name);
    }
  }
  return [...found];
}

const RUNTIME_PREAMBLE = '/** @jsxRuntime classic */\n/** @jsx __cdCreateElement */\n/** @jsxFrag __cdFragment */\nimport {createElement as __cdCreateElement, Fragment as __cdFragment} from "cdesign:runtime";\n';

/** JSX locations come from the original AST via direct source splicing so Bun handles TSX transpilation natively. */
export function instrument(source: string, file: string): string {
  const key = cacheKey(file, source);
  const hit = lruGet(instrumentCache, key, source);
  if (hit !== undefined) return hit;
  const sf = sourceFile(source, file);
  const parseDiagnostics = (sf as ts.SourceFile & { parseDiagnostics?: ts.DiagnosticWithLocation[] }).parseDiagnostics ?? [];
  const errors = parseDiagnostics.filter(d => d.category === ts.DiagnosticCategory.Error);
  if (errors.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, { getCanonicalFileName: x => x, getCurrentDirectory: () => ".", getNewLine: () => "\n" }));
  const edits: { pos: number; text: string }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      const loc = `${pos.line + 1}:${pos.character + 1}`;
      const tag = node.tagName.getText(sf), intrinsic = /^[a-z]/.test(tag) && !tag.includes(".");
      const text = intrinsic
        ? ` data-cd-file=${JSON.stringify(file)} data-cd-id=${JSON.stringify(loc)}`
        : ` __cdSource=${JSON.stringify(`${file}:${loc}`)}`;
      edits.push({ pos: node.attributes.end, text });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  let out = source;
  // Apply from end to start so nested JSX inside attribute expressions keeps valid offsets.
  for (const edit of edits.sort((a, b) => b.pos - a.pos)) {
    out = out.slice(0, edit.pos) + edit.text + out.slice(edit.pos);
  }
  if (out.startsWith("\uFEFF")) out = out.slice(1);
  return lruSet(instrumentCache, key, source, RUNTIME_PREAMBLE + out);
}

/** Preserve relative module/asset references when check --fix moves a preview. */
export function relocateImports(source: string, from: string, to: string): string {
  const sf = sourceFile(source, from), edits: {start: number; end: number; text: string}[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) && node.text.startsWith(".")) {
      const p = node.parent;
      const module = ((ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) && p.moduleSpecifier === node)
        || (ts.isCallExpression(p) && p.arguments[0] === node && (p.expression.kind === ts.SyntaxKind.ImportKeyword || p.expression.getText(sf) === "require"))
        || (ts.isNewExpression(p) && p.arguments?.[0] === node && p.expression.getText(sf) === "URL");
      if (module) {
        let path = relative(dirname(to), resolve(dirname(from), node.text)).split(sep).join("/");
        if (!path.startsWith(".")) path = "./" + path;
        edits.push({start:node.getStart(sf), end:node.end, text:JSON.stringify(path)});
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const edit of edits.sort((a,b) => b.start-a.start)) source = source.slice(0,edit.start)+edit.text+source.slice(edit.end);
  return source;
}
