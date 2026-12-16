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
  const page = "design/pages/Root.html";
  mkdirSync(join(root, "design/pages"), { recursive: true });
  mkdirSync(join(root, "design/flows"), { recursive: true });
  writeFileSync(join(root, page), "<button>Buy</button>");
  writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "html", tailwind: false }));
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
