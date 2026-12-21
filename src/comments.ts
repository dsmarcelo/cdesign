import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { insideProject, sourceSnippet } from "./modes";
import { snippetsFor } from "./render";
import { jsxSnippets } from "./tsx";
import type { Comment } from "./store";

export type TargetCheck = {
  detached: boolean;
  reason?: string;
  currentSnippet?: string;
};

const tagFromSnippet = (snippet: string | undefined): string | null => {
  if (!snippet) return null;
  const m = snippet.trim().match(/^<\s*([A-Za-z][A-Za-z0-9._:-]*)/);
  return m ? m[1] : null;
};

const normSpace = (s: string) => s.replace(/\s+/g, " ").trim();

function checkWithSnippet(c: Pick<Comment, "file" | "cdId" | "snippet" | "tag" | "targetText">, currentSnippet: string): TargetCheck {
  if (!currentSnippet) {
    return { detached: true, reason: `No element found at ${c.file}:${c.cdId}` };
  }
  const actualTag = tagFromSnippet(currentSnippet);
  const expectedTag = c.tag || tagFromSnippet(c.snippet);
  if (expectedTag && actualTag && expectedTag.toLowerCase() !== actualTag.toLowerCase()) {
    return {
      detached: true,
      reason: `Element at ${c.cdId} changed from <${expectedTag}> to <${actualTag}>`,
      currentSnippet,
    };
  }
  // When identifying text was captured and appeared in the original snippet, detect silent line shifts onto another element of the same tag.
  if (c.snippet && c.targetText) {
    const needle = normSpace(c.targetText).slice(0, 32);
    if (needle.length >= 3 && normSpace(c.snippet).includes(needle) && !normSpace(currentSnippet).includes(needle)) {
      return {
        detached: true,
        reason: `Element content at ${c.cdId} no longer matches`,
        currentSnippet,
      };
    }
  }
  return { detached: false, currentSnippet };
}

/**
 * Checks whether a comment's stored source position (`file` + `cdId`) still resolves to the same element.
 * Marks missing or mismatched targets as detached; never silently retargets to another line or element.
 */
export function inspectCommentTarget(root: string, c: Pick<Comment, "file" | "cdId" | "snippet" | "tag" | "targetText">): TargetCheck {
  if (!c.file || !c.cdId) return { detached: true, reason: "Missing target location" };
  if (!insideProject(root, c.file) || !existsSync(resolve(root, c.file))) {
    return { detached: true, reason: `Source file missing: ${c.file}` };
  }
  let currentSnippet = "";
  try {
    currentSnippet = sourceSnippet(root, c.file, c.cdId);
  } catch {
    return { detached: true, reason: `Could not read ${c.file}` };
  }
  return checkWithSnippet(c, currentSnippet);
}

/** Batches comment target checks so each referenced source file is read and parsed at most once. */
export function inspectCommentTargets(root: string, comments: Pick<Comment, "file" | "cdId" | "snippet" | "tag" | "targetText">[]): TargetCheck[] {
  const idsByFile = new Map<string, Set<string>>();
  for (const c of comments) {
    if (!c.file || !c.cdId) continue;
    let set = idsByFile.get(c.file);
    if (!set) idsByFile.set(c.file, set = new Set());
    set.add(c.cdId);
  }
  const fileState = new Map<string, { error?: string; snippets?: Map<string, string> }>();
  for (const [file, ids] of idsByFile) {
    if (!insideProject(root, file) || !existsSync(resolve(root, file))) {
      fileState.set(file, { error: `Source file missing: ${file}` });
      continue;
    }
    try {
      const source = readFileSync(resolve(root, file), "utf8");
      const snippets = file.endsWith(".tsx") ? jsxSnippets(source, ids, 600, file) : snippetsFor(source, ids, 600);
      fileState.set(file, { snippets });
    } catch {
      fileState.set(file, { error: `Could not read ${file}` });
    }
  }
  return comments.map((c) => {
    if (!c.file || !c.cdId) return { detached: true, reason: "Missing target location" };
    const state = fileState.get(c.file);
    if (!state || state.error) return { detached: true, reason: state?.error ?? `Could not read ${c.file}` };
    return checkWithSnippet(c, state.snippets?.get(c.cdId) ?? "");
  });
}
