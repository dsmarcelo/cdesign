import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DesignReview } from "../src/design-review";
import { readComments, update, type Comment } from "../src/store";
import type { ReviewSession } from "../src/review-contract";

/** A temp project, a stub read-only agent and stub captures: no provider or browser runs. */

export const page = "design/pages/Root.tsx";
export const source = "export default () =>\n<main><button>Reviewed</button><p>Body</p></main>;";
export const button = JSON.stringify([page, "2:7", [], 1, [null, null, null, "Reviewed"]]);
export const paragraph = JSON.stringify([page, "2:32", [], 1, [null, null, null, "Body"]]);

export const finding = (extra: Record<string, unknown> = {}) => ({
  frameId: "root", elementId: button, evidence: "low contrast", impact: "hard to read", correction: "Use a stronger red",
  verification: "button is red", priority: 5, relatedFrameIds: [], operation: { scope: "element", changes: [{ prop: "color", value: "#b91c1c" }] }, ...extra,
});
export const proposal = (id: string, color: string) =>
  ({ ...finding({ id, correction: "Use " + color }), operation: { scope: "element", changes: [{ prop: "color", value: color }] } });

export function fixture(prefix: string) {
  const root = fs.mkdtempSync(join(tmpdir(), prefix));
  fs.mkdirSync(join(root, "design/pages"), { recursive: true });
  fs.mkdirSync(join(root, "design/flows"), { recursive: true });
  fs.writeFileSync(join(root, page), source);
  fs.writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));
  fs.writeFileSync(join(root, "design/flows/main.json"), JSON.stringify({ title: "Main", frames: [{ id: "root", page, x: 0, y: 0, w: 430, h: 700 }] }));
  const prompts: string[] = [];
  let answer: (prompt: string) => unknown = () => [];
  let gate: Promise<void> | null = null;
  const chat = {
    busy: false,
    isStagedEntry: () => false,
    review: (_: unknown, job: (turn: (prompt: string) => Promise<string>) => Promise<unknown>) => job(async (prompt) => {
      prompts.push(prompt);
      if (gate) await gate;
      const value = answer(prompt);
      return typeof value === "string" ? value : JSON.stringify(value);
    }),
  };
  const open = () => {
    const review = new DesignReview(root, chat as any);
    (review as any).capture = async (_: string, frame: any) => ({ ...frame, issues: [], inputs: new Map(), nodes: [
      { id: button, file: page, cdId: "2:7", uses: [], tag: "button", text: "Reviewed", styles: { color: "#111111" } },
      { id: paragraph, file: page, cdId: "2:32", uses: [], tag: "p", text: "Body", styles: { color: "#111111" } },
    ] });
    return review;
  };
  const note = (id: string, extra: Partial<Comment> = {}) => update(root, (list) => {
    list.push({ id, file: page, cdId: "2:7", uses: [], snippet: "", selector: "button", text: "Note " + id, status: "draft", createdAt: new Date().toISOString(), ...extra });
  });
  return {
    root, prompts, open, note, review: open(),
    stored: (id: string) => readComments(root).find((c) => c.id === id)!,
    set reply(v: unknown) { answer = () => v; },
    set answer(fn: (prompt: string) => unknown) { answer = fn; },
    hold() { let done!: () => void; gate = new Promise((r) => (done = r)); return () => { gate = null; done(); }; },
    remove: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export async function until(read: () => ReviewSession, ok: (v: ReviewSession) => boolean, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error("Timed out: " + JSON.stringify(v, null, 1).slice(0, 2000));
    await Bun.sleep(10);
  }
}
export const complete = (s: ReviewSession) => s.status === "complete" || s.status === "failed";
