/**
 * Which source files each preview entry was last rendered from, so a file change reloads only the frames that used it.
 * Everything uncertain (unknown file, directory, global style or token) forgets all entries: the full refresh.
 * Entries that failed to build are never recorded, so they are retried on every change.
 */
import { statSync } from "node:fs";
import { join } from "node:path";

/** Editor and atomic-write scratch files: they come and go around a save of the real file. */
const SCRATCH = /(~|\.sw[a-p]x?|\.tmp(\.[\w.-]+)?)$|(^|\/)(4913|\.#[^/]*|\.goutputstream-[^/]*)$/;
const GLOBAL = /\.css$|^design\/(cdesign|tokens)\.json$/;

export class PreviewDeps {
  private entries = new Map<string, Set<string>>();
  /** Every input ever recorded: a second event for one save must not look like an unknown file. */
  private known = new Set<string>();
  /** Entries untouched since the current burst of changes began; unset between bursts. */
  private burst?: Set<string>;

  record(entry: string, inputs: Iterable<string>) {
    const set = new Set([entry, ...inputs]);
    for (const file of set) this.known.add(file);
    this.entries.set(entry, set);
  }
  private drop(entry: string) {
    this.entries.delete(entry);
    this.burst!.delete(entry);
  }
  /** Applies one changed project-relative path. False when it cannot matter to any preview. */
  change(root: string, path: string): boolean {
    if (SCRATCH.test(path) && !this.known.has(path)) return false;
    this.burst ??= new Set(this.entries.keys());
    let directory = false, deleted = false;
    try { directory = statSync(join(root, path)).isDirectory(); } catch { deleted = true; }
    if (directory || GLOBAL.test(path) || !this.known.has(path)) for (const entry of this.entries.keys()) this.drop(entry);
    else for (const [entry, inputs] of this.entries) if (inputs.has(path)) this.drop(entry);
    // Recreating it may change what a page resolves to (a missing-component placeholder), so it becomes unknown.
    if (deleted) this.known.delete(path);
    return true;
  }
  /**
   * Ends a burst: the entries whose open documents are still right. One rendered during the burst is left out, because
   * another document of it may predate the change.
   */
  flush(): string[] {
    const keep = [...(this.burst ?? this.entries.keys())];
    this.burst = undefined;
    return keep;
  }
  /** Entries no change has touched since they were rendered. */
  current(): string[] { return [...this.entries.keys()]; }
}

const projects = new Map<string, PreviewDeps>();
export function previewDeps(root: string): PreviewDeps {
  let deps = projects.get(root);
  if (!deps) projects.set(root, deps = new PreviewDeps());
  return deps;
}
export function forgetPreviewDeps(root: string) { projects.delete(root); }
