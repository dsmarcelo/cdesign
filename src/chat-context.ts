import { sourceSnippet, insideProject } from "./modes";
import { MAX_NOTES } from "./review-notes";
import { isReactComponent } from "./previews";
import { readComments } from "./store";
import { ChatError } from "./chat";

/** One piece of design context sent with a chat message. Everything is re-derived from the project on the server; the client only names what it wants. */
export type ContextRef =
  | { kind: "page"; file: string }
  | { kind: "element"; file: string; cdId: string; selector: string; tag: string; snippet: string }
  | { kind: "component"; file: string; name: string }
  | { kind: "comment"; id: string; file: string; cdId: string; selector?: string; text: string; snippet: string };

export type ElementPick = { kind: "element"; file: string; cdId: string; selector: string; tag: string; text?: string };
export type ComponentPick = { kind: "component"; file: string; name: string };
/** What a viewer tab has selected: one element on a page, or (in the Components space) up to MAX_PICKS components and elements. */
export type SheetPick = ElementPick | ComponentPick;
export type TabState = { file: string | null; selection: Omit<ElementPick, "kind"> | null; selections?: SheetPick[] };
export type ChipState = "ok" | "missing" | "stale";

const ID = /^\d+:\d+$/;
export const MAX_PICKS = 20;
const MAX_COMMENTS = MAX_NOTES, MAX_FILE = 300;
const str = (v: unknown, max = MAX_FILE) => (typeof v === "string" && v.length <= max ? v : "");
const nameOf = (file: string) => file.split("/").pop()!.replace(/\.tsx$/, "");
export const pickKey = (p: SheetPick) => p.kind === "component" ? "component:" + p.file : `element:${p.file}:${p.cdId}`;

/** Where a pick stands now: its file may be gone, or its element id may no longer exist after an edit. */
function pickState(root: string, p: SheetPick): ChipState {
  if (!insideProject(root, p.file)) return "missing";
  if (p.kind === "component") return isReactComponent(p.file) ? "ok" : "missing";
  return ID.test(p.cdId) && sourceSnippet(root, p.file, p.cdId) ? "ok" : "stale";
}

/**
 * Parses picks sent by the viewer or a chat message. Shape errors and more than MAX_PICKS are 400; with `strict`,
 * a missing file or a stale element id is 409 with the reason, so nothing foreign or outdated is stored or sent. Keys in `kept`
 * (picks the tab already holds) are only shape-checked.
 */
export function parsePicks(root: string, raw: unknown, strict: boolean, kept = new Set<string>()): SheetPick[] {
  if (!Array.isArray(raw)) throw new ChatError(400, "selections must be an array");
  if (raw.length > MAX_PICKS) throw new ChatError(400, `Select at most ${MAX_PICKS} components and elements`);
  const out: SheetPick[] = [], seen = new Set<string>();
  for (const r of raw as Record<string, unknown>[]) {
    const file = str(r?.file);
    let pick: SheetPick;
    if (r?.kind === "component") {
      if (!file) throw new ChatError(400, "A selected component is not valid");
      pick = { kind: "component", file, name: nameOf(file) };
    } else if (r?.kind === "element" || r?.kind === undefined) {
      const cdId = str(r?.cdId, 20);
      if (!file || !ID.test(cdId)) throw new ChatError(400, "A selected element is not valid");
      pick = { kind: "element", file, cdId, selector: str(r?.selector, 500), tag: str(r?.tag, 40), ...(typeof r?.text === "string" ? { text: r.text.slice(0, 200) } : {}) };
    } else throw new ChatError(400, "A selection must be a component or an element");
    const key = pickKey(pick);
    if (seen.has(key)) continue; // picked twice is picked once
    seen.add(key);
    if (strict && !kept.has(key)) { // a pick already kept may have gone stale since; it stays (shown, not sent) so the rest can still change
      const state = pickState(root, pick);
      const what = pick.kind === "component" ? `component ${pick.file}` : `element ${pick.file}:${pick.cdId}`;
      if (state === "missing") throw new ChatError(409, `The selected ${what} no longer exists in this project. Remove it from the message or select it again.`);
      if (state === "stale") throw new ChatError(409, `The selected ${what} no longer exists (the file changed). Remove it from the message or select it again.`);
    }
    out.push(pick);
  }
  return out;
}

/** A tab's picks: the multi-selection when there is one, otherwise its single page selection. */
export const tabPicks = (tab: TabState | null): SheetPick[] =>
  tab?.selections?.length ? tab.selections : tab?.selection ? [{ kind: "element", ...tab.selection }] : [];

