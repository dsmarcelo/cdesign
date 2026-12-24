import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { readReviewedSource, sourceDigest } from "./review-sources";
import { blocked } from "./generated-guard";

export const REVIEW_CAPTURE_HEADER = "x-cdesign-review-capture";

export function reviewResource(path: string, method: string) {
  return (method === "GET" || method === "HEAD") &&
    (!path.startsWith("/__cd/") || /^\/__cd\/(react\/|tailwind\.css$)/.test(path));
}

export type EvidenceInputs = Map<string, string | null>;

type Bundle = { html: string; assets: Map<string, Blob> };
/**
 * Page builds shared by the captures of one review: most frames are states or sizes of the same page. It lives only as
 * long as that review's captures, since a build also depends on things no input names (new files, what a CSS plugin reads).
 */
export type ReviewBuilds = Map<string, Promise<{ bundle: Bundle; inputs: EvidenceInputs }>>;

/** Owner prefix in `_variant.json` that marks a folder as a private review preview copy. */
export const PREVIEW_OWNER = "review-preview:";
const VARIANT_FOLDER = /^design\/prototype\/variants\/[a-f0-9-]{36}\//i;

/**
 * The private review-preview folder (lower case, with trailing slash) that holds this project file, or
 * undefined. The path is normalized and also resolved through links, and the folder test ignores case,
 * so `..` segments, `./`, backslashes, case variants and symlinks name the same folder. A variant folder
 * whose metadata cannot be read counts as private (fail closed while a copy is being created). Only the
 * matching generated capture may read such a file; every other route, bundle and inspection refuses it.
 */
export function privatePreviewFolder(root: string, file: string, realRoot?: string): string | undefined {
  const paths = [posix.normalize(file.split("\\").join("/")).replace(/^(?:\.\/)+/, "")];
  try { paths.push(relative(realRoot ?? realpathSync(root), realpathSync(resolve(root, file))).split(sep).join("/")); } catch { /* missing: the normalized path decides */ }
  for (const path of paths) {
    const folder = path.match(VARIANT_FOLDER)?.[0];
    if (!folder) continue;
    try {
      const owner = JSON.parse(readFileSync(join(root, folder, "_variant.json"), "utf8"))?.owner;
      if (typeof owner === "string" && owner.startsWith(PREVIEW_OWNER)) return folder.toLowerCase();
    } catch { return folder.toLowerCase(); }
  }
}
const runtimeDependencies = resolve(import.meta.dir, "../node_modules") + sep;
/** The only installed packages a generated preview may load: the viewer's React and Tailwind runtime. */
const generatedRuntime = ["react", "react-dom", "scheduler", "tailwindcss"].map((name) => runtimeDependencies + name + sep);

export function inputVersion(root: string, file: string) {
  try { return readReviewedSource(root, file).revision; }
  catch (e) {
    if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return null;
    throw e;
  }
}

class ReviewCapture {
  readonly inputs: EvidenceInputs = new Map();
  readonly outputs = new Map<string, string>();
  readonly assets = new Map<string, Blob>();
  /** Responses of a generated-preview capture, kept to replay the preview as live code. */
  readonly served?: Map<string, { type: string; body: Buffer }>;
  error?: Error;
  /**
   * `allow` marks a generated-preview capture: HTTP assets and bundler inputs are limited to the design
   * dependencies it names, and the compilers run with module loading disabled.
   */
  constructor(readonly root: string, readonly stagedEntry?: string, readonly variantFolder?: string, readonly allow?: (file: string) => boolean, readonly builds: ReviewBuilds = new Map()) {
    if (allow) this.served = new Map();
  }

  get generatedPreview() { return !!this.allow; }

  fail(error: unknown) {
    this.error ??= error instanceof Error ? error : new Error(String(error));
  }

  private record<T>(versions: Map<string, T>, key: string, version: T) {
    if (versions.has(key) && versions.get(key) !== version)
      throw new Error(`Rendered evidence changed during capture: ${key}.`);
    versions.set(key, version);
  }

  /** Serve these exact bytes, and use the same revision verifier before and after applying edits. */
  read(file: string) {
    const folder = privatePreviewFolder(this.root, file);
    if (folder && !(this.allow && this.variantFolder?.toLowerCase() === folder)) throw blocked("a private review preview copy.");
    if (this.allow && !this.allow(file)) throw blocked(`${file.slice(0, 200)} is not a dependency of the reviewed design.`);
    try {
      const source = readReviewedSource(this.root, file);
      this.record(this.inputs, file, source.revision);
      return source.bytes;
    } catch (e) {
      if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      this.record(this.inputs, file, null);
      return null;
    }
  }

  readText = (file: string) => this.read(file)?.toString("utf8");

  readBundleInput = (absolute: string) => {
    const path = resolve(absolute);
    const file = relative(this.root, path).split(sep).join("/");
    if (!file || isAbsolute(file) || file === ".." || file.startsWith("../")) {
      // The viewer supplies React and Tailwind as installed runtime dependencies.
      if (path.startsWith(runtimeDependencies) && (!this.allow || generatedRuntime.some((dir) => path.startsWith(dir)))) return;
      if (this.allow) throw blocked("a file outside the reviewed design.");
      throw new Error(`Cannot verify a review bundle dependency outside the project: ${file}.`);
    }
    const bytes = this.read(file);
    if (!bytes) throw new Error(`A bundle input disappeared during capture: ${file}.`);
    return bytes;
  };

  /** Reuses a page build only while every file it read is unchanged, and reads those files again as this capture's own evidence. */
  async build(file: string, run: (read: (absolute: string) => Buffer | undefined) => Promise<Bundle>): Promise<Bundle> {
    const earlier = await this.builds.get(file)?.catch(() => undefined);
    if (earlier && [...earlier.inputs].every(([input, version]) => { this.read(input); return this.inputs.get(input) === version; })) return earlier.bundle;
    const inputs: EvidenceInputs = new Map();
    const next = run((absolute) => {
      const bytes = this.readBundleInput(absolute);
      if (bytes) { const input = relative(this.root, resolve(absolute)).split(sep).join("/"); inputs.set(input, this.inputs.get(input)!); }
      return bytes;
    }).then((bundle) => ({ bundle, inputs }));
    this.builds.set(file, next);
    return (await next).bundle;
  }

  generated(key: string, bytes: Buffer | string) {
    this.record(this.outputs, key, sourceDigest(bytes));
  }
}

const active = new Map<string, ReviewCapture>();

export function beginReviewCapture(root: string, stagedEntry?: string, variantFolder?: string, allow?: (file: string) => boolean, builds?: ReviewBuilds) {
  const token = randomUUID();
  const capture = new ReviewCapture(root, stagedEntry, variantFolder, allow, builds);
  active.set(token, capture);
  return { token, capture, close: () => active.delete(token) };
}

export function activeReviewCapture(root: string, token: string) {
  const capture = active.get(token);
  return capture?.root === root ? capture : undefined;
}
