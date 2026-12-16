import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { parseList } from "../src/design-review";
import { noteOnNode, noteOnPage, noteTiers } from "../src/review-notes";
import { update } from "../src/store";
import { button, complete, finding, fixture, page, paragraph, source, until } from "./review-fixture";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
const setup = () => { const t = fixture("cdesign-review-notes-"); cleanup.push(t.remove); return t; };
const start = (t: ReturnType<typeof setup>, notes: string[], scope: Record<string, unknown> = { flowId: "main" }) =>
  t.review.start("http://unused", { ...scope, intent: "notes", notes });
const run = async (t: ReturnType<typeof setup>, notes: string[]) => {
  const { id } = start(t, notes);
  return until(() => t.review.view(id), complete);
};
const decide = (t: ReturnType<typeof setup>, id: string, f: { id: string; revision: number }, decision: string) =>
  t.review.decide(id, { findingId: f.id, revision: f.revision, decision });
const apply = (t: ReturnType<typeof setup>, id: string) => t.review.apply("http://unused", id, {});

test("page hints and component occurrences decide which elements a note means", () => {
  expect(noteOnPage({ file: page, cdId: "1:7" }, "other.html")).toBe(true); // saved without a hint
  expect(noteOnPage({ file: page, cdId: "1:7", page }, page + "#dialog")).toBe(false); // saved on the default state
  expect(noteOnPage({ file: page, cdId: "1:7", page: page + "#dialog" }, page + "#dialog")).toBe(true);
  expect(noteOnPage({ file: page, cdId: "1:7", page: page + "#dialog" }, page)).toBe(false);
  expect(noteOnPage({ file: page, cdId: "1:7", page: "b.html" }, page)).toBe(false);
  const node = { file: page, cdId: "1:7", uses: ["a:1:1"] };
  expect(noteOnNode({ file: page, cdId: "1:7" }, node)).toBe(true);
  expect(noteOnNode({ file: page, cdId: "1:7", uses: ["a:2:1"] }, node)).toBe(false);
});

test("only draft notes start a review; duplicate Start resumes and another scope is refused", async () => {
  const t = setup();
  t.note("a");
  t.note("sent", { status: "sent" });
  expect(() => start(t, ["sent"])).toThrow("already sent");
  expect(() => start(t, [])).toThrow("1 to 20");
  t.reply = [finding({ noteIds: ["a"] })];
  const release = t.hold();
  const first = start(t, ["a"]);
  expect(start(t, ["a"]).id).toBe(first.id);
  expect(() => start(t, ["a"], { page })).toThrow("another flow or page");
  expect([...t.review.claims().keys()]).toEqual(["a"]);
  release();
  const s = await until(() => t.review.view(first.id), complete);
  expect(s.notes).toEqual([{ id: "a", text: "Note a", frameIds: ["root"], outcome: "pending" }]);
  expect(t.prompts[0]).toContain('"text":"Note a"');
});

test("accept keeps a note open until apply succeeds", async () => {
  const t = setup();
  t.note("a");
  t.reply = [finding({ noteIds: ["a"] })];
  const s = await run(t, ["a"]);
  const accepted = decide(t, s.id, s.findings[0], "accepted");
  expect(accepted.notes![0].outcome).toBe("accepted");
  expect(t.stored("a").status).toBe("draft");
  fs.writeFileSync(join(t.root, page), source + "<!-- changed -->");
  await expect(apply(t, s.id)).rejects.toThrow("source changed");
  expect(t.stored("a").status).toBe("draft");
  fs.writeFileSync(join(t.root, page), source);
  await apply(t, s.id);
  expect(t.stored("a")).toMatchObject({ status: "done", resolution: "implemented" });
});

test("a note with several changes resolves only when each is applied or rejected", async () => {
  const t = setup();
  t.note("a");
  t.note("b", { cdId: "1:32" });
  t.reply = [finding({ noteIds: ["a"] }), finding({ noteIds: ["a"], correction: "Also make it bold", operation: undefined }),
    finding({ elementId: paragraph, noteIds: ["b"], correction: "Fix the body" })];
  const s = await run(t, ["a", "b"]);
  const [first, second] = s.findings.filter((f) => f.noteIds![0] === "a");
  decide(t, s.id, first, "accepted");
  await apply(t, s.id);
  expect(t.stored("a").status).toBe("draft"); // one suggestion is still open
  decide(t, s.id, second, "dismissed");
  t.review.close(s.id);
  expect(t.stored("b").status).toBe("draft"); // skipped
  expect(t.stored("a").status).toBe("draft"); // applied earlier, so not an explicit rejection
});

