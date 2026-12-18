import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesignReview } from "../src/design-review";

for (const finishes of [true, false]) test(`a ${finishes ? "finished" : "running"} review is restored after a restart`, async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-persist-"));
  const page = "design/pages/Root.html";
  try {
    fs.mkdirSync(join(root, "design/pages"), { recursive: true });
    fs.mkdirSync(join(root, "design/flows"), { recursive: true });
    fs.writeFileSync(join(root, page), "<button>Reviewed</button>");
    fs.writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "html", tailwind: false }));
    fs.writeFileSync(join(root, "design/flows/main.json"), JSON.stringify({ frames: [{ id: "root", page, x: 0, y: 0, w: 430, h: 700 }] }));
    const elementId = JSON.stringify([page, "1:1", [], 1, [null, null, null, "Reviewed"]]);
    const answer = JSON.stringify([{ frameId: "root", elementId, evidence: "poor contrast", impact: "hard to read", correction: "stronger color",
      verification: "red", priority: 5, relatedFrameIds: [], operation: { scope: "element", changes: [{ prop: "color", value: "#b91c1c" }] } }]);
    const chat = { busy: false, review: (_: unknown, job: any) => job(async () => finishes ? answer : new Promise<string>(() => {})) };
    const review = new DesignReview(root, chat as any);
    (review as any).capture = async (_: string, frame: any) => ({ ...frame, inputs: new Map(), nodes: [{ id: elementId, file: page, cdId: "1:1", uses: [], tag: "button", text: "Reviewed", styles: {} }] });
    const { id } = review.start("http://unused", { flowId: "main" });
    const wanted = finishes ? "complete" : "reviewing";
    while (review.view(id).status !== wanted) await Bun.sleep(5);
    if (finishes) review.decide(id, { findingId: review.view(id).findings[0].id, decision: "accepted" });

    const restored = new DesignReview(root, chat as any).view(id);
    if (finishes) {
      expect(JSON.parse(JSON.stringify(restored.frames))).toEqual(JSON.parse(JSON.stringify(review.view(id).frames)));
      expect(restored.findings[0].correction).toBe("stronger color");
      expect(restored.findings[0].decision).toBe("accepted");
      expect(restored.stale).toBeUndefined();
      // Editing source marks the restored review as stale explicitly
      fs.writeFileSync(join(root, page), "<button>Changed</button>");
      expect(new DesignReview(root, chat as any).view(id).stale).toBe(true);
    } else {
      expect(restored.status).toBe("failed");
      expect(restored.error).toContain("interrupted");
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
