import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DesignReview } from "../src/design-review";
import { beginReviewCapture, inputVersion, privatePreviewFolder } from "../src/review-capture";
import { imageFile, saveImage } from "../src/chat-images";
import { addFrame, baseFile, listFlows, readFlow, stackFrame, updateFlow } from "../src/flows";
import { parsePreviewEdits, PREVIEW_COPY_CHARS, PREVIEW_FILE_CHARS, PREVIEW_TOO_LARGE, PREVIEW_TURN_CHARS, previewCopy, type PreviewCopy } from "../src/review-preview-edits";
import { reportMissingElement } from "../ui/Review";
import { createReviewVariants, discardVariant, promoteVariant, publishTakes, variantFoldersInFrames, visibleVariantEntry } from "../src/review-variants";
import { previewPending, type ReviewSession } from "../src/review-contract";

/** Automatic review previews against a stub read-only agent and stub captures: no provider or browser runs, every fixture is a temp project. */

const page = "design/pages/Root.tsx";
const tsx = (body: string) => `export default () =>\n${body};\n`;
const source = tsx("<main><button>Reviewed</button></main>");
const elementId = JSON.stringify([page, "2:7", [], 1, [null, null, null, "Reviewed"]]);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

type Copy = { copy: number; suggestion: string; problem?: string; files: { path: string; content: string }[] };
type Turn = { copies: Copy[]; repair: boolean; prompt: string };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-previews-"));
  roots.push(root);
  fs.mkdirSync(join(root, "design/pages"), { recursive: true });
  fs.mkdirSync(join(root, "design/flows"), { recursive: true });
  fs.writeFileSync(join(root, page), source);
  fs.writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));
  fs.writeFileSync(join(root, "design/flows/main.json"), JSON.stringify({ title: "Main", frames: [{ id: "root", page, x: 0, y: 0, w: 430, h: 700 }] }));
  const turns: Turn[] = [];
  let reply = "[]";
  /** Answers one preview turn: the files to return per copy number. */
  let edit: (turn: Turn, n: number) => unknown = () => ({ copies: [] });
  let gate: Promise<void> | null = null;
  const chat = {
    busy: false,
    isStagedEntry: () => false,
    task: () => { throw new Error("Review previews must never start an editing chat turn."); },
    review: (_: unknown, job: (turn: (prompt: string) => Promise<string>) => Promise<unknown>) => job(async (prompt) => {
      if (!prompt.startsWith("Edit review preview copies")) return reply;
      const turn = { copies: JSON.parse(prompt.split("Copies JSON:\n")[1]), repair: prompt.includes("\nRepair:"), prompt };
      turns.push(turn);
      if (gate) await gate;
      const answer = edit(turn, turns.length);
      return typeof answer === "string" ? answer : JSON.stringify(answer);
    }),
  };
  const review = new DesignReview(root, chat as any);
  /** Each generated capture's guard: its abort signal and the design files it may read. */
  const guards: { signal: AbortSignal; allow: (file: string) => boolean }[] = [];
  /**
   * The screenshot stands for what renders: the button text. "BROKEN" renders with a runtime error,
   * "DIAGNOSTIC" fails to build with raw compiler output, and "HANG" never finishes until aborted.
   */
  (review as any).capture = async (_: string, frame: any, _inspect: boolean, _validate: boolean, guard?: { signal: AbortSignal; allow: (file: string) => boolean }) => {
    if (guard) guards.push(guard);
    const text = fs.readFileSync(join(root, baseFile(frame.page)), "utf8");
    if (text.includes("HANG")) {
      await new Promise((ok) => guard!.signal.addEventListener("abort", ok, { once: true }));
      return { ...frame, error: "The capture was stopped.", nodes: [] };
    }
    if (text.includes("DIAGNOSTIC")) return { ...frame, error: "Build failed: DIAGNOSTIC at /private/path/secret.tsx:1", nodes: [] };
    const label = /<button>(.*?)<\/button>/.exec(text)?.[1] ?? "";
    const image = saveImage(root, Buffer.concat([PNG, Buffer.from(label)]), new Set()).id;
    return { ...frame, image, issues: text.includes("BROKEN") ? ["Runtime error: boom"] : [], inputs: new Map([[baseFile(frame.page), inputVersion(root, baseFile(frame.page))]]),
      nodes: [{ id: elementId, file: page, cdId: "2:7", uses: [], tag: "button", text: "Reviewed", styles: { color: "#111111" } }] };
  };
  /** Replace the button text in the listed copies (copy numbers start at 1). */
  const change = (turn: Turn, which: number[], label = (c: Copy) => "Changed " + c.copy) => ({ copies: turn.copies.filter((c) => which.includes(c.copy)).map((c) => ({
    copy: c.copy, files: [{ path: c.files[0].path, content: c.files[0].content.replace(/<button>.*?<\/button>/, `<button>${label(c)}</button>`) }] })) });
  return {
    root, review, turns, change, guards,
    set reply(v: unknown) { reply = JSON.stringify(v); },
    set edit(fn: (turn: Turn, n: number) => unknown) { edit = fn; },
    /** Replace the entry file of the listed copies with this content. */
    write: (turn: Turn, which: number[], content: string) => ({ copies: turn.copies.filter((c) => which.includes(c.copy))
      .map((c) => ({ copy: c.copy, files: [{ path: c.files[0].path, content }] })) }),
    hold() { let open!: () => void; gate = new Promise((r) => (open = r)); return () => { gate = null; open(); }; },
  };
}

const structural = (n: number, frameId = "root") => ({ kind: "structural", frameId, elementId, evidence: "evidence " + n, impact: "impact " + n,
  correction: "Restructure option " + n, verification: "check " + n, priority: 5 - (n % 5), relatedFrameIds: [] });
