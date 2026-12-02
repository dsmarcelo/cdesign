import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

export const sourceDigest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const identity = (stat: Stats) => `${stat.dev}:${stat.ino}`;
const stable = (a: Stats, b: Stats) => identity(a) === identity(b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

/** Bind the bytes to the file that supplied them. Reject symlinks and replacements with identical bytes. */
export function readReviewedSource(root: string, file: string) {
  const base = realpathSync(root);
  const path = resolve(base, file);
  const changed = () => new Error(`${file} changed or was replaced. Run a fresh review.`);
  if (isAbsolute(file) || !path.startsWith(base + sep) || realpathSync(path) !== path) throw changed();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw changed();
    const bytes = readFileSync(fd);
    if (!stable(before, fstatSync(fd)) || !stable(before, lstatSync(join(base, file))) || realpathSync(path) !== path) throw changed();
    return { bytes, text: bytes.toString("utf8"), revision: `${identity(before)}:${sourceDigest(bytes)}`, mode: before.mode };
  } finally { closeSync(fd); }
}
