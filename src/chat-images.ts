import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, ensureDataDir } from "./store";
import { ChatError } from "./chat";

/**
 * Images attached to chat messages: uploaded once, kept under the gitignored project state, and named only by daemon-made ids.
 * Claude takes at most 5 MB per image and 32 MB per request (base64 adds a third), so a message stays well under both.
 */
export const MAX_IMAGE = 5 * 1024 * 1024;
export const MAX_IMAGES = 8;
const MAX_TOTAL = 20 * 1024 * 1024;
export type ChatImage = { id: string; mime: string; path: string };

const ID = /^[a-z0-9]{16}\.(png|jpg|gif|webp)$/;
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
/** A day is long enough for any draft; older uploads that no message references are pruned on the next upload. */
const ORPHAN_MS = 24 * 3600 * 1000;

const dir = (root: string) => join(dataDir(root), "chat-images");
const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");

/** The type comes from the bytes, never from the request's content-type, so nothing else is stored or served as an image. */
function sniff(b: Uint8Array): string | null {
  const at = (i: number, ...v: number[]) => v.every((x, j) => b[i + j] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (at(0, 0xff, 0xd8, 0xff)) return "jpg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "webp";
  return null;
}

export function saveImage(root: string, bytes: Uint8Array, keep: Set<string>): { id: string; mime: string } {
  if (!bytes.length) throw new ChatError(400, "The image is empty");
  if (bytes.length > MAX_IMAGE) throw new ChatError(413, `Images can be at most ${MAX_IMAGE / 1024 / 1024} MB`);
  const ext = sniff(bytes);
  if (!ext) throw new ChatError(415, "Only PNG, JPEG, GIF and WebP images can be attached");
  ensureDataDir(root);
  mkdirSync(dir(root), { recursive: true });
  prune(root, keep);
  const id = `${rid()}.${ext}`;
  writeFileSync(join(dir(root), id), bytes);
  return { id, mime: MIME[ext] };
}

/** The stored file for an id, or null; the id is checked against the pattern first, so it can never name a path outside the folder. */
export function imageFile(root: string, id: string): { path: string; mime: string } | null {
  if (!ID.test(id)) return null;
  const path = join(dir(root), id);
  return existsSync(path) ? { path, mime: MIME[id.split(".")[1]] } : null;
}

/** Validates the image ids a message names; anything unknown is refused with the reason rather than silently dropped. */
export function resolveImages(root: string, raw: unknown): ChatImage[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ChatError(400, "images must be a list");
  if (raw.length > MAX_IMAGES) throw new ChatError(400, `A message can carry at most ${MAX_IMAGES} images`);
  const ids = [...new Set(raw)];
  const out = ids.map((id) => {
    const f = typeof id === "string" ? imageFile(root, id) : null;
    if (!f) throw new ChatError(400, "An attached image is no longer available; attach it again");
    return { id: id as string, ...f };
  });
  if (out.reduce((n, i) => n + statSync(i.path).size, 0) > MAX_TOTAL) throw new ChatError(413, `The images in one message can total at most ${MAX_TOTAL / 1024 / 1024} MB`);
  return out;
}

export function removeImages(root: string, ids: Iterable<string>) {
  for (const id of ids) if (ID.test(id)) rmSync(join(dir(root), id), { force: true });
}

function prune(root: string, keep: Set<string>) {
  const now = Date.now();
  for (const f of readdirSync(dir(root))) {
    if (!ID.test(f) || keep.has(f)) continue;
    try { if (now - statSync(join(dir(root), f)).mtimeMs > ORPHAN_MS) rmSync(join(dir(root), f), { force: true }); } catch { /* already gone */ }
  }
}