const inline = { frameId: "root", elementId, evidence: "low contrast", impact: "hard to read", correction: "Use a stronger red",
  verification: "button is red", priority: 5, relatedFrameIds: [], operation: { scope: "element", changes: [{ prop: "color", value: "#b91c1c" }] } };

async function until<T>(read: () => T, ok: (v: T) => boolean, label: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error("Timed out waiting for " + label + ": " + JSON.stringify(v, null, 1).slice(0, 2000));
    await Bun.sleep(10);
  }
}

const settledAll = (s: ReviewSession) => s.findings.every((f) => !f.generated || ["ready", "failed"].includes(f.generated.status));
/** What the stub screenshot rendered: the button text after the magic bytes. */
const shown = (root: string, image?: string) => image ? fs.readFileSync(imageFile(root, image)!.path).subarray(PNG.length).toString() : "";
/** Previews leave no trace on boards: the frame keeps no stack and no other flow appears. */
const untouchedBoards = (root: string) => {
  expect(listFlows(root).map((f) => f.id)).toEqual(["main"]);
  expect(readFlow(root, "main").frames).toEqual([{ id: "root", page, x: 0, y: 0, w: 430, h: 700 }]);
};
const variantFolders = (root: string) => fs.existsSync(join(root, "design/prototype/variants")) ? fs.readdirSync(join(root, "design/prototype/variants")) : [];

test("flow review previews every suggestion in read-only batches of four, keeps good copies when one fails, and retries", async () => {
  const t = fixture();
  t.reply = [inline, ...[1, 2, 3, 4, 5].map((n) => structural(n))];
  // First batch: copy 3 gets no edits, also on its repair turn. Everything else is edited.
  t.edit = (turn, n) => n === 1 ? t.change(turn, [1, 2, 4]) : n === 2 ? { copies: [] } : t.change(turn, turn.copies.map((c) => c.copy));
  const { id } = t.review.start("http://unused", { flowId: "main" });
  let s = await until(() => t.review.read(id), (v) => v.status === "complete" && settledAll(v) && t.turns.length === 3, "two preview batches");

  expect(s.findings).toHaveLength(6);
  const direct = s.findings.find((f) => f.operation)!;
  expect(direct.generated).toBeUndefined(); // simulated in place
  const generated = s.findings.filter((f) => f.generated);
  expect(generated).toHaveLength(5);
  // Batch of four, its repair turn for the copy without edits only, then the fifth finding.
  expect(t.turns.map((x) => [x.copies.length, x.repair])).toEqual([[4, false], [1, true], [1, false]]);
  // Each copy carries only its own suggestion and its own files.
  const first = t.turns[0].copies;
  first.forEach((c) => expect(generated.some((f) => f.correction === c.suggestion)).toBe(true));
  expect(new Set(first.flatMap((c) => c.files.map((f) => f.path.split("/").slice(0, 4).join("/")))).size).toBe(4);
  expect(first.every((c) => c.files.every((f) => f.path.startsWith("design/prototype/variants/")))).toBe(true);
  expect(t.turns[1].copies[0].problem).toContain("no edits");

  const noEdits = generated.find((f) => f.generated!.status === "failed")!;
  expect(noEdits.correction).toBe(first[2].suggestion);
  expect(noEdits.generated!.error).toContain("no edits");
  const ready = generated.filter((f) => f.generated!.status === "ready");
  expect(ready).toHaveLength(4);
  for (const f of ready) {
    expect(f.generated).toEqual({ status: "ready", revision: 1, attempts: 1, image: f.generated!.image });
    expect(f.generated!.image).toMatch(/\.png$/);
    expect(shown(t.root, f.generated!.image)).toStartWith("Changed");
  }
  // A preview is only its screenshot: no board, stack or copy folder remains, and the original is untouched.
  untouchedBoards(t.root);
  expect(variantFolders(t.root)).toHaveLength(0);
  expect(fs.readFileSync(join(t.root, page), "utf8")).toBe(source);

  // Re-requesting a ready or failed preview without "retry" is a no-op.
  t.review.previewFinding(id, { findingId: ready[0].id, revision: 1 });
  t.review.previewFinding(id, { findingId: noEdits.id, revision: 1 });
  expect(t.review.view(id).findings.find((f) => f.id === noEdits.id)!.generated!.status).toBe("failed");
  expect(() => t.review.previewFinding(id, { findingId: noEdits.id, revision: 2, reason: "retry" })).toThrow("revised");

  t.review.previewFinding(id, { findingId: noEdits.id, revision: 1, reason: "retry" });
  s = await until(() => t.review.read(id), (v) => settledAll(v) && t.turns.length === 4, "retry");
  expect(s.findings.find((f) => f.id === noEdits.id)!.generated).toMatchObject({ status: "ready", attempts: 2 });
  expect(t.turns[3].copies).toHaveLength(1);

  // An inline preview the page could not simulate falls back to a generated copy.
  t.review.previewFinding(id, { findingId: direct.id, revision: 1, reason: "inline" });
  s = await until(() => t.review.read(id), (v) => settledAll(v) && t.turns.length === 5, "inline fallback");
  expect(s.findings.find((f) => f.id === direct.id)!.generated!.status).toBe("ready");
  expect(fs.readFileSync(join(t.root, page), "utf8")).toBe(source);

  // Preview folders written after the review must not stale it: apply works, and so does cross-frame matching afterwards.
  t.review.decide(id, { findingId: direct.id, revision: 1, decision: "accepted" });
  await t.review.apply("http://unused", id, { findings: [[direct.id, 1]] });
  expect(fs.readFileSync(join(t.root, page), "utf8")).toContain("#b91c1c");
  expect(t.review.view(id).findings.find((f) => f.id === direct.id)!.decision).toBe("applied");
  const layout = readFlow(t.root, "main").frames;
  const match = () => (t.review as any).crossMatches("http://unused", "main", layout, new Map(), "light");
  // Matching reaches the call-site search instead of rejecting the review's own preview output.
  await expect(match()).rejects.toThrow("No compatible editable call sites");
  // Real inputs and unrelated output still count.
  fs.writeFileSync(join(t.root, "design/pages/Other.tsx"), tsx("<main></main>"));
  await expect(match()).rejects.toThrow("changed");
}, 20_000);

