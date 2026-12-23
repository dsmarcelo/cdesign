import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { tsxInfo } from "./tsx";

export const GENERATED_PREVIEW_MARKER = "// @cdesign-generated-preview";

export const isPreview = (name: string) => name.endsWith(".preview.tsx");
/** `x/Button.tsx` -> `x/previews/Button.preview.tsx` */
export const previewOf = (rel: string) => rel.replace(/(^|\/)([^/]+)\.tsx$/, "$1previews/$2.preview.tsx");
/** `x/previews/Button.preview.tsx` -> `x/Button.tsx` */
export const sourceOfPreview = (rel: string) => rel.replace(/(^|\/)previews\/([^/]+)\.preview\.tsx$/, "$1$2.tsx");

export const isReactComponent = (file: string) => /^design\/(components|features)\//.test(file) && file.endsWith(".tsx")
  && !file.includes("/previews/") && !isPreview(file) && !file.split("/").pop()!.startsWith("_");

/** Inline examples take precedence; existing sidecars remain valid entries. */
export function componentPreview(root: string, file: string, inlinePreview?: boolean): { file: string; inline: boolean } | undefined {
  if (inlinePreview ?? tsxInfo(readFileSync(join(root, file), "utf8"), file).preview) return { file, inline: true };
  const sidecar = previewOf(file);
  if (existsSync(join(root, sidecar))) return { file: sidecar, inline: false };
}

export function isGeneratedPreview(root: string, sidecar: string): boolean {
  const full = join(root, sidecar);
  if (!existsSync(full)) return false;
  return readFileSync(full, "utf8").startsWith(GENERATED_PREVIEW_MARKER);
}

/**
 * Saving temporary props is only allowed when it creates a new sidecar or updates a cdesign-generated one.
 * Hand-written inline `Preview` exports and hand-written sidecars are never overwritten.
 */
export function previewSaveTarget(root: string, file: string, inlinePreview?: boolean): { file: string; kind: "create" | "update" } | { blocked: string } {
  if (inlinePreview ?? tsxInfo(readFileSync(join(root, file), "utf8"), file).preview) {
    return { blocked: "Hand-written inline Preview — edit in source." };
  }
  const sidecar = previewOf(file);
  if (existsSync(join(root, sidecar))) {
    if (isGeneratedPreview(root, sidecar)) return { file: sidecar, kind: "update" };
    return { blocked: "Hand-written sidecar preview — edit in source." };
  }
  return { file: sidecar, kind: "create" };
}

export function saveGeneratedPreview(root: string, file: string, componentName: string, props: Record<string, string | boolean>): { previewFile: string } {
  if (!isReactComponent(file)) throw new Error("Not a React component.");
  const target = previewSaveTarget(root, file);
  if ("blocked" in target) throw new Error(target.blocked);
  const sidecar = target.file;
  const rel = relative(dirname(join(root, sidecar)), join(root, file)).split(sep).join("/").replace(/\.tsx$/, "");
  const importPath = rel.startsWith(".") ? rel : "./" + rel;
  const attrs = Object.entries(props)
    .filter(([k]) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k))
    .map(([k, v]) => (typeof v === "boolean" ? (v ? k : `${k}={false}`) : `${k}={${JSON.stringify(v)}}`))
    .join(" ");
  const jsx = attrs ? `<${componentName} ${attrs} />` : `<${componentName} />`;
  const source = `${GENERATED_PREVIEW_MARKER}\nimport ${componentName} from ${JSON.stringify(importPath)};\n\nexport default function Preview() {\n  return <div style={{ padding: 16 }}>${jsx}</div>;\n}\n`;
  mkdirSync(dirname(join(root, sidecar)), { recursive: true });
  writeFileSync(join(root, sidecar), source);
  return { previewFile: sidecar };
}
