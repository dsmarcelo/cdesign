/** Which rendered elements a saved note (viewer comment) refers to. Shared by the daemon and the viewer: keep it free of Node imports. */
export type NoteTarget = { file: string; cdId: string; uses?: string[]; page?: string };

export const MAX_NOTES = 20; // the most comments one chat turn can carry, so a handed-off review can always attach all of its notes

/** A note saved with a page hint belongs to that page in that exact URL state (no hash = the page's default state). */
export function noteOnPage(note: NoteTarget, framePage: string) {
  if (!note.page) return true;
  const [file, ...hash] = note.page.split("#");
  const [frameFile, ...frameHash] = framePage.split("#");
  return file === frameFile && hash.join("#") === frameHash.join("#");
}

/** `uses` separates one occurrence of a shared component from its other call sites. */
export function noteOnNode(note: NoteTarget, node: { file: string; cdId: string; uses: string[] }) {
  return node.file === note.file && node.cdId === note.cdId &&
    (!note.uses?.length || (note.uses.length === node.uses.length && note.uses.every((use, i) => use === node.uses[i])));
}

/** The page file a note was made on: its outermost call site (`uses` runs innermost to outermost), else the element's own file. */
export function noteHome(note: NoteTarget) {
  return note.uses?.at(-1)?.match(/^(.*):\d+:\d+$/)?.[1] ?? note.page?.split("#")[0] ?? note.file;
}

/**
 * Frames to look for a note in, nearest first: the saved page and state, then that page's default state, then its
 * other states. Only when no frame shows the note's page at all is every frame a candidate. A review captures and
 * searches one tier at a time and stops at the first tier where the note is found, so one comment never pulls in
 * unrelated screens or every state that happens to render the same element.
 */
export function noteTiers<F extends { page: string }>(note: NoteTarget, frames: F[]): F[][] {
  const home = noteHome(note);
  const ofHome = frames.filter((f) => f.page.split("#")[0] === home);
  const tiers = [
    note.page ? frames.filter((f) => noteOnPage(note, f.page)) : [],
    ofHome.filter((f) => !f.page.includes("#")),
    ofHome,
    ofHome.length ? [] : frames,
  ];
  const seen = new Set<F>();
  return tiers.map((tier) => tier.filter((f) => !seen.has(f) && seen.add(f))).filter((tier) => tier.length);
}