test("each copy is validated on its own: broken or unchanged renders get one repair and fail only their finding", async () => {
  const t = fixture();
  t.reply = [1, 2, 3].map((n) => structural(n));
  t.edit = (turn) => turn.repair
    // Repair fixes copy 1. Copy 2 again changes only invisible markup.
    ? { copies: turn.copies.map((c, i) => i === 0 ? t.change({ ...turn, copies: [c] }, [c.copy], () => "Fixed").copies[0]
      : { copy: c.copy, files: [{ path: c.files[0].path, content: c.files[0].content + "// still invisible" }] }) }
    // Copy 1 breaks the page, copy 2 changes nothing visible, copy 3 is fine.
    : { copies: [
      { copy: 1, files: [{ path: turn.copies[0].files[0].path, content: tsx("<main><button>BROKEN</button></main>") }] },
      { copy: 2, files: [{ path: turn.copies[1].files[0].path, content: turn.copies[1].files[0].content + "// invisible" }] },
      t.change(turn, [3]).copies[0],
    ] };
  const { id } = t.review.start("http://unused", { flowId: "main" });
  const s = await until(() => t.review.read(id), (v) => v.status === "complete" && settledAll(v) && t.turns.length === 2, "validated batch");
  const byCopy = t.turns[0].copies.map((c) => s.findings.find((f) => f.correction === c.suggestion)!);
  // The repair prompt names fixed categories, never the browser's own error text.
  expect(t.turns[1].copies.map((c) => c.problem)).toEqual([
    "The preview copy threw an error while rendering.", "The preview copy looks the same as the original."]);
  expect(t.turns[1].prompt).not.toContain("boom");
  expect(byCopy[0].generated).toMatchObject({ status: "ready" });
  expect(shown(t.root, byCopy[0].generated!.image)).toBe("Fixed");
  expect(byCopy[1].generated).toMatchObject({ status: "failed", error: "The preview copy looks the same as the original." });
  expect(byCopy[2].generated).toMatchObject({ status: "ready" });
  expect(shown(t.root, byCopy[2].generated!.image)).toBe("Changed 3");
  expect(variantFolders(t.root)).toHaveLength(0);
  untouchedBoards(t.root);
}, 20_000);

test("the agent can only replace files cdesign copied into that preview", async () => {
  const t = fixture();
  t.reply = [structural(1), structural(2)];
  t.edit = (turn) => ({ copies: [
    { copy: 1, files: [{ path: page, content: tsx("<main>overwritten</main>") }] },
    { copy: 2, files: [{ path: turn.copies[0].files[0].path, content: tsx("<main><button>Wrong copy</button></main>") }] },
  ] });
  const { id } = t.review.start("http://unused", { flowId: "main" });
  const s = await until(() => t.review.read(id), (v) => v.status === "complete" && settledAll(v), "refused edits");
  for (const f of s.findings) expect(f.generated).toMatchObject({ status: "failed", error: "The agent returned edits outside this preview copy." });
  expect(fs.readFileSync(join(t.root, page), "utf8")).toBe(source);
  expect(variantFolders(t.root)).toHaveLength(0);
  untouchedBoards(t.root);

  // The parser itself: listed files only, bounded size, unchanged files dropped, and a malformed answer as a whole throws.
  const copy: PreviewCopy = { folder: "design/prototype/variants/x/", entry: "a.tsx", files: new Map([["a.tsx", "old"]]), size: 3 };
  expect(parsePreviewEdits(JSON.stringify({ copies: [{ copy: 1, files: [{ path: "a.tsx", content: "old" }] }] }), [copy])).toEqual([{ files: new Map() }]);
  expect(parsePreviewEdits(JSON.stringify({ copies: [{ copy: 1, files: [{ path: "a.tsx", content: "x".repeat(PREVIEW_FILE_CHARS + 1) }] }] }), [copy]))
    .toEqual([{ error: "The agent's edits for this suggestion were too large." }]);
  // Hunks: exact text that occurs exactly once, applied in order to the result of the previous one.
  const page2: PreviewCopy = { folder: "f/", entry: "f/a.tsx", files: new Map([["f/a.tsx", "<a>one</a><b>two</b><b>two</b>"]]), size: 30 };
  const hunks = (edits: unknown[]) => parsePreviewEdits(JSON.stringify({ copies: [{ copy: 1, edits }] }), [page2])[0];
  expect(hunks([{ path: "f/a.tsx", find: "one", replace: "uno" }, { path: "f/a.tsx", find: "<a>uno", replace: "<a>ein" }]))
    .toEqual({ files: new Map([["f/a.tsx", "<a>ein</a><b>two</b><b>two</b>"]]) });
  expect(hunks([{ path: "f/a.tsx", find: "<b>two</b>", replace: "x" }])).toEqual({ error: "The agent's edits did not match the preview copy's text exactly once." });
  expect(hunks([{ path: "f/a.tsx", find: "missing", replace: "x" }])).toEqual({ error: "The agent's edits did not match the preview copy's text exactly once." });
  expect(hunks([{ path: "f/other.tsx", find: "one", replace: "x" }])).toEqual({ error: "The agent returned edits outside this preview copy." });
  expect(hunks([{ path: "f/a.tsx", find: "", replace: "x" }])).toEqual({ error: "The agent returned edits outside this preview copy." });
  expect(hunks([{ path: "f/a.tsx", find: "one", replace: "x".repeat(PREVIEW_FILE_CHARS) }])).toEqual({ error: "The agent's edits for this suggestion were too large." });
  expect(() => parsePreviewEdits("not json", [copy])).toThrow("valid preview edits");
  expect(() => parsePreviewEdits(JSON.stringify({ copies: [{ copy: 2, files: [] }] }), [copy])).toThrow("valid preview edits");
}, 20_000);

