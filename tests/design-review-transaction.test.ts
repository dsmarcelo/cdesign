import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readReviewedSource } from "../src/review-sources";
import { planEdits } from "../src/edit";
import { commitReviewEdits, DesignReview } from "../src/design-review";

/** The markup starts at column 1 of line 2, so element ids are easy to read. */
const tsx = (body: string) => `export default () =>\n${body};\n`;

test("coordinated styles use original offsets, reject conflicts, and restore after the second publish fails", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-transaction-"));
  const a = join(root, "a.tsx"), b = join(root, "b.tsx");
  const beforeA = tsx("<div><i>A</i><i>B</i></div>"), beforeB = tsx("<span>C</span>");
  fs.writeFileSync(a, beforeA); fs.writeFileSync(b, beforeB);
  try {
    const edit = (file: string, cdId: string, value = "#f00") => ({ file, cdId, changes: [{ prop: "color" as const, value }] });
    expect(() => planEdits(root, [edit("a.tsx","2:1"),edit("a.tsx","2:1","#0f0")])).toThrow("disagree");
    const plans = planEdits(root, [edit("a.tsx","2:6"),edit("a.tsx","2:14"),edit("b.tsx","2:1")]);
    expect(plans[0].after.match(/#f00/g)).toHaveLength(2);
    const link = fs.linkSync;
    let injected = false;
    const linkSpy = spyOn(fs, "linkSync").mockImplementation((from, to) => {
      if (to === b && !String(from).endsWith(".bak")) { injected = true; throw new Error("Injected second publish failure"); }
      return link(from, to);
    });
    try {
      expect(() => commitReviewEdits(root, plans)).toThrow("Injected second publish failure");
      expect(injected).toBe(true);
      expect(fs.readFileSync(a, "utf8")).toBe(beforeA);
      expect(fs.readFileSync(b, "utf8")).toBe(beforeB);
      expect(fs.readdirSync(root).sort()).toEqual(["a.tsx","b.tsx"]);
    } finally { linkSpy.mockRestore(); }
    commitReviewEdits(root, plans);
    expect(fs.readFileSync(a, "utf8")).toBe(plans[0].after);
    expect(fs.readFileSync(b, "utf8")).toBe(plans[1].after);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const replaceInode of [false, true]) test(`rejects a source ${replaceInode ? "replacement" : "write"} after snapshot validation`, async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-plan-race-"));
  const page = "design/pages/Root.tsx", absolute = join(root, page);
  const source = tsx("<button>Reviewed</button>"), replacement = tsx("<button>Unrelated replacement</button>");
  fs.mkdirSync(join(root, "design/pages"), { recursive: true });
  fs.mkdirSync(join(root, "design/flows"), { recursive: true });
  fs.writeFileSync(absolute, source);
  fs.writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({version:1,mode:"react",tailwind:false}));
  fs.writeFileSync(join(root, "design/flows/main.json"), JSON.stringify({frames:[{id:"root",page,x:0,y:0,w:430,h:700}]}));
  const elementId = JSON.stringify([page,"2:1",[],1,[null,null,null,"Reviewed"]]);
  const review = new DesignReview(root, {busy:false, review: (_, job) => job(async () => JSON.stringify([{
    frameId:"root", elementId, evidence:"poor contrast", impact:"difficult to read", correction:"set stronger color",
    verification:"Reviewed button gets red", priority:5, relatedFrameIds:[],
    operation:{scope:"element",changes:[{prop:"color",value:"#b91c1c"}]}
  }]))} as any);
  (review as any).capture = async (_, frame) => ({...frame,nodes:[{id:elementId,file:page,cdId:"2:1",uses:[],tag:"button",text:"Reviewed",styles:{}}]});
  try {
    const started = review.start("http://unused", {flowId:"main"});
    let current = review.view(started.id);
    while (current.status==="reviewing" || current.status==="capturing") {
      await Bun.sleep(5);
      current = review.view(started.id);
    }
    expect(current.status).toBe("complete");
    const finding = current.findings[0];
    review.decide(started.id, {findingId:finding.id,revision:finding.revision,decision:"accepted"});
    const originalRealpath = fs.realpathSync;
    let inspections = 0, injected = false;
    const inspect = spyOn(fs, "realpathSync").mockImplementation(((path: Parameters<typeof fs.realpathSync>[0], options: unknown) => {
      const resolved = originalRealpath(path, options as any);
      if (path === absolute && ++inspections === 2) {
        injected = true;
        if (replaceInode) {
          fs.writeFileSync(absolute + ".tmp", source);
          fs.renameSync(absolute + ".tmp", absolute);
        } else fs.writeFileSync(absolute, replacement);
      }
      return resolved;
    }) as typeof fs.realpathSync);
    try {
      await expect(review.apply("http://unused", started.id, {findings:[[finding.id,finding.revision]]})).rejects.toThrow("changed");
      expect(injected).toBe(true);
      expect(review.view(started.id).findings[0].decision).toBe("accepted");
      expect(fs.readFileSync(absolute, "utf8")).toBe(replaceInode ? source : replacement);
    } finally { inspect.mockRestore(); }
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test("a replacement at commit time keeps the external source and rolls back earlier writes", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-publish-race-"));
  const a = join(root, "a.tsx"), b = join(root, "b.tsx");
  const oldA = tsx("<button>A</button>"), oldB = tsx("<button>B</button>"), replacement = tsx("<button>Concurrent</button>");
  fs.writeFileSync(a, oldA);
  fs.writeFileSync(b, oldB);
  try {
    const plans = planEdits(root, ["a.tsx", "b.tsx"].map((file) => ({ file, cdId: "2:1", changes: [{ prop: "color", value: "#f00" }] })));
    const rename = fs.renameSync;
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (from === b && String(to).endsWith(".bak")) {
        fs.writeFileSync(b + ".new", replacement);
        rename(b + ".new", b);
      }
      rename(from, to);
    });
    try { expect(() => commitReviewEdits(root, plans)).toThrow("changed or was replaced"); }
    finally { spy.mockRestore(); }
    expect(fs.readFileSync(a, "utf8")).toBe(oldA);
    expect(fs.readFileSync(b, "utf8")).toBe(replacement);
    expect(fs.readdirSync(root).sort()).toEqual(["a.tsx", "b.tsx"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test("a fixture change during publication rolls back the accepted batch", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-fixture-race-"));
  const a = join(root, "a.tsx"), b = join(root, "b.tsx"), fixture = join(root, "label.txt");
  const oldA = tsx("<button>A</button>"), oldB = tsx("<button>B</button>");
  try {
    fs.writeFileSync(a, oldA);
    fs.writeFileSync(b, oldB);
    fs.writeFileSync(fixture, "First");
    const inputs = new Map([["label.txt", readReviewedSource(root, "label.txt").revision]]);
    const plans = planEdits(root, ["a.tsx", "b.tsx"].map((file) => ({ file, cdId: "2:1", changes: [{ prop: "color", value: "#f00" }] })));
    const link = fs.linkSync;
    const spy = spyOn(fs, "linkSync").mockImplementation((from, to) => {
      link(from, to);
      if (to === a && !String(from).endsWith(".bak")) fs.writeFileSync(fixture, "Replacement");
    });
    try { expect(() => commitReviewEdits(root, plans, undefined, inputs)).toThrow("Rendered evidence changed"); }
    finally { spy.mockRestore(); }
    expect(fs.readFileSync(a, "utf8")).toBe(oldA);
    expect(fs.readFileSync(b, "utf8")).toBe(oldB);
    expect(fs.readFileSync(fixture, "utf8")).toBe("Replacement");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("component and multi-element review findings report componentGroups, preserve subsets, auto-expand element scope, and apply across repeated elements", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-multi-"));
  const page = "design/pages/Nav.tsx";
  const comp = "design/components/Item.tsx";
  fs.mkdirSync(join(root, "design/pages"), { recursive: true });
  fs.mkdirSync(join(root, "design/components"), { recursive: true });
  fs.mkdirSync(join(root, "design/flows"), { recursive: true });
  fs.writeFileSync(join(root, page), tsx("<main><button>One</button><button>Two</button></main>"));
  fs.writeFileSync(join(root, comp), 'export default ({ label }: { label: string }) =>\n<div style={{ backgroundColor: "#f4f4f5" }}>{label}</div>;\n');
  fs.writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));
  fs.writeFileSync(join(root, "design/flows/main.json"), JSON.stringify({ frames: [{ id: "nav", page, x: 0, y: 0, w: 430, h: 700 }] }));
  const idItem1 = JSON.stringify([comp, "2:1", [`${page}:2:7`], 1, [null, null, null, "Painel"]]);
  const idItem2 = JSON.stringify([comp, "2:1", [`${page}:2:20`], 1, [null, null, null, "Serviços"]]);
  const idItem3 = JSON.stringify([comp, "2:1", [`${page}:2:35`], 1, [null, null, null, "Vendas"]]);
  const idBtn1 = JSON.stringify([page, "2:7", [], 1, [null, null, null, "One"]]);
  const idBtn2 = JSON.stringify([page, "2:27", [], 1, [null, null, null, "Two"]]);
  const nodes = [
    { id: idItem1, file: comp, cdId: "2:1", uses: [`${page}:2:7`], tag: "div", text: "Painel", styles: {} },
    { id: idItem2, file: comp, cdId: "2:1", uses: [`${page}:2:20`], tag: "div", text: "Serviços", styles: {} },
    { id: idItem3, file: comp, cdId: "2:1", uses: [`${page}:2:35`], tag: "div", text: "Vendas", styles: {} },
    { id: idBtn1, file: page, cdId: "2:7", uses: [], tag: "button", text: "One", styles: {} },
    { id: idBtn2, file: page, cdId: "2:27", uses: [], tag: "button", text: "Two", styles: {} },
  ];
  let capturedPrompt = "";
  const review = new DesignReview(root, {
    busy: false,
    review: (_: unknown, job: (turn: (prompt: string) => Promise<string>) => Promise<void>) => job(async (prompt) => {
      capturedPrompt = prompt;
      return JSON.stringify([
        {
          frameId: "nav",
          elementId: idItem1,
          elementIds: [idItem1, idItem2],
          evidence: "Collapsed items use gray fill",
          impact: "Reduces hierarchy",
          correction: "Use transparent background on collapsed sidebar sections",
          verification: "Collapsed items are transparent while active remains tinted",
          priority: 5,
          relatedFrameIds: [],
          preview: { styles: { "background-color": "transparent" } },
        },
        {
          frameId: "nav",
          elementId: idItem1,
          evidence: "All sidebar items share low-contrast border",
          impact: "Hard to separate",
          correction: "Strengthen border color on sidebar item component",
          verification: "All 3 component instances update",
          priority: 4,
          relatedFrameIds: [],
          operation: { scope: "element", changes: [{ prop: "border-color", value: "#d4d4d8" }] },
        },
        {
          frameId: "nav",
          elementId: idBtn1,
          elementIds: [idBtn1, idBtn2],
          evidence: "Repeated buttons should share stronger text contrast",
          impact: "Low legibility",
          correction: "Use dark text across both repeated action buttons",
          verification: "Both buttons render with #111827",
          priority: 3,
          relatedFrameIds: [],
          operation: { scope: "element", changes: [{ prop: "color", value: "#111827" }] },
        },
      ]);
    }),
  } as any);
  (review as any).capture = async (_: string, frame: any) => ({ ...frame, nodes });
  try {
    const started = review.start("http://unused", { flowId: "main" });
    let current = review.view(started.id);
    while (current.status === "reviewing" || current.status === "capturing") {
      await Bun.sleep(5);
      current = review.view(started.id);
    }
    expect(current.status).toBe("complete");
    const evidence = JSON.parse(capturedPrompt.split("Captured evidence JSON:\n")[1]);
    expect(evidence.componentGroups).toEqual([
      { frameId: "nav", source: `${comp}:2:1`, tag: "div", count: 3, elementIds: [idItem1, idItem2, idItem3] },
    ]);
    // Explicit subset preserved (excludes idItem3, so componentSource is not forced onto the excluded instance).
    const subsetFinding = current.findings.find((f) => f.priority === 5)!;
    expect(subsetFinding.elementIds).toEqual([idItem1, idItem2]);
    expect(subsetFinding.componentSource).toBeUndefined();
    // Component-level element scope auto-expands to all 3 instances and attaches componentSource for cross-frame preview.
    const componentFinding = current.findings.find((f) => f.priority === 4)!;
    expect(componentFinding.elementIds).toEqual([idItem1, idItem2, idItem3]);
    expect(componentFinding.componentSource).toEqual({ file: comp, cdId: "2:1" });
    // Repeated separate elements accepted and applied atomically.
    const repeatedFinding = current.findings.find((f) => f.priority === 3)!;
    expect(repeatedFinding.elementIds).toEqual([idBtn1, idBtn2]);
    review.decide(started.id, { findingId: repeatedFinding.id, revision: repeatedFinding.revision, decision: "accepted" });
    const handoff = review.handoff(started.id);
    expect(handoff).toContain("Affected elements (2, 2 separate sources");
    await review.apply("http://unused", started.id, { findings: [[repeatedFinding.id, repeatedFinding.revision]] });
    const updatedPage = fs.readFileSync(join(root, page), "utf8");
    expect(updatedPage.match(/#111827/g)).toHaveLength(2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("applyPlan summarizes accepted/deferred/rejected, detects conflicts before writing, and apply reports results while preserving unapplied choices", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-plan-"));
  const page = "design/pages/Plan.tsx";
  const initial = tsx("<main><button>One</button><button>Two</button><p>Note</p></main>");
  try {
    fs.mkdirSync(join(root, "design/pages"), { recursive: true });
    fs.mkdirSync(join(root, "design/flows"), { recursive: true });
    fs.writeFileSync(join(root, page), initial);
    fs.writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));
    fs.writeFileSync(join(root, "design/flows/main.json"), JSON.stringify({ frames: [{ id: "p1", page, x: 0, y: 0, w: 430, h: 700 }] }));
    const id1 = JSON.stringify([page, "2:7", [], 1, [null, null, null, "One"]]);
    const id2 = JSON.stringify([page, "2:27", [], 1, [null, null, null, "Two"]]);
    const nodes = [
      { id: id1, file: page, cdId: "2:7", uses: [], tag: "button", text: "One", styles: {} },
      { id: id2, file: page, cdId: "2:27", uses: [], tag: "button", text: "Two", styles: {} },
    ];
    const answer = JSON.stringify([
      { frameId: "p1", elementId: id1, evidence: "weak", impact: "low", correction: "Darken One", verification: "check", priority: 5, relatedFrameIds: [], operation: { scope: "element", changes: [{ prop: "color", value: "#111827" }] } },
      { frameId: "p1", elementId: id2, evidence: "layout", impact: "mid", correction: "Restructure Two", verification: "check", priority: 4, relatedFrameIds: [] },
      { frameId: "p1", elementId: id2, evidence: "copy", impact: "low", correction: "Shorten Two", verification: "check", priority: 3, relatedFrameIds: [] },
    ]);
    const review = new DesignReview(root, { busy: false, review: (_: unknown, job: any) => job(async () => answer) } as any);
    (review as any).capture = async (_: string, frame: any) => ({ ...frame, inputs: new Map(), nodes });
    const started = review.start("http://unused", { flowId: "main" });
    while (["capturing", "reviewing"].includes(review.view(started.id).status)) await Bun.sleep(5);
    const [f1, f2, f3] = review.view(started.id).findings;
    review.decide(started.id, { findingId: f1.id, revision: f1.revision, decision: "accepted" });
    review.decide(started.id, { findingId: f2.id, revision: f2.revision, decision: "accepted" }); // structural (no direct operation)
    review.decide(started.id, { findingId: f3.id, revision: f3.revision, decision: "dismissed" });

    // Pre-apply plan with no conflicts
    const clean = review.applyPlan(started.id);
    expect(clean.counts).toEqual({ accepted: 2, applicable: 1, deferred: 0, rejected: 1, applied: 0 });
    expect(clean.files).toEqual([page]);
    expect(clean.conflicts).toEqual([]);

    // Changing the source file produces a clear conflict before writing
    fs.writeFileSync(join(root, page), initial + "// external");
    const conflicted = review.applyPlan(started.id);
    expect(conflicted.conflicts).toEqual([expect.objectContaining({ file: page, reason: expect.stringContaining("changed") })]);

    // Restoring source allows transactional apply; report records applied + skipped while preserving f2 (accepted) and f3 (dismissed)
    fs.writeFileSync(join(root, page), initial);
    const applied = await review.apply("http://unused", started.id, { findings: [[f1.id, f1.revision]] });
    expect(applied.lastApplyReport).toEqual({
      applied: [f1.id],
      skipped: [f2.id],
      failed: [],
      files: [page],
      settledNotes: [],
    });
    expect(applied.findings.find((f) => f.id === f1.id)?.decision).toBe("applied");
    expect(applied.findings.find((f) => f.id === f2.id)?.decision).toBe("accepted");
    expect(applied.findings.find((f) => f.id === f3.id)?.decision).toBe("dismissed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
