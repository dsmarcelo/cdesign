import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { compile } from "@tailwindcss/node";
import { instrument } from "./tsx";
import { previewDeps } from "./deps";
import { projectFiles, readConfig } from "./project";
import { buildTailwind, loadTokens, hasTailwindTokens, tailwindPath } from "./tokens";
import { componentPreview, isReactComponent } from "./previews";
import { previewOf } from "./render";
import { assertGeneratedCss, assertGeneratedScript, blocked } from "./generated-guard";
import { privatePreviewFolder } from "./review-capture";

const runtime = `import React from 'react';
export const Fragment = React.Fragment;
const Usage = React.createContext([]);
function Host({tag, ...props}) {
  const uses = React.useContext(Usage);
  if (uses.length) props['data-cd-uses'] = JSON.stringify(uses);
  return React.createElement(tag, props);
}
function Use({type, source, props}) {
  const parent = React.useContext(Usage);
  const uses = React.useMemo(() => source ? [source, ...parent] : parent, [source, parent]);
  return React.createElement(Usage.Provider, {value: uses}, React.createElement(type, props));
}
export function createElement(type, props, ...children) {
  props = {...props};
  const source = props.__cdSource; delete props.__cdSource;
  if (children.length) props.children = children.length === 1 ? children[0] : children;
  if (typeof type === 'string') return React.createElement(Host, {...props, tag: type});
  if (type === React.Fragment) return React.createElement(type, props);
  return React.createElement(Use, {key: props.key, type, source, props});
}
`;
const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
export function errorDocument(error: unknown): string {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body><pre id="__cd-error" style="white-space:pre-wrap;color:#b91c1c;padding:24px">${escape(String(error))}</pre></body></html>`;
}
const themeScript = `<script>try{var t=localStorage.getItem('cd-theme');if(t)document.documentElement.setAttribute('data-theme',t)}catch(e){}</script>`;

/** Build Tailwind locally; use complete source tokens (including arbitrary variants), never a CDN runtime. */
type ReviewBundleReader = (path: string) => Buffer | undefined;
const VARIANT_PREFIX = "design/prototype/variants/";
const VARIANT_DIR = /^design\/prototype\/variants\/[a-f0-9-]{36}\//;
export async function tailwindCss(root: string, extraSources: string[] = [], extraCss = "", exporting = false, readInput?: ReviewBundleReader, captureVariant?: string | null, generated = false): Promise<string> {
  // Generated stylesheets must not select modules or files for the compiler (@plugin, @config, @import, ...).
  if (generated) assertGeneratedCss(extraCss);
  const readText = (path: string) => readInput?.(path)?.toString("utf8") ?? readFileSync(path, "utf8");
  const includeSource = (f: string) => {
    if (!/\.(tsx|ts|html|css)$/.test(f)) return false;
    if (exporting && /\/(prototype|prototypes|previews)\//.test(f)) return false;
    if (captureVariant !== undefined && f.startsWith(VARIANT_PREFIX)) {
      return captureVariant !== null && f.startsWith(captureVariant);
    }
    // Ordinary builds never read private review preview copies, not even for class names.
    return !f.startsWith(VARIANT_PREFIX) || !privatePreviewFolder(root, f);
  };
  const sources = projectFiles(root, join(root, "design")).filter(includeSource).map(f => readText(join(root, f)));
  const tokens = loadTokens(root);
  const entry = hasTailwindTokens(root) ? readText(tailwindPath(root)) : null;
  const compiler = await compile((entry ?? `@import "tailwindcss" source(none);\n${tokens ? buildTailwind(tokens) : '@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));'}`) + `\n${extraCss}`, { base: entry !== null ? join(root, "design") : import.meta.dir, customCssResolver: async (id) => id === "tailwindcss" ? Bun.resolveSync("tailwindcss/index.css", import.meta.dir) : undefined, onDependency(path) { readInput?.(path); if (exporting && relative(root, path).split(/[\\/]/).some(p => ["prototype", "prototypes", "previews", ".cdesign"].includes(p))) throw new Error(`Excluded export dependency: ${path}`); } });
  return compiler.build([...new Set([...sources, ...extraSources].join("\n").split(/[\s"'`<>={}]+/))]);
}

type Bundle = { html: string; assets: Map<string, Blob> };
const cache = new Map<string, Map<string, { file: string; result: Promise<Bundle> }>>();
/** Drops cached bundles except the entries in `keep`, whose live documents still fetch their assets. */
export function invalidateReact(root: string, keep?: string[]) {
  const pages = cache.get(root);
  if (!keep?.length || !pages) return void cache.delete(root);
  const set = new Set(keep);
  for (const [key, page] of pages) if (!set.has(page.file)) pages.delete(key);
}
export async function reactAsset(root: string, path: string): Promise<Blob | undefined> {
  for (const bundle of cache.get(root)?.values() ?? []) {
    const asset = (await bundle.result).assets.get(path);
    if (asset) return asset;
  }
}