/** A page whose copied files are far larger than one prompt: a big entry and a big component it uses. */
function largePage(t: ReturnType<typeof fixture>, entryChars: number, componentChars = 100_000) {
  fs.mkdirSync(join(t.root, "design/components"), { recursive: true });
  fs.writeFileSync(join(t.root, "design/components/Card.tsx"), `export default () => <section>${"<p>Card detail</p>".repeat(Math.ceil(componentChars / 17))}</section>;`);
  const filler = "<p>Plan detail</p>".repeat(Math.ceil(entryChars / 18));
  fs.writeFileSync(join(t.root, page), `import Card from "../components/Card";${tsx(`<main><button>Reviewed</button><Card />${filler}</main>`)}`);
}
/** Change the button with one exact hunk per copy. */
const hunk = (turn: Turn, which = turn.copies.map((c) => c.copy)) => ({ copies: turn.copies.filter((c) => which.includes(c.copy)).map((c) => ({
  copy: c.copy, edits: [{ path: c.files[0].path, find: "<button>Reviewed</button>", replace: `<button>Changed ${c.copy}</button>` }] })) });

test("a page with more copied text than one prompt still gets a preview: relevant files are shown, edits are hunks, and copies split into turns", async () => {
  const t = fixture();
  largePage(t, 150_000);
  const sizes = () => fs.readdirSync(join(t.root, "design/prototype/variants")).flatMap((id) =>
    ["design/pages/Root.tsx", "design/components/Card.tsx"].map((f) => fs.statSync(join(t.root, "design/prototype/variants", id, f)).size));
  t.reply = [structural(1), structural(2)];
  let copied = 0;
  t.edit = (turn) => { copied = Math.max(copied, sizes().reduce((a, b) => a + b, 0)); return hunk(turn); };
  const { id } = t.review.start("http://unused", { flowId: "main" });
  const s = await until(() => t.review.read(id), (v) => v.status === "complete" && settledAll(v), "large previews");
  expect(copied).toBeGreaterThan(2 * 120_000); // both copies' files, well over the old 120k limit
  for (const f of s.findings) expect(f.generated).toMatchObject({ status: "ready", attempts: 1 });
  expect(s.findings.map((f) => shown(t.root, f.generated!.image)).sort()).toEqual(["Changed 1", "Changed 1"]);
  // Each copy got its own bounded turn; the entry was shown, the component that did not fit stayed unchanged and unshown.
  expect(t.turns.map((x) => x.copies.length)).toEqual([1, 1]);
  for (const turn of t.turns) {
    expect(turn.copies[0].files.map((f) => f.path.split("/").slice(4).join("/"))).toEqual(["design/pages/Root.tsx"]);
    expect(turn.prompt.length).toBeLessThan(PREVIEW_TURN_CHARS + 20_000);
  }
  expect(fs.readFileSync(join(t.root, page), "utf8")).toContain("<button>Reviewed</button>");
  expect(variantFolders(t.root)).toEqual([]);
  untouchedBoards(t.root);
}, 30_000);

test("a page whose main file cannot fit any preview prompt fails once with the reason, and offers no retry", async () => {
  const t = fixture();
  largePage(t, PREVIEW_COPY_CHARS + 10_000, 1_000);
  t.reply = [structural(1)];
  t.edit = (turn) => hunk(turn);
  const { id } = t.review.start("http://unused", { flowId: "main" });
  const s = await until(() => t.review.read(id), (v) => v.status === "complete" && settledAll(v), "too large preview");
  const f = s.findings[0];
  expect(f.generated).toMatchObject({ status: "failed", attempts: 1, retryable: false });
  expect(f.generated!.error).toStartWith(PREVIEW_TOO_LARGE + ": its main file has");
  expect(t.turns).toHaveLength(0); // no prompt was sent for it
  expect(() => t.review.previewFinding(id, { findingId: f.id, revision: f.revision, reason: "retry" })).toThrow(PREVIEW_TOO_LARGE);
  expect(t.review.read(id).findings[0].generated).toMatchObject({ status: "failed", attempts: 1 });
  expect(variantFolders(t.root)).toEqual([]);
}, 20_000);

test("the 'no longer visible' toast is reported only for a rendered page without a generated preview", () => {
  const focus = { frameId: "root", original: false, turn: 1 };
  expect(reportMissingElement(focus, ["x"], true)).toBe(true);
  expect(reportMissingElement(focus, ["x"], false)).toBe(false); // still loading or rendering
  expect(reportMissingElement(focus, [], true)).toBe(false);
  for (const generated of ["queued", "running", "failed", "ready"] as const) expect(reportMissingElement({ ...focus, generated }, ["x"], true)).toBe(false);
  expect(reportMissingElement({ ...focus, variantImage: "a.webp" }, ["x"], true)).toBe(false);
});

