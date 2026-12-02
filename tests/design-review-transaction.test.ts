import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readReviewedSource } from "../src/review-sources";
import { planEdits } from "../src/edit";
import { commitReviewEdits, DesignReview } from "../src/design-review";

test("coordinated HTML styles use original offsets, reject conflicts, and restore after the second publish fails", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-transaction-"));
  const a = join(root, "a.html"), b = join(root, "b.html");
  const beforeA = "<span>A</span><span>B</span>", beforeB = "<span>C</span>";
  fs.writeFileSync(a, beforeA); fs.writeFileSync(b, beforeB);
  try {
    const edit = (file: string, cdId: string, value = "#f00") => ({ file, cdId, changes: [{ prop: "color" as const, value }] });
    expect(() => planEdits(root, [edit("a.html","1:1"),edit("a.html","1:1","#0f0")])).toThrow("disagree");
    const plans = planEdits(root, [edit("a.html","1:1"),edit("a.html","1:15"),edit("b.html","1:1")]);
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
      expect(fs.readdirSync(root).sort()).toEqual(["a.html","b.html"]);
    } finally { linkSpy.mockRestore(); }
    commitReviewEdits(root, plans);
    expect(fs.readFileSync(a, "utf8")).toBe(plans[0].after);
    expect(fs.readFileSync(b, "utf8")).toBe(plans[1].after);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const replaceInode of [false, true]) test(`rejects a source ${replaceInode ? "replacement" : "write"} after snapshot validation`, async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-plan-race-"));
  const page = "design/pages/Root.html", absolute = join(root, page);
  const source = "<button>Reviewed</button>", replacement = "<button>Unrelated replacement</button>";
  fs.mkdirSync(join(root, "design/pages"), { recursive: true });
  fs.mkdirSync(join(root, "design/flows"), { recursive: true });
  fs.writeFileSync(absolute, source);
  fs.writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({version:1,mode:"html",tailwind:false}));
  fs.writeFileSync(join(root, "design/flows/main.json"), JSON.stringify({frames:[{id:"root",page,x:0,y:0,w:430,h:700}]}));
  const elementId = JSON.stringify([page,"1:1",[],1,[null,null,null,"Reviewed"]]);
  const review = new DesignReview(root, {busy:false, review: (_, job) => job(async () => JSON.stringify([{
    frameId:"root", elementId, evidence:"poor contrast", impact:"difficult to read", correction:"set stronger color",
    verification:"Reviewed button gets red", priority:5, relatedFrameIds:[],
    operation:{scope:"element",changes:[{prop:"color",value:"#b91c1c"}]}
  }]))} as any);
  (review as any).capture = async (_, frame) => ({...frame,nodes:[{id:elementId,file:page,cdId:"1:1",uses:[],tag:"button",text:"Reviewed",styles:{}}]});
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
  const a = join(root, "a.html"), b = join(root, "b.html");
  const oldA = "<button>A</button>", oldB = "<button>B</button>", replacement = "<button>Concurrent</button>";
  fs.writeFileSync(a, oldA);
  fs.writeFileSync(b, oldB);
  try {
    const plans = planEdits(root, ["a.html", "b.html"].map((file) => ({ file, cdId: "1:1", changes: [{ prop: "color", value: "#f00" }] })));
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
    expect(fs.readdirSync(root).sort()).toEqual(["a.html", "b.html"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test("a fixture change during publication rolls back the accepted batch", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "cdesign-review-fixture-race-"));
  const a = join(root, "a.html"), b = join(root, "b.html"), fixture = join(root, "label.txt");
  const oldA = "<button>A</button>", oldB = "<button>B</button>";
  try {
    fs.writeFileSync(a, oldA);
    fs.writeFileSync(b, oldB);
    fs.writeFileSync(fixture, "First");
    const inputs = new Map([["label.txt", readReviewedSource(root, "label.txt").revision]]);
    const plans = planEdits(root, ["a.html", "b.html"].map((file) => ({ file, cdId: "1:1", changes: [{ prop: "color", value: "#f00" }] })));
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