test("rejection resolves only at End review and can be reset before", async () => {
  const t = setup();
  t.note("a");
  t.note("skipped", { cdId: "1:32" });
  t.reply = [finding({ noteIds: ["a"] }), finding({ elementId: paragraph, noteIds: ["skipped"] })];
  const s = await run(t, ["a", "skipped"]);
  const f = s.findings.find((x) => x.elementId === button)!;
  decide(t, s.id, f, "dismissed");
  decide(t, s.id, f, "pending");
  expect(decide(t, s.id, f, "dismissed").notes!.find((n) => n.id === "a")!.outcome).toBe("rejected");
  expect(t.stored("a").status).toBe("draft");
  t.review.close(s.id);
  expect(t.stored("a")).toMatchObject({ status: "done", resolution: "rejected" });
  expect(t.stored("skipped").status).toBe("draft");
  expect(t.review.claims().size).toBe(0);
  expect(() => decide(t, s.id, f, "pending")).toThrow("ended");
});

test("unaddressed, edited and off-element notes stay open and are released", async () => {
  const t = setup();
  t.note("a");
  t.note("ignored", { cdId: "1:32" });
  t.note("gone", { cdId: "9:9" });
  t.reply = [finding({ noteIds: ["a"] }), finding({ noteIds: ["ignored"] })]; // the second points at the wrong element
  const s = await run(t, ["a", "ignored", "gone"]);
  expect(Object.fromEntries(s.notes!.map((n) => [n.id, n.outcome]))).toEqual({ a: "pending", ignored: "unaddressed", gone: "unaddressed" });
  expect([...t.review.claims().keys()]).toEqual(["a"]);
  update(t.root, (list) => { list.find((c) => c.id === "a")!.text = "Edited meanwhile"; });
  expect(t.review.view(s.id).notes![0].outcome).toBe("stale");
  decide(t, s.id, s.findings[0], "dismissed");
  t.review.close(s.id);
  expect(t.stored("a").status).toBe("draft");
});

test("a note whose saved target changed is not resolved or handed off", async () => {
  for (const change of [{ cdId: "1:32" }, { uses: ["x:1:1"] }, { page }, { createdAt: "2000-01-01T00:00:00.000Z" }]) {
    const t = setup();
    t.note("a");
    t.reply = [finding({ noteIds: ["a"] })];
    const s = await run(t, ["a"]);
    decide(t, s.id, s.findings[0], "accepted");
    update(t.root, (list) => { Object.assign(list[0], change); });
    expect(t.review.view(s.id).notes![0].outcome).toBe("stale");
    expect(t.review.handoffNotes(s.id)).toEqual([]);
    await apply(t, s.id);
    expect(t.stored("a").status).toBe("draft");
  }
});

test("a restarted daemon keeps the review and its notes; handoff names them without resolving", async () => {
  const t = setup();
  t.note("a");
  t.reply = [finding({ noteIds: ["a"] })];
  const s = await run(t, ["a"]);
  decide(t, s.id, s.findings[0], "accepted");
  const again = t.open();
  expect(again.view(s.id).notes![0].outcome).toBe("accepted");
  expect(again.claims().get("a")!.id).toBe(s.id);
  expect(again.handoffNotes(s.id)).toEqual(["a"]);
  expect(again.handoff(s.id)).toContain("cdesign resolve a");
  expect(t.stored("a").status).toBe("draft");
});

const other = "design/pages/Other.html";
/** A flow with the default state, two states of the page and an unrelated page; returns the frames each capture saw. */
function multiFrame(t: ReturnType<typeof setup>, onlyInState = false) {
  fs.writeFileSync(join(t.root, other), "<main><h1>Other</h1></main>");
  fs.writeFileSync(join(t.root, "design/flows/main.json"), JSON.stringify({ title: "Main", frames: [
    { id: "root", page, x: 0, y: 0, w: 430, h: 700 },
    { id: "dialog", page: page + "#dialog", x: 500, y: 0, w: 430, h: 700 },
    { id: "done", page: page + "#done", x: 1000, y: 0, w: 430, h: 700 },
    { id: "other", page: other, x: 1500, y: 0, w: 430, h: 700 },
  ] }));
  const seen: string[] = [];
  (t.review as any).capture = async (_: string, frame: any) => {
    seen.push(`${frame.id}@${frame.w}`);
    const shows = !onlyInState || frame.page.endsWith("#done");
    return { ...frame, issues: [], inputs: new Map(), nodes: frame.page.startsWith(other) ? [] : [
      ...(shows ? [{ id: button + frame.id, file: page, cdId: "1:7", uses: [], tag: "button", text: "Reviewed", styles: { color: "#111111" } }] : []),
      { id: paragraph + frame.id, file: page, cdId: "1:32", uses: [], tag: "p", text: "Body", styles: { color: "#111111" } },
    ] };
  };
  return seen;
}