test("standalone review bounds retries, creates no board, ignores outdated attempts, and rejects source changes", async () => {
  const t = fixture();
  const finding = structural(1, "page");
  t.reply = [finding];
  t.edit = () => { throw new Error("agent crashed"); };
  const { id } = t.review.start("http://unused", { page, w: 390, h: 844 });
  let s = await until(() => t.review.read(id), (v) => v.findings[0]?.generated?.status === "failed", "first failure");
  expect(s.findings[0].generated).toMatchObject({ status: "failed", attempts: 1 });
  expect(s.findings[0].generated!.error).toContain("Preview generation failed: agent crashed");
  const fid = s.findings[0].id;
  untouchedBoards(t.root);

  for (const attempts of [2, 3]) {
    t.review.previewFinding(id, { findingId: fid, revision: 1, reason: "retry" });
    s = await until(() => t.review.read(id), (v) => v.findings[0].generated?.status === "failed" && v.findings[0].generated.attempts === attempts, "retry " + attempts);
  }
  expect(() => t.review.previewFinding(id, { findingId: fid, revision: 1, reason: "retry" })).toThrow("failed 3 times");
  const calls = t.turns.length;
  await Bun.sleep(50);
  expect(t.turns.length).toBe(calls); // never retried silently

  // Feedback revises the finding. A revision-2 attempt still running when revision 3 arrives must not overwrite it.
  t.reply = [{ ...finding, id: fid, correction: "Restructure option 1, revised" }];
  t.edit = (turn) => t.change(turn, [1], (c) => c.suggestion);
  const release = t.hold();
  t.review.refine(id, { findingId: fid, revision: 1, feedback: "Smaller change" });
  await until(() => t.turns.length, (n) => n === calls + 1, "revision 2 running");
  expect(t.review.view(id).findings[0].generated).toMatchObject({ revision: 2, status: "running" });
  t.reply = [{ ...finding, id: fid, correction: "Restructure option 1, third" }];
  t.review.refine(id, { findingId: fid, revision: 2, feedback: "Smaller still" });
  await until(() => t.review.view(id).findings[0].revision, (r) => r === 3, "revision 3");
  release();
  s = await until(() => t.review.read(id), (v) => v.findings[0].generated?.revision === 3 && v.findings[0].generated.status === "ready", "revised preview");
  expect(s.findings[0].generated).toMatchObject({ revision: 3, attempts: 1 });
  // The outdated revision-2 answer is discarded with its copy; the finding shows only revision 3.
  expect(shown(t.root, s.findings[0].generated!.image)).toBe("Restructure option 1, third");
  untouchedBoards(t.root);
  expect(variantFolders(t.root)).toHaveLength(0);
  expect(fs.readFileSync(join(t.root, page), "utf8")).toBe(source);

  // A real source change stales the review instead of previewing outdated output.
  t.edit = () => { throw new Error("agent crashed"); };
  t.reply = [{ ...finding, id: fid, correction: "Restructure option 1, fourth" }];
  t.review.refine(id, { findingId: fid, revision: 3, feedback: "Again" });
  await until(() => t.review.read(id), (v) => v.findings[0].revision === 4 && v.findings[0].generated?.status === "failed", "fourth revision");
  fs.writeFileSync(join(t.root, page), tsx("<main><button>Edited elsewhere</button></main>"));
  expect(() => t.review.previewFinding(id, { findingId: fid, revision: 4, reason: "retry" })).toThrow("changed");
}, 20_000);

test("closing a review stops its running batch and starts no more previews", async () => {
  const t = fixture();
  t.reply = [1, 2, 3, 4, 5].map((n) => structural(n));
  t.edit = (turn) => t.change(turn, turn.copies.map((c) => c.copy));
  const release = t.hold();
  const { id } = t.review.start("http://unused", { flowId: "main" });
  await until(() => t.turns.length, (n) => n === 1, "first batch running");
  t.review.close(id);
  release();
  const s = await until(() => t.review.read(id), (v) => v.findings.filter((f) => f.generated?.status === "failed").length === 4, "stopped batch");
  expect(s.findings.find((f) => f.generated?.status === "failed")!.generated!.error).toContain("Preview generation failed");
  await Bun.sleep(100);
  expect(t.turns).toHaveLength(1);
  expect(s.findings.filter((f) => f.generated?.status === "queued")).toHaveLength(1);
  expect(variantFolders(t.root)).toHaveLength(0);
  untouchedBoards(t.root);
}, 20_000);

