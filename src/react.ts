import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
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
const Usage = React.createContext({ list: [], json: "" });
function Host({tag, ...props}) {
  const uses = React.useContext(Usage);
  if (uses.json) props['data-cd-uses'] = uses.json;
  return React.createElement(tag, props);
}
function Use({type, source, props}) {
  const parent = React.useContext(Usage);
  const uses = React.useMemo(() => {
    if (!source) return parent;
    const list = [source, ...parent.list];
    return { list, json: JSON.stringify(list) };
  }, [source, parent]);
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

const runtimeDependencies = resolve(import.meta.dir, "../node_modules") + sep;
const VENDOR_ENTRIES = [
  ["react", "react", "react.js"],
  ["react-dom", "react-dom", "react-dom.js"],
  ["react-dom-client", "react-dom/client", "react-dom-client.js"],
  ["jsx-runtime", "react/jsx-runtime", "jsx-runtime.js"],
  ["jsx-dev-runtime", "react/jsx-dev-runtime", "jsx-dev-runtime.js"],
] as const;
const VENDOR_SPECIFIERS = new Map<string, string>([
  ...VENDOR_ENTRIES.map(([, spec, file]) => [spec, file] as const),
  ["cdesign:runtime", "runtime.js"],
]);
/** Union of React 19 dev/prod export names so the vendor bundle stays invariant to host NODE_ENV. */
const KNOWN_EXPORTS: Record<string, string[]> = {
  "react": [
    "Activity", "Children", "Component", "Fragment", "Profiler", "PureComponent", "StrictMode", "Suspense",
    "ViewTransition", "__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE",
    "__COMPILER_RUNTIME", "act", "addTransitionType", "cache", "cacheSignal", "captureOwnerStack",
    "cloneElement", "createContext", "createElement", "createRef", "forwardRef", "isValidElement",
    "lazy", "memo", "startTransition", "unstable_useCacheRefresh", "use", "useActionState", "useCallback",
    "useContext", "useDebugValue", "useDeferredValue", "useEffect", "useEffectEvent", "useId", "useImperativeHandle",
    "useInsertionEffect", "useLayoutEffect", "useMemo", "useOptimistic", "useReducer", "useRef",
    "useState", "useSyncExternalStore", "useTransition", "version",
  ],
  "react-dom": [
    "__DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE", "browser", "createPortal",
    "flushSync", "preconnect", "prefetchDNS", "preinit", "preinitModule", "preload", "preloadModule",
    "requestFormReset", "unstable_batchedUpdates", "useFormState", "useFormStatus", "version",
  ],
  "react-dom/client": ["createRoot", "hydrateRoot", "version"],
  "react/jsx-runtime": ["Fragment", "jsx", "jsxs"],
  "react/jsx-dev-runtime": ["Fragment", "jsxDEV"],
};
const VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const req = createRequire(import.meta.url);

type VendorBundle = {
  prefix: string;
  assets: Map<string, Blob>;
  headTags: string;
};
let vendorPromise: Promise<VendorBundle> | null = null;

/** Shared browser React + cdesign runtime bundle served once with immutable caching across all previews. */
function getVendorBundle(): Promise<VendorBundle> {
  if (vendorPromise) return vendorPromise;
  vendorPromise = (async () => {
    const specByEntry = new Map<string, string>(VENDOR_ENTRIES.map(([name, spec]) => [`cdesign-vendor:${name}`, spec]));
    const build = await Bun.build({
      entrypoints: [...specByEntry.keys(), "cdesign-vendor:runtime"],
      target: "browser",
      splitting: true,
      minify: true,
      publicPath: "./",
      naming: { entry: "[name].js", chunk: "chunk-[hash].js" },
      define: { "process.env.NODE_ENV": '"development"' },
      plugins: [{
        name: "cdesign-vendor",
        setup(builder) {
          builder.onResolve({ filter: /^cdesign-vendor:/ }, args => ({ path: args.path, namespace: "cdesign-vendor" }));
          // Virtual modules resolve from the process cwd, and the daemon runs in the home folder.
          builder.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, args => ({ path: Bun.resolveSync(args.path, import.meta.dir) }));
          builder.onLoad({ filter: /.*/, namespace: "cdesign-vendor" }, args => {
            if (args.path === "cdesign-vendor:runtime") return { contents: runtime, loader: "js", resolveDir: import.meta.dir };
            const spec = specByEntry.get(args.path)!;
            const keys = new Set(KNOWN_EXPORTS[spec] ?? []);
            try { for (const k of Object.keys(req(spec))) keys.add(k); } catch {}
            const safeKeys = [...keys].filter(k => VALID_IDENT.test(k) && k !== "default").sort();
            const code = [
              `import * as __ns from ${JSON.stringify(spec)};`,
              `const __mod = (__ns && typeof __ns === "object" && "default" in __ns && __ns.default) ? __ns.default : __ns;`,
              `export default __mod;`,
              ...safeKeys.map(k => `export const ${k} = __mod.${k};`),
            ].join("\n") + "\n";
            return { contents: code, loader: "js", resolveDir: import.meta.dir };
          });
        },
      }],
    });
    if (!build.success) throw new Error(build.logs.map(l => l.message).join("\n"));
    const named: { name: string; bytes: Uint8Array; blob: Blob }[] = [];
    const hash = createHash("sha256");
    for (const output of build.outputs) {
      const name = output.path.split(/[\\/]/).pop()!.replace(/^cdesign-vendor:/, "");
      const bytes = new Uint8Array(await output.arrayBuffer());
      named.push({ name, bytes, blob: new Blob([bytes], { type: output.type || "text/javascript; charset=utf-8" }) });
    }
    named.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of named) { hash.update(item.name); hash.update("\0"); hash.update(item.bytes); hash.update("\0"); }
    const prefix = `/__cd/react/vendor/${hash.digest("hex").slice(0, 12)}/`;
    const assets = new Map<string, Blob>();
    for (const item of named) assets.set(prefix + item.name, item.blob);
    const imports: Record<string, string> = {};
    for (const [spec, file] of VENDOR_SPECIFIERS) imports[spec] = prefix + file;
    const headTags = `<script type="importmap">${JSON.stringify({ imports })}</script>`
      + `<link rel="modulepreload" href="${prefix}react.js">`
      + `<link rel="modulepreload" href="${prefix}react-dom-client.js">`
      + `<link rel="modulepreload" href="${prefix}runtime.js">`;
    return { prefix, assets, headTags };
  })().catch(err => { vendorPromise = null; throw err; });
  return vendorPromise;
}
const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
export function errorDocument(error: unknown): string {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body><pre id="__cd-error" style="white-space:pre-wrap;color:#b91c1c;padding:24px">${escape(String(error))}</pre></body></html>`;
}
const themeScript = `<script>try{var t=localStorage.getItem('cd-theme');if(t)document.documentElement.setAttribute('data-theme',t)}catch(e){}</script>`;

/** Build Tailwind locally; use complete source tokens (including arbitrary variants), never a CDN runtime. */
type ReviewBundleReader = (path: string) => Buffer | undefined;
type TailwindCompiler = Awaited<ReturnType<typeof compile>>;
type CachedCompiler = { promise: Promise<TailwindCompiler>; deps: Map<string, string | null> };
export type CachedTailwind = { css: string; hash: string; url: string; blob: Blob };
type CachedTailwindEntry = { fingerprint: string; promise: Promise<CachedTailwind> };

const VARIANT_PREFIX = "design/prototype/variants/";
const VARIANT_DIR = /^design\/prototype\/variants\/[a-f0-9-]{36}\//;
const COMPILER_CACHE_LIMIT = 8;
const SHARED_CSS_LIMIT = 48;
const PAGE_CACHE_LIMIT = 200;
const PREFIX_CACHE_LIMIT = 250;

const compilerCache = new Map<string, Map<string, CachedCompiler>>();
const tailwindOutputCache = new Map<string, Map<string, CachedTailwindEntry>>();
const sharedCssAssets = new Map<string, Blob>();

function readOptionalText(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function lruPut<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function lruTouch<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

function tailwindIncludeSource(root: string, exporting: boolean, captureVariant?: string | null, realRoot?: string) {
  return (f: string) => {
    if (!/\.(tsx|ts|html|css)$/.test(f)) return false;
    if (exporting && /\/(prototype|prototypes|previews)\//.test(f)) return false;
    if (captureVariant !== undefined && f.startsWith(VARIANT_PREFIX)) {
      return captureVariant !== null && f.startsWith(captureVariant);
    }
    // Ordinary builds never read private review preview copies, not even for class names.
    return !f.startsWith(VARIANT_PREFIX) || !privatePreviewFolder(root, f, realRoot);
  };
}

function tailwindCssInput(root: string, extraCss: string, readText: (path: string) => string): { cssInput: string; hasEntry: boolean } {
  const tokens = loadTokens(root);
  const hasEntry = hasTailwindTokens(root);
  const entry = hasEntry ? readText(tailwindPath(root)) : null;
  const cssInput = (entry ?? `@import "tailwindcss" source(none);\n${tokens ? buildTailwind(tokens) : '@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));'}`) + `\n${extraCss}`;
  return { cssInput, hasEntry };
}

function depsStillValid(deps: Map<string, string | null>): boolean {
  for (const [depPath, prev] of deps) {
    if (readOptionalText(depPath) !== prev) return false;
  }
  return true;
}

function getCachedCompiler(root: string, cssInput: string, hasEntry: boolean): Promise<TailwindCompiler> {
  let byInput = compilerCache.get(root);
  if (!byInput) compilerCache.set(root, byInput = new Map());
  const existing = lruTouch(byInput, cssInput);
  if (existing && depsStillValid(existing.deps)) return existing.promise;
  if (existing) byInput.delete(cssInput);
  const deps = new Map<string, string | null>();
  const entry: CachedCompiler = {
    deps,
    promise: compile(cssInput, {
      base: hasEntry ? join(root, "design") : import.meta.dir,
      customCssResolver: async (id) => id === "tailwindcss" ? Bun.resolveSync("tailwindcss/index.css", import.meta.dir) : undefined,
      onDependency(path) {
        if (!path.startsWith(runtimeDependencies)) deps.set(path, readOptionalText(path));
      },
    }).catch(err => {
      if (byInput?.get(cssInput) === entry) byInput.delete(cssInput);
      throw err;
    }),
  };
  lruPut(byInput, cssInput, entry, COMPILER_CACHE_LIMIT);
  return entry.promise;
}

function sourceFingerprint(root: string, files: string[]): string {
  const parts: string[] = [];
  for (const f of files) {
    try {
      const st = statSync(join(root, f));
      parts.push(`${f}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`);
    } catch {
      parts.push(`${f}:missing`);
    }
  }
  return parts.join("\n");
}

function cachedTailwind(root: string, extraSources: string[] = [], extraCss = "", realRoot?: string): Promise<CachedTailwind> {
  const { cssInput, hasEntry } = tailwindCssInput(root, extraCss, path => readFileSync(path, "utf8"));
  const includeSource = tailwindIncludeSource(root, false, undefined, realRoot);
  const files = projectFiles(root, join(root, "design")).filter(includeSource);
  const fingerprint = sourceFingerprint(root, files);
  const key = `${Bun.hash(cssInput)}:${extraSources.length ? Bun.hash(extraSources.join("\n")) : "0"}`;
  let byKey = tailwindOutputCache.get(root);
  if (!byKey) tailwindOutputCache.set(root, byKey = new Map());
  const hit = byKey.get(key);
  if (hit && hit.fingerprint === fingerprint) return hit.promise;
  const entry: CachedTailwindEntry = {
    fingerprint,
    promise: (async () => {
      const compiler = await getCachedCompiler(root, cssInput, hasEntry);
      const sources = files.map(f => readFileSync(join(root, f), "utf8"));
      const css = compiler.build([...new Set([...sources, ...extraSources].join("\n").split(/[\s"'`<>={}]+/))]);
      const hash = createHash("sha256").update(css).digest("hex").slice(0, 12);
      const url = `/__cd/react/css/${hash}-tailwind.css`;
      const blob = new Blob([css], { type: "text/css" });
      lruPut(sharedCssAssets, url, blob, SHARED_CSS_LIMIT);
      return { css, hash, url, blob };
    })().catch(err => {
      if (byKey?.get(key) === entry) byKey.delete(key);
      throw err;
    }),
  };
  byKey.set(key, entry);
  return entry.promise;
}