export function renderReact(root: string, file: string): Promise<Bundle> {
  let pages = cache.get(root);
  if (!pages) cache.set(root, pages = new Map());
  const key = JSON.stringify(readConfig(root)) + ":" + file;
  const cached = pages.get(key);
  if (cached) return cached.result;
  const inputs = new Set<string>();
  const result: Promise<Bundle> = buildReact(root, file, undefined, undefined, false, inputs).then(bundle => {
    // A change during the build dropped this entry: what it read may already be old.
    if (cache.get(root)?.get(key)?.result === result) previewDeps(root).record(file, inputs);
    return bundle;
  }, error => ({ html: errorDocument(error), assets: new Map() }));
  if (pages.size >= 30) pages.delete(pages.keys().next().value!);
  pages.set(key, { file, result });
  return result;
}

/** `generated` builds a review preview copy: project scripts may not use bundler macros, and its CSS is checked before Tailwind compiles it. */
export async function buildReact(root: string, file: string, output?: { prefix: string; transform: (source: string, file: string) => string | Promise<string>; validate: (file: string) => void }, review?: ReviewBundleReader, generated = false, inputs?: Set<string>): Promise<Bundle> {
  const preview = isReactComponent(file) ? componentPreview(root, file) : { file, inline: false };
  if (!preview) return {
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><main id="__cd-empty"><h1>No component preview yet</h1><p>Add a named <code>Preview</code> export to <code>${escape(file)}</code>, or create <code>${escape(previewOf(file))}</code> with a default export.</p><p>cdesign does not render reusable components without example props.</p></main><script>window.__cdReady=true;</script></body></html>`,
    assets: new Map(),
  };
  const config = readConfig(root), entry = resolve(root, preview.file), sources: string[] = [], base = realpathSync(root);
  const id = createHash("sha256").update(review ? file : root + file + Date.now() + Math.random()).digest("hex").slice(0, 16);
  const prefix = output?.prefix ?? `/__cd/react/${id}/`;
  const styles = existsSync(join(root, "design/styles.css")) ? `import ${JSON.stringify(join(root, "design/styles.css"))};` : "";
  const liveProps = isReactComponent(file) && !output && !review;
  const modImport = liveProps ? `import * as __cdMod from ${JSON.stringify(resolve(root, file))};\n` : "";
  const readyBody = liveProps
    ? `function Ready() {
  const [override, setOverride] = React.useState(() => {
    try { const raw = new URLSearchParams(location.search).get('__cdProps'); return raw ? JSON.parse(raw) : null; } catch { return null; }
  });
  React.useEffect(() => {
    window.__cdReady = true;
    const onMsg = (e) => { if (e.data && e.data.cd === 'cd-props') setOverride(e.data.props ?? null); };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);
  if (override && typeof __cdMod.default === 'function') return React.createElement(__cdMod.default, override);
  return React.createElement(Page);
}`
    : `function Ready() { React.useEffect(() => {window.__cdReady = true;}, []); return React.createElement(Page); }`;
  const entrySource = `import React from 'react';
import {createRoot} from 'react-dom/client';
import ${preview.inline ? "{Preview as Page}" : "Page"} from ${JSON.stringify(entry)};
${modImport}${styles}
class Boundary extends React.Component {
  state = {error: null};
  static getDerivedStateFromError(error) { return {error: String(error)}; }
  componentDidCatch() { window.__cdReady = true; }
  render() { return this.state.error ? React.createElement('pre', {id:'__cd-error', style:{whiteSpace:'pre-wrap',color:'#b91c1c'}}, this.state.error) : this.props.children; }
}
${readyBody}
createRoot(document.getElementById('__cd-root')).render(React.createElement(Boundary, null, React.createElement(Ready)));
`;
  const build = await Bun.build({
    entrypoints: ["cdesign:entry"], target: "browser", publicPath: prefix,
    naming: { entry: "page.[ext]", asset: "[name]-[hash].[ext]", chunk: "[name]-[hash].[ext]" },
    minify: !!output,
    define: { "process.env.NODE_ENV": output ? '"production"' : '"development"' },
    plugins: [{ name: "cdesign-react", setup(builder) {
      builder.onResolve({ filter: /^cdesign:/ }, args => ({ path: args.path, namespace: "cdesign" }));
      builder.onLoad({ filter: /.*/, namespace: "cdesign" }, args => ({ contents: args.path === "cdesign:entry" ? entrySource : runtime, loader: "js", resolveDir: root }));
      // Use cdesign's React consistently, including imports originating in the host project.
      builder.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, args => ({ path: Bun.resolveSync(args.path, import.meta.dir) }));
      builder.onLoad({ filter: /\.jsx$/ }, args => { throw new Error(`JSX files are not supported: ${args.path}. Use TSX.`); });
      builder.onLoad({ filter: review ? /.*/ : output ? /\.(?:[cm]?[jt]sx?|css|json|svg|png|jpe?g|webp|avif|gif|ico|woff2?|ttf|otf)$/ : /.*/ }, async args => {
        inputs?.add(relative(base, args.path).split(sep).join("/"));
        // A review reader checks private copies itself; ordinary and export builds refuse them here.
        if (!review && privatePreviewFolder(root, relative(root, args.path).split(sep).join("/"))) throw blocked("a private review preview copy.");
        const media = () => /^(?:image|audio|video|font)\//.test(Bun.file(args.path).type);
        // Bun crashes when a catch-all onLoad defers a media import, so ordinary builds return every non-TSX file themselves.
        if (!review && !output && !args.path.endsWith(".tsx"))
          return { contents: await Bun.file(args.path).bytes(), loader: args.loader === "js" && media() ? "file" : args.loader, resolveDir: dirname(args.path) };
        const verified = review?.(args.path);
        if (output) {
          output.validate(args.path);
          if (/\.[cm]?[jt]sx?$/.test(args.path) && !args.path.includes(`${sep}node_modules${sep}`)) {
            const source = await Bun.file(args.path).text(); sources.push(source);
            return { contents: await output.transform(source, relative(root, args.path).split(sep).join("/")), loader: args.path.endsWith(".tsx") ? "tsx" : args.path.endsWith(".ts") ? "ts" : "js", resolveDir: dirname(args.path) };
          }
          return;
        }
        const resolveDir = dirname(args.path);
        const project = !args.path.includes(`${sep}node_modules${sep}`);
        if (generated && project && /\.[cm]?[jt]sx?$/.test(args.path))
          assertGeneratedScript(relative(root, args.path).split(sep).join("/"), verified?.toString("utf8") ?? "");
        // Raw generated CSS is checked before Bun resolves its directives (@import and the like).
        if (generated && project && args.path.endsWith(".css")) assertGeneratedCss(verified?.toString("utf8") ?? "");
        if (args.path.endsWith(".tsx") && project) {
          const source = verified?.toString("utf8") ?? await Bun.file(args.path).text();
          sources.push(source);
          return { contents: instrument(source, relative(root, args.path).split(sep).join("/")), loader: "js", resolveDir };
        }
        if (verified) {
          // Bun reports the JS loader for media imports even though its native build copies them.
          return { contents: verified, loader: args.loader === "js" && media() ? "file" : args.loader, resolveDir };
        }
      });
    } }],
  }).catch(error => { throw new Error(error.errors?.map((e: Error) => e.message).join("\n") || String(error)); });
  if (!build.success) throw new Error(build.logs.map(l => l.message).join("\n"));
  const assets = new Map<string, Blob>();
  for (const output of build.outputs) assets.set(prefix + output.path.split(/[\\/]/).pop(), output);
  let css = [...assets.keys()].filter(p => p.endsWith(".css")).map(p => `<link rel="stylesheet" href="${p}">`).join("");
  if (config.tailwind) {
    const bundledCss = await Promise.all([...assets].filter(([p]) => p.endsWith(".css")).map(([, b]) => b.text()));
    const captureVariant = review ? (file.match(VARIANT_DIR)?.[0] ?? null) : undefined;
    assets.set(prefix + "tailwind.css", new Blob([await tailwindCss(root, sources, bundledCss.join("\n"), !!output, review, captureVariant, generated)], { type: "text/css" }));
    css = `<link rel="stylesheet" href="${prefix}tailwind.css">`;
  }
  const tokens = !config.tailwind && existsSync(join(root, "design/tokens.css")) ? '<link rel="stylesheet" href="/design/tokens.css">' : "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${themeScript}${tokens}${css}</head><body><div id="__cd-root"></div><script>window.__cdReady=false;function cdError(e){var p=document.getElementById('__cd-error')||document.createElement('pre');p.id='__cd-error';p.style.cssText='white-space:pre-wrap;color:#b91c1c;padding:24px';p.textContent=String(e);document.body.appendChild(p);window.__cdReady=true}window.addEventListener('error',e=>cdError(e.error||e.message));window.addEventListener('unhandledrejection',e=>cdError(e.reason));</script><script type="module" src="${prefix}page.js" onerror="cdError('Failed to load React preview')"></script></body></html>`;
  return { html, assets };
}