test("one note in a multi-page flow captures and reviews only its own frame, at its own size", async () => {
  const t = setup();
  const seen = multiFrame(t);
  t.note("a"); // saved without a page, like older canvas comments: the page's default state is nearest
  t.reply = [finding({ elementId: button + "root", noteIds: ["a"] })];
  const s = await run(t, ["a"]);
  expect(s.status).toBe("complete");
  expect(seen).toEqual(["root@430"]);
  expect(s.frames.map((f) => f.id)).toEqual(["root"]);
  expect(s.notes).toEqual([{ id: "a", text: "Note a", frameIds: ["root"], outcome: "pending" }]);
  expect(t.prompts).toHaveLength(1);
  expect(t.prompts[0]).toContain('{"manifest":[{"id":"root"');
  expect(t.prompts[0]).not.toContain('"id":"dialog"');
  expect(t.prompts[0]).not.toContain('"id":"other"');
  expect(t.prompts[0]).toContain("captured only at the size the notes were written on");
  expect(t.prompts[0]).not.toContain("also at the standard mobile");
});

test("a note saved on a state reviews that state; a note missing from the default state widens only to the page's states", async () => {
  const t = setup();
  const seen = multiFrame(t);
  t.note("a", { page: page + "#dialog" });
  t.reply = [finding({ frameId: "dialog", elementId: button + "dialog", noteIds: ["a"] })];
  expect((await run(t, ["a"])).notes![0].frameIds).toEqual(["dialog"]);
  expect(seen).toEqual(["dialog@430"]);

  const u = setup();
  const seenU = multiFrame(u, true);
  u.note("b");
  u.reply = [finding({ frameId: "done", elementId: button + "done", noteIds: ["b"] })];
  const s = await run(u, ["b"]);
  expect(s.notes![0].frameIds).toEqual(["done"]);
  expect(seenU.sort()).toEqual(["dialog@430", "done@430", "root@430"]); // never the unrelated page
  expect(u.prompts).toHaveLength(1);
  expect(u.prompts[0]).toContain('{"manifest":[{"id":"done"');
  expect(u.prompts[0]).not.toContain('"id":"other"');
});

test("a note's tiers follow its outermost call site, and only a page absent from the flow falls back to every frame", () => {
  const frames = [{ page }, { page: page + "#dialog" }, { page: other }];
  const tiers = (note: Parameters<typeof noteTiers>[0]) => noteTiers(note, frames).map((tier) => tier.map((f) => f.page));
  expect(tiers({ file: "design/components/card.html", cdId: "2:1", uses: [`${other}:3:5`] })).toEqual([[other]]);
  expect(tiers({ file: page, cdId: "1:7", page: page + "#dialog" })).toEqual([[page + "#dialog"], [page]]);
  expect(tiers({ file: "design/components/card.html", cdId: "2:1" })).toEqual([[page, page + "#dialog", other]]);
});

test("review replies: fenced or prose-wrapped findings parse; refusals and errors fail with the reply quoted", async () => {
  const item = { frameId: "root" };
  expect(parseList(`\`\`\`json\n${JSON.stringify([item])}\n\`\`\``)).toEqual([item]);
  expect(parseList(`Here are the findings [1]:\n${JSON.stringify([item])}\nLet me know if you need more.`)).toEqual([item]);
  expect(parseList(`I looked at the screen.\n\n${JSON.stringify([{ note: 'uses [brackets] and "quotes"' }])}`)).toEqual([{ note: 'uses [brackets] and "quotes"' }]);
  expect(parseList("No changes needed: []")).toEqual([]);
  expect(() => parseList("Cannot read the attached image: tool access was denied.")).toThrow(/replied without a findings list: “Cannot read the attached image/);
  expect(() => parseList("Cannot [do that]")).toThrow("replied without a findings list");
  expect(() => parseList("  ")).toThrow("empty reply");
  expect(() => parseList(JSON.stringify(Array.from({ length: 13 }, () => item)))).toThrow("more than 12");

  const t = setup();
  t.note("a");
  t.reply = "Cannot complete this review: the image tool is unavailable.";
  const failed = await run(t, ["a"]);
  expect(failed.status).toBe("failed");
  expect(failed.error).toContain("“Cannot complete this review");
  expect(failed.error).not.toContain("JSON Parse error");
  expect(t.stored("a").status).toBe("draft");

  const u = setup();
  u.note("a");
  u.reply = `Gemini: I reviewed the frame.\n${JSON.stringify([finding({ noteIds: ["a"] })])}\nDone.`;
  const ok = await run(u, ["a"]);
  expect(ok.status).toBe("complete");
  expect(ok.findings).toHaveLength(1);
});

test("a normal flow review still captures every frame at every standard width", async () => {
  const t = setup();
  const seen = multiFrame(t);
  t.reply = [];
  const { id } = t.review.start("http://unused", { flowId: "main" });
  const s = await until(() => t.review.view(id), complete);
  expect(s.status).toBe("complete");
  expect(s.frames.map((f) => f.id)).toEqual(["root", "dialog", "done", "other"]);
  for (const frame of ["root", "dialog", "done", "other"])
    expect(seen.filter((x) => x.startsWith(frame + "@")).sort()).toEqual([`${frame}@1280`, `${frame}@390`, `${frame}@430`, `${frame}@768`]);
  expect(t.prompts[0]).toContain("also at the standard mobile");
});
