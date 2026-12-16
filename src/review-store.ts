import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDataDir } from "./store";

/** One JSON file per review in .cdesign/reviews, so reviews outlive the daemon. Maps are tagged to survive the round trip. */
const folder = (root: string) => join(root, ".cdesign", "reviews");

export function saveReview(root: string, id: string, data: unknown) {
  try {
    ensureDataDir(root);
    mkdirSync(folder(root), { recursive: true });
    const file = join(folder(root), id + ".json");
    writeFileSync(file + ".tmp", JSON.stringify(data, (_, v) => v instanceof Map ? { $map: [...v] } : v));
    renameSync(file + ".tmp", file);
  } catch (e) {
    // A review that cannot be saved still works until the daemon stops.
    console.error(`Could not save review ${id}: ${e instanceof Error ? e.message : e}`);
  }
}

export function loadReviews<T>(root: string): T[] {
  let files: string[];
  try { files = readdirSync(folder(root)); } catch { return []; }
  return files.filter((f) => f.endsWith(".json")).flatMap((f) => {
    try { return [JSON.parse(readFileSync(join(folder(root), f), "utf8"), (_, v) => v?.$map ? new Map(v.$map) : v) as T]; }
    catch { return []; }
  });
}

export function removeReview(root: string, id: string) {
  rmSync(join(folder(root), id + ".json"), { force: true });
}
