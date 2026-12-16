import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { ensureDataDir } from "./store";

/**
 * A generated review preview as a small static site: the exact responses its verified renders were served,
 * replayed on an origin of its own (`rp-<key>.<project>.localhost`). The viewer can then show live,
 * responsive code while that code can reach neither the viewer, the project API nor the network.
 */
export type SiteFiles = Map<string, { type: string; body: Buffer }>;

export const PREVIEW_HOST = /^rp-([a-f0-9]{20})\.(.+)\.localhost$/;
const KEY = /^[a-f0-9]{20}$/;
const folder = (root: string) => join(root, ".cdesign", "review-previews");
/** The only thing generated code may tell the viewer: that O (show the original) was pressed inside it. */
const KEY_RELAY = `<script>for(const t of["keydown","keyup"])addEventListener(t,e=>{if(e.key.toLowerCase()==="o"&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.target.closest?.("input,textarea,select,[contenteditable]"))parent.parent.postMessage({cd:"preview-key",type:t,repeat:e.repeat},"*")})</script>`;
const DOCUMENT_CSP = "sandbox allow-scripts allow-same-origin; default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'";

/** `code` holds the changed sources by original project path, so implementing the finding can reuse them. */
export function saveSite(root: string, entry: string, files: SiteFiles, code: Map<string, string>) {
  const key = randomBytes(10).toString("hex");
  ensureDataDir(root);
  mkdirSync(folder(root), { recursive: true });
  writeFileSync(join(folder(root), key + ".json"), JSON.stringify({ entry, files: [...files].map(([path, f]) => [path, f.type, f.body.toString("base64")]) }));
  for (const [path, text] of code) {
    const safe = posix.normalize(path);
    if (safe.startsWith("..") || safe.startsWith("/")) continue;
    const target = join(folder(root), key + ".code", safe);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  return key;
}

/** Changed source files of a preview, relative to the project. */
export function siteCode(root: string, key: string): string[] {
  if (!KEY.test(key)) return [];
  try {
    return readdirSync(join(folder(root), key + ".code"), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile()).map((e) => posix.join(".cdesign/review-previews", key + ".code", e.parentPath.slice(join(folder(root), key + ".code").length), e.name));
  } catch { return []; }
}

export function pruneSites(root: string, keep: Set<string>) {
  let names: string[];
  try { names = readdirSync(folder(root)); } catch { return; }
  for (const name of names) if (!keep.has(name.split(".")[0])) rmSync(join(folder(root), name), { recursive: true, force: true });
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * `/` is a script-free wrapper: its `frame-src 'self'` keeps the preview from navigating itself to any
 * other origin. `?h=` carries the frame's URL state into the preview's hash.
 */
export function siteResponse(root: string, key: string, url: URL, method: string): Response {
  const missing = () => new Response("not found", { status: 404 });
  if (method !== "GET" && method !== "HEAD") return new Response("forbidden", { status: 403 });
  let site: { entry: string; files: [string, string, string][] };
  try { site = JSON.parse(readFileSync(join(folder(root), key + ".json"), "utf8")); } catch { return missing(); }
  const path = decodeURIComponent(url.pathname);
  if (path === "/") {
    const hash = url.searchParams.get("h");
    const src = site.entry.split("/").map(encodeURIComponent).join("/") + (hash ? "#" + hash : "");
    return new Response(`<!doctype html><meta charset="utf-8"><style>html,body,iframe{display:block;width:100%;height:100%;margin:0;border:0}</style><iframe src="${escape(src)}" sandbox="allow-scripts allow-same-origin" title="Preview"></iframe>`,
      { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'" } });
  }
  const file = site.files.find(([p]) => p === path);
  if (!file) return missing();
  const [, type, base64] = file;
  let body: Buffer<ArrayBufferLike> = Buffer.from(base64, "base64");
  // Every response carries the policy, so navigating the preview to another replayed document keeps it.
  const headers: Record<string, string> = { "content-type": type, "cache-control": "no-store", "content-security-policy": DOCUMENT_CSP };
  if (path === site.entry) {
    const html = body.toString("utf8");
    body = Buffer.from(/<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (head) => head + KEY_RELAY) : KEY_RELAY + html);
  }
  return new Response(Uint8Array.from(body), { headers });
}