test("only the matching generated capture reads a private preview copy, in any path spelling; ordinary takes keep their routes and stack", async () => {
  const t = fixture();
  const source = readFlow(t.root, "main").frames[0];
  // A review preview copy: every file in its folder is private, however the path is spelled.
  const preview = createReviewVariants(t.root, [source], [source], ["Preview"], "review-preview:test");
  const previewEntry = baseFile(preview.added[0].page);
  const folder = previewEntry.split("/").slice(0, 4).join("/") + "/";
  const id = folder.split("/")[3];
  fs.symlinkSync(join(t.root, folder), join(t.root, "design/pages/linked"));
  const spellings = [previewEntry, folder + "_variant.json", "./" + previewEntry, previewEntry.toUpperCase().replace("DESIGN/", "design/"),
    `design/prototype/variants/${id}/../${id}/design/pages/Root.tsx`, previewEntry.split("/").join("\\"), "design/pages/linked/design/pages/Root.tsx"];
  for (const file of spellings) expect(privatePreviewFolder(t.root, file)).toBe(folder.toLowerCase());
  // Fail closed: a variant folder without readable metadata.
  const pending = "design/prototype/variants/00000000-0000-4000-8000-000000000000/";
  fs.mkdirSync(join(t.root, pending), { recursive: true });
  expect(privatePreviewFolder(t.root, pending + "Root.tsx")).toBeTruthy();

  // Ordinary captures, generated captures of another copy, and the bundler refuse every spelling; the matching capture reads it.
  const everything = () => true;
  const ordinary = beginReviewCapture(t.root);
  const other = beginReviewCapture(t.root, pending + "Root.tsx", pending, everything);
  const matching = beginReviewCapture(t.root, previewEntry, folder, everything);
  try {
    for (const file of spellings) {
      expect(() => ordinary.capture.read(file)).toThrow("private review preview copy");
      expect(() => other.capture.read(file)).toThrow("private review preview copy");
    }
    expect(() => ordinary.capture.readBundleInput(join(t.root, previewEntry))).toThrow("private review preview copy");
    expect(() => ordinary.capture.readBundleInput(join(t.root, "design/pages/linked/design/pages/Root.tsx"))).toThrow("private review preview copy");
    expect(matching.capture.read(previewEntry)?.toString()).toBe(fs.readFileSync(join(t.root, previewEntry), "utf8"));
    expect(matching.capture.readBundleInput(join(t.root, previewEntry)).length).toBeGreaterThan(0);
    // Ordinary design files stay readable for every capture.
    expect(ordinary.capture.read(page)?.toString()).toBe(fs.readFileSync(join(t.root, page), "utf8"));
  } finally { ordinary.close(); other.close(); matching.close(); }

  // Inspection refuses a private copy in any spelling before it captures anything.
  let captured = 0;
  (t.review as any).capture = async () => { captured++; throw new Error("must not capture"); };
  for (const file of [previewEntry, "./" + previewEntry, "design/pages/linked/design/pages/Root.tsx"])
    await expect(t.review.inspect("http://x", { pages: [file], w: 400, h: 400 })).rejects.toThrow("Invalid preview or viewport.");
  expect(captured).toBe(0);
  fs.unlinkSync(join(t.root, "design/pages/linked"));
  preview.discard();

  // Ordinary takes: staged with a non-preview owner, inspectable, then published onto the frame's stack as before.
  const takes = createReviewVariants(t.root, [source], [source], [1, 2, 3, 4, 5].map((n) => "Concept " + n), "ordinary-owner");
  for (const [i, f] of takes.added.entries()) {
    expect(privatePreviewFolder(t.root, baseFile(f.page))).toBeUndefined();
    fs.writeFileSync(join(t.root, baseFile(f.page)), tsx(`<main><button>Concept ${i + 1}</button></main>`));
  }
  (t.review as any).capture = async (_: string, frame: any) => ({ ...frame, image: saveImage(t.root, PNG, new Set()).id, dimensions: { width: 400, height: 400 }, issues: [], nodes: [] });
  expect((await t.review.inspect("http://x", { pages: [takes.added[0].page], w: 400, h: 400 })).frames[0].page).toBe(takes.added[0].page);
  expect(privatePreviewFolder(t.root, page)).toBeUndefined();
  const deck = { ...takes.added[0], stack: takes.added.map((f) => ({ page: f.page, title: f.title })) };
  publishTakes(t.root, { owner: "ordinary-owner", recipe: { flowId: "main", source, intent: null, inputs: takes.inputs }, deck });
  const frame = readFlow(t.root, "main").frames.find((f) => f.id === "root")!;
  expect(frame.originalPage).toBe(page);
  expect(frame.stack!.map((x) => x.page)).toEqual([page, ...takes.added.map((f) => f.page)]);
  const reader = beginReviewCapture(t.root);
  try {
    for (const f of takes.added) {
      expect(visibleVariantEntry(t.root, baseFile(f.page))).toBe(true);
      expect(privatePreviewFolder(t.root, baseFile(f.page))).toBeUndefined();
      expect(reader.capture.read(baseFile(f.page))?.toString()).toContain("Concept");
    }
  } finally { reader.close(); }
  expect(discardVariant(t.root, takes.added[0].page.split("/").slice(0, 4).join("/") + "/", readFlow(t.root, "main").frames)).toBe(false);
});

