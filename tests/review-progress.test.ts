import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnWatch } from "../src/chat";
import { DesignReview, partialObjects } from "../src/design-review";

test("reads the complete objects of an answer that is still streaming", () => {
  expect(partialObjects('```json\n[{"a":"x } \\" {","b":{"c":1}},{"a":"unfin')).toEqual([{ a: 'x } " {', b: { c: 1 } }]);
  expect(partialObjects("")).toEqual([]);
});

test("a running review reports the frames and suggestions the agent is working on", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-review-progress-"));
  const page = "design/pages/Root.tsx";
  mkdirSync(join(root, "design/pages"), { recursive: true });
  mkdirSync(join(root, "design/flows"), { recursive: true });
  writeFileSync(join(root, page), "<button>Buy</button>");
  writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));
  writeFileSync(join(root, "design/flows/main.json"), JSON.stringify({ frames: [{ id: "root", page, x: 0, y: 0, w: 430, h: 700 }] }));
  const answer = JSON.stringify([{ frameId: "root", elementId: "n1", correction: "Raise the contrast" }]);
  let release!: () => void;
  const held = new Promise<void>((ok) => { release = ok; });
  const review = new DesignReview(root, { busy: false, review: (_: unknown, job: any) => job(async (_p: string, _i: unknown, _t: unknown, watch: TurnWatch) => {
    watch.activity();
    watch.text(answer.slice(0, -1));
    await held;
    return answer;
  }) } as any);
  (review as any).capture = async (_: string, frame: object) => ({ ...frame, nodes: [{ id: "n1", file: page, cdId: "1:1", uses: [], tag: "button", text: "Buy", styles: {} }] });
  try {
    const { id } = review.start("http://unused", { flowId: "main" });
    while (!review.view(id).progress?.notes.length) await Bun.sleep(5);
    expect(review.view(id).progress).toMatchObject({ batch: 1, batches: 1, frameIds: ["root"],
      notes: [{ frameId: "root", target: "<button> “Buy”", text: "Raise the contrast" }] });
    release();
    while (review.view(id).status === "reviewing") await Bun.sleep(5);
    expect(review.view(id).progress).toBeUndefined();
  } finally { release(); rmSync(root, { recursive: true, force: true }); }
});

test("frame subset captures only chosen frames, retry-captures preserves successful frames, and cancel stops progress", async () => {
  const root = mkdtempSync(join(tmpdir(), "cdesign-review-subset-"));
  const page = "design/pages/Root.tsx";
  mkdirSync(join(root, "design/pages"), { recursive: true });
  mkdirSync(join(root, "design/flows"), { recursive: true });
  writeFileSync(join(root, page), "<button>Buy</button>");
  writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));
  const frames = [
    { id: "f1", page, x: 0, y: 0, w: 430, h: 700 },
    { id: "f2", page: page + "#open", x: 500, y: 0, w: 430, h: 700 },
    { id: "f3", page, x: 1000, y: 0, w: 430, h: 700 },
    { id: "f4", page, x: 1500, y: 0, w: 430, h: 700 },
    { id: "f5", page, x: 2000, y: 0, w: 430, h: 700 },
  ];
  writeFileSync(join(root, "design/flows/main.json"), JSON.stringify({ title: "Five", frames }));
  const capturedIds: string[] = [];
  let promptSeen = "";
  let failF2 = true;
  const review = new DesignReview(root, { busy: false, review: (_: unknown, job: any) => job(async (prompt: string) => {
    promptSeen = prompt;
    return "[]";
  }) } as any);
  (review as any).capture = async (_: string, frame: any) => {
    capturedIds.push(frame.id);
    if (frame.id === "f2" && failF2) return { ...frame, error: "Temporary capture error", nodes: [] };
    return { ...frame, image: "img-" + frame.id, inputs: new Map(), nodes: [{ id: "n1", file: page, cdId: "1:1", uses: [], tag: "button", text: "Buy", styles: {} }] };
  };
  try {
    // 1. Selecting 2 of 5 frames captures only those 2 (preserving exact occurrence identity + #state) and forwards category
    const started = review.start("http://unused", { flowId: "main", frameIds: ["f1", "f2"], category: "spacing" });
    while (["capturing", "reviewing"].includes(review.view(started.id).status)) await Bun.sleep(5);
    const done = review.view(started.id);
    expect(done.status).toBe("complete");
    expect(done.category).toBe("spacing");
    expect(done.frames.map((f) => f.id)).toEqual(["f1", "f2"]);
    expect(done.frames[1].page).toBe(page + "#open");
    expect(done.frames[0].captureStatus).toBe("ready");
    expect(done.frames[1].captureStatus).toBe("failed");
    expect(promptSeen).toContain("Focus category: spacing");
    expect(new Set(capturedIds)).toEqual(new Set(["f1", "f2"]));

    // 2. Retrying the failed capture preserves f1 without re-capturing f1
    const countBefore = capturedIds.length;
    failF2 = false;
    const retried = await review.retryCaptures("http://unused", started.id);
    expect(retried.frames[0].captureStatus).toBe("ready");
    expect(retried.frames[1].captureStatus).toBe("ready");
    expect(retried.frames[1].error).toBeUndefined();
    expect(capturedIds.slice(countBefore).every((id) => id === "f2")).toBe(true);

    // 3. Canceled running session stops reporting progress immediately
    let release!: () => void;
    const held = new Promise<void>((ok) => { release = ok; });
    const cancelReview = new DesignReview(root, { busy: false, review: (_: unknown, job: any) => job(async (_p: string, _i: unknown, _t: unknown, watch: TurnWatch) => {
      watch.activity();
      await held;
      return "[]";
    }) } as any);
    (cancelReview as any).capture = async (_: string, frame: any) => ({ ...frame, inputs: new Map(), nodes: [] });
    const run2 = cancelReview.start("http://unused", { flowId: "main", frameIds: ["f1"] });
    while (cancelReview.view(run2.id).status !== "reviewing") await Bun.sleep(5);
    expect(cancelReview.view(run2.id).progress).toBeTruthy();
    const closed = cancelReview.close(run2.id);
    expect(closed.canceled).toBe(true);
    expect(closed.progress).toBeUndefined();
    release();
    await Bun.sleep(20);
    expect(cancelReview.view(run2.id).progress).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