/** What the composer shows as chips for one viewer tab: the page it has open and its selection, each with a visible recoverable state. */
export function contextChips(root: string, tab: TabState | null) {
  const page = tab?.file ? { file: tab.file, state: (insideProject(root, tab.file) ? "ok" : "missing") as ChipState } : null;
  const selections = tabPicks(tab).map((p) => ({ ...p, ...(p.kind === "element" ? { text: (p.text ?? "").slice(0, 80) } : {}), state: pickState(root, p) }));
  const last = [...selections].reverse().find((p) => p.kind === "element");
  const selection = last ? (({ kind: _, ...rest }) => rest)(last) : null; // the single-element shape older clients read
  return { page, selection, selections };
}

/** Validates the context a message names against this project and returns the snapshot to record and send. Anything missing or stale is refused with the reason, so nothing foreign or outdated reaches the agent. */
export function resolveContext(root: string, raw: unknown): ContextRef[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ChatError(400, "context must be an object");
  const c = raw as Record<string, unknown>;
  const out: ContextRef[] = [];
  const page = c.page;
  if (page !== undefined && page !== null) {
    const file = str((page as any)?.file);
    if (!file) throw new ChatError(400, "The page in the context is not valid");
    if (!insideProject(root, file)) throw new ChatError(409, `The page "${file}" no longer exists in this project. Remove it from the message or open another page.`);
    out.push({ kind: "page", file });
  }
  /** `selections` (the Components space) and the single `selection` both attach picks; together they still count against MAX_PICKS. */
  if (c.selections != null && !Array.isArray(c.selections)) throw new ChatError(400, "selections must be an array");
  if (c.selection != null && typeof c.selection !== "object") throw new ChatError(400, "The selected element in the context is not valid");
  const picks = [...(c.selection != null ? [{ kind: "element", ...(c.selection as object) }] : []), ...((c.selections as unknown[] | null | undefined) ?? [])];
  for (const pick of parsePicks(root, picks, true)) {
    if (pick.kind === "component") out.push({ kind: "component", file: pick.file, name: pick.name });
    else out.push({ kind: "element", file: pick.file, cdId: pick.cdId, selector: pick.selector, tag: pick.tag, snippet: sourceSnippet(root, pick.file, pick.cdId) });
  }
  if (c.comments !== undefined) {
    if (!Array.isArray(c.comments) || c.comments.length > MAX_COMMENTS) throw new ChatError(400, `Attach at most ${MAX_COMMENTS} comments`);
    const known = readComments(root);
    const seen = new Set<string>();
    for (const id of c.comments) {
      if (typeof id !== "string" || seen.has(id)) continue; // a comment attached twice is attached once
      seen.add(id);
      const cm = known.find((k) => k.id === id);
      if (!cm) throw new ChatError(409, "A comment you attached no longer exists. Remove it from the message.");
      out.push({ kind: "comment", id: cm.id, file: cm.file, cdId: cm.cdId, ...(cm.selector ? { selector: cm.selector } : {}), text: cm.text, snippet: cm.snippet });
    }
  }
  return out;
}

/** The text the agent receives: the user's message plus a compact block that locates the design (files, element ids, source snippets) without pasting unrelated files. */
export function withContext(text: string, refs: ContextRef[]): string {
  if (!refs.length) return text;
  const lines = ["", "---", "cdesign context (what the user is looking at; element ids are data-cd-id \"line:col\" of the start tag in that file):"];
  for (const r of refs) {
    if (r.kind === "page") lines.push(`- Open page: ${r.file}`);
    else if (r.kind === "component") lines.push(`- Selected component: ${r.name} (${r.file}); edit the component itself`);
    else if (r.kind === "element") lines.push(`- Selected element: ${r.file} at ${r.cdId}${r.tag ? ` <${r.tag}>` : ""}${r.selector ? `, selector ${r.selector}` : ""}\n  ${r.snippet.replace(/\n/g, "\n  ")}`);
    else lines.push(`- Comment ${r.id} on ${r.file} at ${r.cdId}: ${JSON.stringify(r.text)}${r.selector ? `, selector ${r.selector}` : ""}\n  ${r.snippet.replace(/\n/g, "\n  ")}`);
  }
  const comments = refs.filter((r) => r.kind === "comment");
  if (comments.length) lines.push(`Each comment above is a change the user asks for on that element. Apply all ${comments.length} of them, editing only what each needs, then run \`cdesign resolve ${comments.map((c) => c.id).join(" ")}\` to mark them done.`);
  lines.push("Always edit the shared component itself so the fix applies everywhere it is used — never override or patch a single instance at its call site unless specifically removing an item from that instance. Edit only what the request needs; run `cdesign context for <file>` if you need the design guidance for a file.");
  return text + "\n" + lines.join("\n");
}
