import ts from "typescript";
import { readFileSync } from "node:fs";
import { dirname, resolve, relative, sep } from "node:path";

const sourceFile = (source: string, file = "source.tsx") => ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
export function jsxSnippet(source: string, id: string, max = 600): string {
  const sf = sourceFile(source);
  let result = "";
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      if (`${pos.line + 1}:${pos.character + 1}` === id) result = source.slice(node.getStart(sf), node.end);
    }
    if (!result) ts.forEachChild(node, visit);
  };
  visit(sf);
  return result.length > max ? result.slice(0, max) + "…" : result;
}

export function tsxInfo(source: string, file: string) {
  const sf = sourceFile(source, file), imports: { name: string; from: string }[] = [], props: string[] = [], defaults: string[] = [];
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
export function tsxPropFields(source: string, file: string): { hasDefaultExport: boolean; fields: PropField[] } {
  const sf = sourceFile(source, file);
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

export function directComponents(root: string, file: string, index: Map<string, string>): string[] {
  const info = tsxInfo(readFileSync(resolve(root, file), "utf8"), file);
  const found = new Set<string>();
  for (const dep of info.imports) {
    if (!dep.from.startsWith(".")) continue;
    const base = resolve(dirname(resolve(root, file)), dep.from);
    for (const [name, path] of index) if ([base, base + ".tsx", resolve(base, "index.tsx")].includes(resolve(root, path))) found.add(name);
  }
  return [...found];
}

/** JSX locations come from the original AST, before any source transformation. */
export function instrument(source: string, file: string): string {
  const sf = sourceFile(source, file);
  const result = ts.transpileModule(source, {
    fileName: file, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React, jsxFactory: "__cdCreateElement", jsxFragmentFactory: "__cdFragment", sourceMap: false },
    transformers: { before: [ctx => input => {
      const visit: ts.Visitor = node => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(input));
          const loc = `${pos.line + 1}:${pos.character + 1}`;
          const tag = node.tagName.getText(input), intrinsic = /^[a-z]/.test(tag) && !tag.includes(".");
          const extra = intrinsic ? { "data-cd-file": file, "data-cd-id": loc } : { __cdSource: `${file}:${loc}` };
          const attrs = ctx.factory.updateJsxAttributes(node.attributes, [...node.attributes.properties,
            ...Object.entries(extra).map(([key, val]) => ctx.factory.createJsxAttribute(ctx.factory.createIdentifier(key), ctx.factory.createStringLiteral(val)))]);
          node = ts.isJsxOpeningElement(node) ? ctx.factory.updateJsxOpeningElement(node, node.tagName, node.typeArguments, attrs)
            : ctx.factory.updateJsxSelfClosingElement(node, node.tagName, node.typeArguments, attrs);
        }
        return ts.visitEachChild(node, visit, ctx);
      };
      return ts.visitNode(input, visit) as ts.SourceFile;
    }] },
  });
  const errors = (result.diagnostics ?? []).filter(d => d.category === ts.DiagnosticCategory.Error);
  if (errors.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, { getCanonicalFileName: x => x, getCurrentDirectory: () => ".", getNewLine: () => "\n" }));
  return 'import {createElement as __cdCreateElement, Fragment as __cdFragment} from "cdesign:runtime";\n' + result.outputText;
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