test("flow saves refuse private preview copies as frames or stack items, and ordinary discard and promotion leave them to their batch", async () => {
  const t = fixture();
  const source = readFlow(t.root, "main").frames[0];
  const preview = createReviewVariants(t.root, [source], [source], ["Preview"], "review-preview:test");
  const entry = baseFile(preview.added[0].page);
  const folder = entry.split("/").slice(0, 4).join("/") + "/";
  const id = folder.split("/")[3];
  const metaBefore = fs.readFileSync(join(t.root, folder, "_variant.json"), "utf8");
  const spellings = [entry, entry + "#state", entry.replace(id, id.toUpperCase()), `design/prototype/variants/${id}/../${id}/${entry.slice(folder.length)}`, `design/pages/../prototype/variants/${id}/${entry.slice(folder.length)}`];
  for (const ref of spellings) {
    // As a frame page and as a stack item, through the viewer's save and the agent's add/stack commands.
    expect(() => updateFlow(t.root, "main", { frames: [source, { id: "copy", page: ref, x: 600, y: 0, w: 430, h: 700 }] })).toThrow("private review preview copy");
    expect(() => updateFlow(t.root, "main", { frames: [{ ...source, originalPage: page, stack: [{ page }, { page: ref }] }] })).toThrow("private review preview copy");
    expect(() => addFrame(t.root, "main", ref)).toThrow("private review preview copy");
    expect(() => stackFrame(t.root, "main", "root", ref)).toThrow("private review preview copy");
  }
  untouchedBoards(t.root);
  expect(fs.readFileSync(join(t.root, folder, "_variant.json"), "utf8")).toBe(metaBefore); // never unstaged
  // Ordinary discard and promotion refuse the copy; only the batch removes it.
  for (const f of [folder, folder.replace(id, id.toUpperCase())]) expect(discardVariant(t.root, f, [])).toBe(false);
  expect(fs.existsSync(join(t.root, entry))).toBe(true);
  fs.writeFileSync(join(t.root, entry), tsx("<main><button>Copy edit</button></main>"));
  expect(() => promoteVariant(t.root, entry)).toThrow("Only generated variants can replace the original.");
  expect(fs.readFileSync(join(t.root, page), "utf8")).toBe(tsx("<main><button>Reviewed</button></main>"));
  preview.discard();
  expect(variantFolders(t.root)).toEqual([]);

  // Ordinary takes still save into a stack, discard once unreferenced, and promote.
  const takes = createReviewVariants(t.root, [source], [source], ["Concept 1", "Concept 2"], "ordinary-owner");
  const [a, b] = takes.added.map((f) => f.page);
  fs.writeFileSync(join(t.root, baseFile(a)), tsx("<main><button>Promoted</button></main>"));
  updateFlow(t.root, "main", { frames: [{ ...source, originalPage: page, stack: [{ page }, { page: a }, { page: b }] }] });
  expect(readFlow(t.root, "main").frames[0].stack!.map((x) => x.page)).toEqual([page, a, b]);
  expect(readFlow(t.root, "main").errors).toEqual([]);
  expect(discardVariant(t.root, b.split("/").slice(0, 4).join("/") + "/", readFlow(t.root, "main").frames)).toBe(false); // still referenced
  updateFlow(t.root, "main", { frames: [{ ...source, originalPage: page, stack: [{ page }, { page: a }] }] });
  expect(discardVariant(t.root, b.split("/").slice(0, 4).join("/") + "/", readFlow(t.root, "main").frames)).toBe(true); // discarded once unreferenced
  expect(fs.existsSync(join(t.root, b.split("/").slice(0, 4).join("/")))).toBe(false);
  expect(promoteVariant(t.root, a)).toEqual([page]);
  expect(fs.readFileSync(join(t.root, page), "utf8")).toContain("Promoted");
});

test("a running preview batch cannot be put on a board, and its cleanup leaves no board reference", async () => {
  const t = fixture();
  t.reply = [structural(1)];
  t.edit = (turn) => t.change(turn, turn.copies.map((c) => c.copy));
  const release = t.hold();
  const { id } = t.review.start("http://unused", { flowId: "main" });
  await until(() => t.turns.length, (n) => n === 1, "preview batch running");
  const entry = t.turns[0].copies[0].files[0].path;
  const folder = entry.split("/").slice(0, 4).join("/") + "/";
  const source = readFlow(t.root, "main").frames[0];
  expect(() => stackFrame(t.root, "main", "root", entry)).toThrow("private review preview copy");
  expect(() => updateFlow(t.root, "main", { frames: [source, { id: "copy", page: entry, x: 600, y: 0, w: 430, h: 700 }] })).toThrow("private review preview copy");
  expect(discardVariant(t.root, folder, [])).toBe(false);
  release();
  const s = await until(() => t.review.read(id), (v) => v.status === "complete" && settledAll(v), "preview settled");
  expect(s.findings[0].generated).toMatchObject({ status: "ready" });
  expect(variantFolders(t.root)).toEqual([]);
  untouchedBoards(t.root);
  for (const flow of listFlows(t.root)) {
    expect(flow.errors).toEqual([]);
    expect(variantFoldersInFrames(flow.frames)).toEqual([]);
  }
}, 20_000);

test("a React component with a named Preview export sends the cloned component as editable and keeps the wrapper entry read-only", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-wrapper-"));
  roots.push(root);
  const component = "design/components/Badge.tsx";
  fs.mkdirSync(join(root, "design/components"), { recursive: true });
  fs.mkdirSync(join(root, "design/flows"), { recursive: true });
  fs.writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));
  fs.writeFileSync(join(root, component), `export function Badge() { return <span>Badge</span>; }\nexport function Preview() { return <Badge />; }\n`);
  const frame = { id: "badge", page: component, x: 0, y: 0, w: 400, h: 300 };
  const copies = createReviewVariants(root, [frame], [frame], ["Preview"], "review-preview:test");
  try {
    const entry = baseFile(copies.added[0].page);
    const folder = entry.split("/").slice(0, 4).join("/") + "/";
    expect(entry).toBe(folder + "Preview.tsx");
    const copy = previewCopy(root, entry);
    const paths = [...copy.files.keys()];
    expect(paths[0]).toBe(folder + "design/components/Badge.tsx");
    expect(copy.files.get(paths[0])).toContain("export function Preview");
    expect(paths).not.toContain(entry);
    // The wrapper is not offered, so an edit to it is refused like any file outside the copy.
    expect(parsePreviewEdits(JSON.stringify({ copies: [{ copy: 1, files: [{ path: entry, content: "export default 1;" }] }] }), [copy]))
      .toEqual([{ error: "The agent returned edits outside this preview copy." }]);
  } finally { copies.discard(); }
});

