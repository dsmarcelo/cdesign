import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectChat } from "../src/chat";
import { DesignReview } from "../src/design-review";
import { addFrame, createFlow, deleteFlow, listFlows, readFlow, stackFrame, updateFlow } from "../src/flows";
import { createReviewVariants, variantDir, variantFoldersInFrames } from "../src/review-variants";
import { projectId, readComments, update as updateComments } from "../src/store";
import { captureFiles, recordCommentUndo, recordFileUndo, stepUndo, UNDO_LIMIT, undoState } from "../src/undo";

const temps: string[] = [];
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("unified undo/redo", () => {
  test("replace original is completely undoable and redoable (files, new files, deleted variant folders, binary assets, and stack)", async () => {
    const root = makeTemp("cdesign-undo-replace-");
    mkdirSync(join(root, "design/pages"), { recursive: true });
    mkdirSync(join(root, "design/components"), { recursive: true });
    writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));

    const page = "design/pages/vendas.tsx";
    const card = "design/components/Card.tsx";
    const helper = "design/components/Helper.tsx";
    const origPage = `import { Card } from "../components/Card";\nexport default function Vendas() { return <main><h1>Original</h1><Card /></main>; }\n`;
    const origCard = `export function Card() { return <div>Card v0</div>; }\n`;
    writeFileSync(join(root, page), origPage);
    writeFileSync(join(root, card), origCard);

    const { id: flowId } = createFlow(root, "Vendas");
    const source = { id: "vendas", title: "Vendas", page, x: 0, y: 0, w: 1280, h: 900 };
    updateFlow(root, flowId, { frames: [source] });

    const firstBatch = createReviewVariants(root, [source], [source], ["Take 1", "Take 2"]);
    const v1Page = firstBatch.added[0].page;
    const v2Page = firstBatch.added[1].page;
    const v1Folder = variantDir(v1Page)!;
    const v2Folder = variantDir(v2Page)!;

    const v1Content = `import { Card } from "../components/Card";\nexport default function Vendas() { return <main><h1>Wrong Take 1</h1><Card /></main>; }\n`;
    const v2Content = `import { Card } from "../components/Card";\nexport default function Vendas() { return <main><h1>Take 2</h1><Card /></main>; }\n`;
    writeFileSync(join(root, v1Page), v1Content);
    writeFileSync(join(root, v2Page), v2Content);

    // Add a binary asset inside v1 to verify byte-for-byte backup/restore.
    const binAsset = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    writeFileSync(join(root, v1Folder, "asset.png"), binAsset);

    // Iterate on v1, modify Card, and add a new Helper component.
    const iterBatch = createReviewVariants(root, [source], [{ ...source, page: v1Page }], ["Iterated"]);
    const iterPage = iterBatch.added[0].page;
    const iterFolder = variantDir(iterPage)!;
    writeFileSync(join(root, iterFolder + v1Folder + card), `export function Card() { return <div>Card wrong iter</div>; }\n`);
    mkdirSync(join(root, iterFolder, "design/components"), { recursive: true });
    writeFileSync(join(root, iterFolder, helper), `export function Helper() { return <p>New helper</p>; }\n`);

    stackFrame(root, flowId, "vendas", v1Page, "Take 1");
    stackFrame(root, flowId, "vendas", v2Page, "Take 2");
    stackFrame(root, flowId, "vendas", iterPage, "Iterated");

    const chat = new ProjectChat(root);
    const review = new DesignReview(root, chat);
    try {
      // Replace original with the wrong iterated variant.
      const replaced = review.replace(flowId, { frameId: "vendas", page: iterPage });
      expect(replaced.updatedFiles.sort()).toEqual([card, helper, page]);
      expect(readFileSync(join(root, page), "utf8")).toContain("Wrong Take 1");
      expect(readFileSync(join(root, card), "utf8")).toContain("Card wrong iter");
      expect(existsSync(join(root, helper))).toBe(true);
      expect(existsSync(join(root, v1Folder))).toBe(false);
      expect(existsSync(join(root, v2Folder))).toBe(false);
      expect(existsSync(join(root, iterFolder))).toBe(false);
      expect(readFlow(root, flowId).frames[0].stack).toBeUndefined();

      expect(undoState(root)).toMatchObject({
        canUndo: true,
        canRedo: false,
        undoKind: "replace",
        undoLabel: 'Replaced original with "Iterated"',
      });

      // Undo restores originals, removes newly created helper, restores all variant folders + binary asset + stack.
      const u = stepUndo(root, "undo");
      expect(u.status).toBe(200);
      expect(u.body.ok).toBe(true);
      expect(u.flowsChanged).toBe(true);
      expect(u.filesChanged).toBe(true);
      expect(readFileSync(join(root, page), "utf8")).toBe(origPage);
      expect(readFileSync(join(root, card), "utf8")).toBe(origCard);
      expect(existsSync(join(root, helper))).toBe(false);
      expect(existsSync(join(root, v1Folder))).toBe(true);
      expect(existsSync(join(root, v2Folder))).toBe(true);
      expect(existsSync(join(root, iterFolder))).toBe(true);
      expect(readFileSync(join(root, v1Folder, "asset.png")).equals(binAsset)).toBe(true);
      const restoredFrame = readFlow(root, flowId).frames[0];
      expect(restoredFrame.originalPage).toBe(page);
      expect(restoredFrame.stack?.length).toBe(4);

      // Redo re-applies the replacement cleanly.
      const r = stepUndo(root, "redo");
      expect(r.status).toBe(200);
      expect(readFileSync(join(root, page), "utf8")).toContain("Wrong Take 1");
      expect(readFileSync(join(root, card), "utf8")).toContain("Card wrong iter");
      expect(existsSync(join(root, helper))).toBe(true);
      expect(existsSync(join(root, v1Folder))).toBe(false);
      expect(existsSync(join(root, iterFolder))).toBe(false);
      expect(readFlow(root, flowId).frames[0].stack).toBeUndefined();
    } finally {
      await chat.close();
    }
  });

  test("discard stack is undoable and redoable", async () => {
    const root = makeTemp("cdesign-undo-discard-");
    mkdirSync(join(root, "design/pages"), { recursive: true });
    writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: false }));
    const page = "design/pages/home.tsx";
    writeFileSync(join(root, page), `export default function Home() { return <h1>Home</h1>; }\n`);

    const { id: flowId } = createFlow(root, "Main");
    const source = { id: "home", title: "Home", page, x: 0, y: 0, w: 402, h: 874 };
    updateFlow(root, flowId, { frames: [source] });
    const batch = createReviewVariants(root, [source], [source], ["Take 1"]);
    const v1Page = batch.added[0].page;
    const v1Folder = variantDir(v1Page)!;
    writeFileSync(join(root, v1Page), `export default function Home() { return <h1>Alt</h1>; }\n`);
    stackFrame(root, flowId, "home", v1Page, "Take 1");

    const chat = new ProjectChat(root);
    const review = new DesignReview(root, chat);
    try {
      review.discard(flowId, { frameId: "home" });
      expect(existsSync(join(root, v1Folder))).toBe(false);
      expect(readFlow(root, flowId).frames[0].stack).toBeUndefined();

      expect(stepUndo(root, "undo").status).toBe(200);
      expect(existsSync(join(root, v1Folder))).toBe(true);
      expect(readFileSync(join(root, v1Page), "utf8")).toContain("Alt");
      expect(readFlow(root, flowId).frames[0].stack?.length).toBe(2);

      expect(stepUndo(root, "redo").status).toBe(200);
      expect(existsSync(join(root, v1Folder))).toBe(false);
      expect(readFlow(root, flowId).frames[0].stack).toBeUndefined();
    } finally {
      await chat.close();
    }
  });

  test("conflict detection blocks overwriting external edits until force is passed", () => {
    const root = makeTemp("cdesign-undo-conflict-");
    mkdirSync(join(root, "design/pages"), { recursive: true });
    const page = "design/pages/page.tsx";
    writeFileSync(join(root, page), "v1");
    const before = captureFiles(root, [page]);
    writeFileSync(join(root, page), "v2");
    recordFileUndo(root, { label: "Edit page", kind: "edit", before });

    // External modification after the recorded edit.
    writeFileSync(join(root, page), "external");
    const blocked = stepUndo(root, "undo");
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ ok: false, code: "conflict", canUndo: true });
    expect(readFileSync(join(root, page), "utf8")).toBe("external");

    // Restoring expected content allows clean undo.
    writeFileSync(join(root, page), "v2");
    expect(stepUndo(root, "undo").status).toBe(200);
    expect(readFileSync(join(root, page), "utf8")).toBe("v1");
  });

  test("comment undo/redo preserves unrelated concurrent comments", () => {
    const root = makeTemp("cdesign-undo-comments-");
    const c1 = { id: "aaa", file: "design/pages/a.tsx", cdId: "1:1", uses: [], selector: "h1", snippet: "<h1>", text: "First", status: "draft" as const, createdAt: "2026-01-01T00:00:00Z" };
    const c2 = { id: "bbb", file: "design/pages/a.tsx", cdId: "2:1", uses: [], selector: "p", snippet: "<p>", text: "Second", status: "draft" as const, createdAt: "2026-01-01T00:01:00Z" };
    updateComments(root, (l) => l.push(c1));
    const before = readComments(root);
    updateComments(root, (l) => l.splice(0, 1));
    recordCommentUndo(root, "Deleted comment", before, readComments(root));

    // Concurrent agent/user adds c2.
    updateComments(root, (l) => l.push(c2));

    expect(stepUndo(root, "undo").status).toBe(200);
    expect(readComments(root).map((c) => c.id).sort()).toEqual(["aaa", "bbb"]);

    expect(stepUndo(root, "redo").status).toBe(200);
    expect(readComments(root).map((c) => c.id)).toEqual(["bbb"]);
  });

  test("journal enforces UNDO_LIMIT and prunes orphaned blobs", () => {
    const root = makeTemp("cdesign-undo-limit-");
    mkdirSync(join(root, "design/pages"), { recursive: true });
    const page = "design/pages/a.tsx";
    for (let i = 0; i < UNDO_LIMIT + 5; i++) {
      writeFileSync(join(root, page), `v${i}`);
      const before = captureFiles(root, [page]);
      writeFileSync(join(root, page), `v${i + 1}`);
      recordFileUndo(root, { label: `Edit ${i}`, kind: "edit", before });
    }
    const st = undoState(root);
    expect(st.undoCount).toBe(UNDO_LIMIT);
    const blobs = readdirSync(join(root, ".cdesign/undo/blobs"));
    expect(blobs.length).toBeLessThanOrEqual(UNDO_LIMIT + 1);
  });

  test("daemon endpoints expose unified undo/redo for flows, tokens, comments, and deleteFlow", async () => {
    const root = makeTemp("cdesign-undo-daemon-");
    const home = makeTemp("cdesign-undo-home-");
    mkdirSync(join(root, "design/pages"), { recursive: true });
    writeFileSync(join(root, "design/cdesign.json"), JSON.stringify({ version: 1, mode: "react", tailwind: true }));
    writeFileSync(join(root, "design/tailwind.css"), `@import "tailwindcss";\n@theme {\n  --color-primary: #111111;\n}\n`);
    const page = "design/pages/home.tsx";
    writeFileSync(join(root, page), `export default function Home() { return <h1>Home</h1>; }\n`);

    const daemon = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "serve", root, "--port", "0"], {
      env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      let port = 0;
      for (let i = 0; i < 200 && !port; i++) {
        try { port = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).port; } catch { await Bun.sleep(50); }
      }
      const pid = projectId(root);
      const get = (p: string) => fetch(`http://127.0.0.1:${port}/__cd/${p}?project=${pid}`).then((r) => r.json() as Promise<any>);
      const post = (p: string, body?: unknown) => fetch(`http://127.0.0.1:${port}/__cd/${p}?project=${pid}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      }).then(async (r) => ({ status: r.status, ...(await r.json() as any) }));

      expect(await get("undo")).toMatchObject({ canUndo: false, canRedo: false });

      // Create flow -> add frame -> delete flow -> undo delete restores flow & frame.
      const created = await post("flows", { title: "Checkout" });
      expect(created.status).toBe(200);
      const flowId = created.flow.id;
      const updated = await post(`flows/${flowId}`, { frames: [{ id: "home", page, x: 0, y: 0, w: 402, h: 874 }] });
      expect(updated.status).toBe(200);
      const deleted = await post(`flows/${flowId}/delete`, {});
      expect(deleted.status).toBe(200);
      expect(listFlows(root).length).toBe(0);

      expect(await post("undo")).toMatchObject({ ok: true, status: 200, flowsChanged: true });
      expect(listFlows(root).length).toBe(1);
      expect(readFlow(root, flowId).frames[0].page).toBe(page);

      // Token edit -> undo restores CSS -> redo reapplies.
      const tokBefore = readFileSync(join(root, "design/tailwind.css"), "utf8");
      const preview = await post("tokens/preview", { section: "color", name: "primary", value: "#ff0000" });
      expect(preview.ok).toBe(true);
      const edit = await post("tokens/edit", { section: "color", name: "primary", value: "#ff0000", expectedHash: preview.hash });
      expect(edit.ok).toBe(true);
      expect(readFileSync(join(root, "design/tailwind.css"), "utf8")).toContain("#ff0000");

      expect(await post("undo")).toMatchObject({ ok: true, status: 200, kind: "token" });
      expect(readFileSync(join(root, "design/tailwind.css"), "utf8")).toBe(tokBefore);
      expect(await post("redo")).toMatchObject({ ok: true, status: 200, kind: "token" });
      expect(readFileSync(join(root, "design/tailwind.css"), "utf8")).toContain("#ff0000");

      // Comment add -> undo removes -> redo restores.
      const c = await post("comments", { file: page, cdId: "1:1", text: "Make it pop" });
      expect(c.status).toBe("draft");
      expect(readComments(root).length).toBe(1);
      expect(await post("undo")).toMatchObject({ ok: true, status: 200, commentsChanged: true });
      expect(readComments(root).length).toBe(0);
      expect(await post("redo")).toMatchObject({ ok: true, status: 200, commentsChanged: true });
      expect(readComments(root).length).toBe(1);
    } finally {
      daemon.kill();
      await daemon.exited;
    }
  });
});
