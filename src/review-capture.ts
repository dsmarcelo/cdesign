import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { readReviewedSource, sourceDigest } from "./review-sources";

export const REVIEW_CAPTURE_HEADER = "x-cdesign-review-capture";

export function reviewResource(path: string, method: string) {
  return (method === "GET" || method === "HEAD") &&
    (!path.startsWith("/__cd/") || /^\/__cd\/(react\/|tailwind\.css$)/.test(path));
}

export type EvidenceInputs = Map<string, string | null>;
const runtimeDependencies = resolve(import.meta.dir, "../node_modules") + sep;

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
  error?: Error;
  constructor(readonly root: string, readonly stagedEntry?: string, readonly variantFolder?: string) {}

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
      if (path.startsWith(runtimeDependencies)) return;
      throw new Error(`Cannot verify a review bundle dependency outside the project: ${file}.`);
    }
    const bytes = this.read(file);
    if (!bytes) throw new Error(`A bundle input disappeared during capture: ${file}.`);
    return bytes;
  };

  generated(key: string, bytes: Buffer | string) {
    this.record(this.outputs, key, sourceDigest(bytes));
  }
}

const active = new Map<string, ReviewCapture>();

export function beginReviewCapture(root: string, stagedEntry?: string, variantFolder?: string) {
  const token = randomUUID();
  const capture = new ReviewCapture(root, stagedEntry, variantFolder);
  active.set(token, capture);
  return { token, capture, close: () => active.delete(token) };
}

export function activeReviewCapture(root: string, token: string) {
  const capture = active.get(token);
  return capture?.root === root ? capture : undefined;
}