export function tailwindCssWithHash(root: string): Promise<CachedTailwind> {
  return cachedTailwind(root);
}

export async function tailwindCss(root: string, extraSources: string[] = [], extraCss = "", exporting = false, readInput?: ReviewBundleReader, captureVariant?: string | null, generated = false): Promise<string> {
  // Generated stylesheets must not select modules or files for the compiler (@plugin, @config, @import, ...).
  if (generated) assertGeneratedCss(extraCss);
  if (!exporting && !readInput && captureVariant === undefined && !generated) {
    return (await cachedTailwind(root, extraSources, extraCss)).css;
  }
  const readText = (path: string) => readInput?.(path)?.toString("utf8") ?? readFileSync(path, "utf8");
  const includeSource = tailwindIncludeSource(root, exporting, captureVariant);
  const sources = projectFiles(root, join(root, "design")).filter(includeSource).map(f => readText(join(root, f)));
  const { cssInput, hasEntry } = tailwindCssInput(root, extraCss, readText);
  const compiler = await compile(cssInput, { base: hasEntry ? join(root, "design") : import.meta.dir, customCssResolver: async (id) => id === "tailwindcss" ? Bun.resolveSync("tailwindcss/index.css", import.meta.dir) : undefined, onDependency(path) { readInput?.(path); if (exporting && relative(root, path).split(/[\\/]/).some(p => ["prototype", "prototypes", "previews", ".cdesign"].includes(p))) throw new Error(`Excluded export dependency: ${path}`); } });
  return compiler.build([...new Set([...sources, ...extraSources].join("\n").split(/[\s"'`<>={}]+/))]);
}

type Bundle = { html: string; assets: Map<string, Blob> };
const cache = new Map<string, Map<string, { file: string; result: Promise<Bundle> }>>();
const assetsByPrefix = new Map<string, Map<string, Map<string, Blob>>>();
const PREFIX_RE = /^(\/__cd\/react\/[^/]+\/)/;

/** Drops cached bundles except the entries in `keep`, whose live documents still fetch their assets. */
export function invalidateReact(root: string, keep?: string[]) {
  tailwindOutputCache.delete(root);
  const pages = cache.get(root);
  if (!keep?.length || !pages) {
    cache.delete(root);
    if (!keep?.length) {
      assetsByPrefix.delete(root);
      compilerCache.delete(root);
    }
    return;
  }
  const set = new Set(keep);
  for (const [key, page] of pages) if (!set.has(page.file)) pages.delete(key);
}

export async function reactAsset(root: string, path: string): Promise<Blob | undefined> {
  if (path.startsWith("/__cd/react/vendor/")) return (await getVendorBundle()).assets.get(path);
  if (path.startsWith("/__cd/react/css/")) return sharedCssAssets.get(path);
  const m = PREFIX_RE.exec(path);
  if (!m) return undefined;
  const byPrefix = assetsByPrefix.get(root);
  if (!byPrefix) return undefined;
  return lruTouch(byPrefix, m[1])?.get(path);
}

export function renderReact(root: string, file: string): Promise<Bundle> {
  let pages = cache.get(root);
  if (!pages) cache.set(root, pages = new Map());
  const key = JSON.stringify(readConfig(root)) + ":" + file;
  const cached = lruTouch(pages, key);
  if (cached) return cached.result;
  const inputs = new Set<string>();
  const result: Promise<Bundle> = buildReact(root, file, undefined, undefined, false, inputs).then(bundle => {
    const first = [...bundle.assets.keys()].find(k => !k.startsWith("/__cd/react/css/") && !k.startsWith("/__cd/react/vendor/"));
    const prefix = first ? PREFIX_RE.exec(first)?.[1] : undefined;
    if (prefix) {
      let byPrefix = assetsByPrefix.get(root);
      if (!byPrefix) assetsByPrefix.set(root, byPrefix = new Map());
      lruPut(byPrefix, prefix, bundle.assets, PREFIX_CACHE_LIMIT);
    }
    // A change during the build dropped this entry: what it read may already be old.
    if (cache.get(root)?.get(key)?.result === result) previewDeps(root).record(file, inputs);
    return bundle;
  }, error => ({ html: errorDocument(error), assets: new Map() }));
  lruPut(pages, key, { file, result }, PAGE_CACHE_LIMIT);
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
  const useVendor = !output && !review;
  const vendor = useVendor ? await getVendorBundle() : null;
  const id = createHash("sha256").update(review ? file : root + file + Date.now() + Math.random()).digest("hex").slice(0, 16);
  const prefix = output?.prefix ?? `/__cd/react/${id}/`;
  const styles = existsSync(join(root, "design/styles.css")) ? `import ${JSON.stringify(join(root, "design/styles.css"))};` : "";
  const liveProps = isReactComponent(file) && useVendor;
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
      builder.onResolve({ filter: /^cdesign:/ }, args => (useVendor && VENDOR_SPECIFIERS.has(args.path))
        ? { path: args.path, external: true }
        : { path: args.path, namespace: "cdesign" });
      builder.onLoad({ filter: /.*/, namespace: "cdesign" }, args => ({ contents: args.path === "cdesign:entry" ? entrySource : runtime, loader: "js", resolveDir: root }));
      // Use cdesign's React consistently, including imports originating in the host project.
      builder.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, args => (useVendor && VENDOR_SPECIFIERS.has(args.path))
        ? { path: args.path, external: true }
        : { path: Bun.resolveSync(args.path, import.meta.dir) });
      builder.onLoad({ filter: /\.jsx$/ }, args => { throw new Error(`JSX files are not supported: ${args.path}. Use TSX.`); });
      builder.onLoad({ filter: review ? /.*/ : output ? /\.(?:[cm]?[jt]sx?|css|json|svg|png|jpe?g|webp|avif|gif|ico|woff2?|ttf|otf)$/ : /.*/ }, async args => {
        const isRuntimeDep = useVendor && args.path.startsWith(runtimeDependencies);
        const rel = relative(base, args.path).split(sep).join("/");
        const projectRel = relative(root, args.path).split(sep).join("/");
        if (!isRuntimeDep) inputs?.add(rel);
        // A review reader checks private copies itself; ordinary and export builds refuse them here.
        if (!review && !isRuntimeDep && privatePreviewFolder(root, projectRel, base)) throw blocked("a private review preview copy.");
        const media = () => /^(?:image|audio|video|font)\//.test(Bun.file(args.path).type);
        // Ordinary builds use Bun's native TSX transpiler on already-instrumented source and return non-TSX files directly.
        if (useVendor) {
          const resolveDir = dirname(args.path);
          if (args.path.endsWith(".tsx") && !args.path.includes(`${sep}node_modules${sep}`)) {
            const source = await Bun.file(args.path).text();
            if (!projectRel.startsWith("design/")) sources.push(source);
            return { contents: instrument(source, projectRel), loader: "tsx", resolveDir };
          }
          return { contents: await Bun.file(args.path).bytes(), loader: args.loader === "js" && media() ? "file" : args.loader, resolveDir };
        }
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
          return { contents: instrument(source, relative(root, args.path).split(sep).join("/")), loader: "tsx", resolveDir };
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
    if (useVendor) {
      const tw = await cachedTailwind(root, sources, bundledCss.join("\n"), base);
      assets.set(tw.url, tw.blob);
      css = `<link rel="stylesheet" href="${tw.url}">`;
    } else {
      const captureVariant = review ? (file.match(VARIANT_DIR)?.[0] ?? null) : undefined;
      assets.set(prefix + "tailwind.css", new Blob([await tailwindCss(root, sources, bundledCss.join("\n"), !!output, review, captureVariant, generated)], { type: "text/css" }));
      css = `<link rel="stylesheet" href="${prefix}tailwind.css">`;
    }
  }
  const tokens = !config.tailwind && existsSync(join(root, "design/tokens.css")) ? '<link rel="stylesheet" href="/design/tokens.css">' : "";
  const vendorTags = vendor?.headTags ?? "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${themeScript}${vendorTags}${tokens}${css}</head><body><div id="__cd-root"></div><script>window.__cdReady=false;function cdError(e){var p=document.getElementById('__cd-error')||document.createElement('pre');p.id='__cd-error';p.style.cssText='white-space:pre-wrap;color:#b91c1c;padding:24px';p.textContent=String(e);document.body.appendChild(p);window.__cdReady=true}window.addEventListener('error',e=>cdError(e.error||e.message));window.addEventListener('unhandledrejection',e=>cdError(e.reason));</script><script type="module" src="${prefix}page.js" onerror="cdError('Failed to load React preview')"></script></body></html>`;
  return { html, assets };
}