test("repair prompts and errors carry fixed categories, never raw build output, and every capture is guarded", async () => {
  const t = fixture();
  t.reply = [structural(1), structural(2)];
  t.edit = (turn) => turn.repair ? { copies: [] } : { copies: [t.write(turn, [1], "<main><button>DIAGNOSTIC</button></main>").copies[0], t.change(turn, [2]).copies[0]] };
  const { id } = t.review.start("http://unused", { flowId: "main" });
  const s = await until(() => t.review.read(id), (v) => v.status === "complete" && settledAll(v) && t.turns.length === 2, "categorized failure");
  expect(t.turns[1].copies[0].problem).toBe("The preview copy could not be built or loaded.");
  for (const turn of t.turns) expect(turn.prompt).not.toMatch(/DIAGNOSTIC at|secret\.tsx/);
  const [one, two] = t.turns[0].copies.map((c) => s.findings.find((f) => f.correction === c.suggestion)!);
  expect(one.generated).toMatchObject({ status: "failed", error: "The preview copy could not be built or loaded." });
  expect(two.generated!.status).toBe("ready");
  // Every generated capture got an abort signal and an allowlist: its own copy and the files the original render read.
  expect(t.guards.length).toBeGreaterThanOrEqual(2);
  const copyFile = t.turns[0].copies[1].files[0].path;
  const guard = t.guards.find((g) => g.allow(copyFile))!;
  expect(guard.allow(page)).toBe(true);
  expect(guard.allow(t.turns[0].copies[0].files[0].path)).toBe(false); // a sibling copy
  expect(guard.allow("design/pages/Unrelated.tsx")).toBe(false);
  expect(guard.signal.aborted).toBe(false);
}, 20_000);

test("a failed or malformed repair turn keeps verified sibling screenshots", async () => {
  for (const repairAnswer of ["not json", "throw"]) {
    const t = fixture();
    t.reply = [structural(1), structural(2)];
    t.edit = (turn) => {
      if (!turn.repair) return t.change(turn, [1]);
      if (repairAnswer === "throw") throw new Error("provider failed");
      return repairAnswer;
    };
    const { id } = t.review.start("http://unused", { flowId: "main" });
    const s = await until(() => t.review.read(id), (v) => v.status === "complete" && settledAll(v) && t.turns.length === 2, "repair " + repairAnswer);
    const [one, two] = t.turns[0].copies.map((c) => s.findings.find((f) => f.correction === c.suggestion)!);
    expect(one.generated!.status, repairAnswer).toBe("ready");
    expect(shown(t.root, one.generated!.image)).toBe("Changed 1");
    expect(two.generated, repairAnswer).toMatchObject({ status: "failed", error: "The repair attempt for this preview failed." });
    expect(variantFolders(t.root)).toHaveLength(0);
  }
}, 30_000);

test("a copy whose edits cannot be saved fails alone; siblings and the original are unaffected", async () => {
  const t = fixture();
  t.reply = [structural(1), structural(2)];
  t.edit = (turn) => {
    // Copy 2's entry becomes a link to the original page, which cdesign refuses to write through.
    const entry = join(t.root, turn.copies.at(-1)!.files[0].path);
    if (!turn.repair) { fs.rmSync(entry); fs.symlinkSync(join(t.root, page), entry); }
    return t.change(turn, turn.copies.map((c) => c.copy));
  };
  const { id } = t.review.start("http://unused", { flowId: "main" });
  const s = await until(() => t.review.read(id), (v) => v.status === "complete" && settledAll(v) && t.turns.length === 2, "save failure");
  const [one, two] = t.turns[0].copies.map((c) => s.findings.find((f) => f.correction === c.suggestion)!);
  expect(one.generated!.status).toBe("ready");
  expect(two.generated).toMatchObject({ status: "failed", error: "The edits could not be saved into the preview copy." });
  expect(fs.readFileSync(join(t.root, page), "utf8")).toBe(source);
  expect(variantFolders(t.root)).toHaveLength(0);
}, 20_000);

test("closing a review aborts a capture that never finishes and releases the queue for the next review", async () => {
  const t = fixture();
  t.reply = [structural(1)];
  t.edit = (turn) => t.write(turn, [1], "<main><button>HANG</button></main>");
  const first = t.review.start("http://unused", { flowId: "main" });
  await until(() => t.guards.length, (n) => n === 1, "hanging capture");
  t.review.close(first.id);
  await until(() => t.review.read(first.id), (v) => settledAll(v), "aborted batch");
  expect(t.guards[0].signal.aborted).toBe(true);
  expect(t.review.read(first.id).findings[0].generated!.status).toBe("failed");
  expect(variantFolders(t.root)).toHaveLength(0);
  // The queue is free again: another review's preview runs.
  t.edit = (turn) => t.change(turn, [1]);
  const second = t.review.start("http://unused", { flowId: "main" });
  const s = await until(() => t.review.read(second.id), (v) => v.status === "complete" && settledAll(v), "next review");
  expect(s.findings[0].generated!.status).toBe("ready");
}, 20_000);

test("a dismissed finding's queued preview stops polling and running; resetting it queues it again", async () => {
  const t = fixture();
  t.reply = [1, 2, 3, 4, 5].map((n) => structural(n));
  t.edit = (turn) => t.change(turn, turn.copies.map((c) => c.copy));
  const release = t.hold();
  const { id } = t.review.start("http://unused", { flowId: "main" });
  await until(() => t.turns.length, (n) => n === 1, "first batch running");
  const fifth = t.review.view(id).findings.find((f) => f.generated?.status === "queued")!;
  expect(previewPending(fifth)).toBe(true);
  t.review.decide(id, { findingId: fifth.id, revision: 1, decision: "dismissed" });
  // The viewer polls only while some preview is pending; the dismissed one no longer counts.
  expect(previewPending(t.review.view(id).findings.find((f) => f.id === fifth.id)!)).toBe(false);
  release();
  let s = await until(() => t.review.read(id), (v) => v.findings.filter((f) => f.generated?.status === "ready").length === 4, "first batch");
  await Bun.sleep(100);
  expect(t.turns).toHaveLength(1);
  expect(s.findings.some(previewPending)).toBe(false);
  t.review.decide(id, { findingId: fifth.id, revision: 1, decision: "pending" });
  s = await until(() => t.review.read(id), (v) => v.findings.find((f) => f.id === fifth.id)!.generated!.status === "ready", "reset preview");
  expect(t.turns).toHaveLength(2);
}, 20_000);
