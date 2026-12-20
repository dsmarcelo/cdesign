import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFlows, readFlow, newFlow, createFlow, updateFlow, deleteFlow, addFrame, stackFrame, removeFrame, pageFlowNote, flowText } from "../src/flows";
import { createReviewVariants, stagedVariantEntry, visibleVariantEntry } from "../src/review-variants";
import { configure } from "../src/project";
import { projectId } from "../src/store";
import { FlowSaver, type FlowTransport } from "../ui/flow-save";
import type { FlowFrame } from "../ui/lib";

const cli = join(import.meta.dir, "..", "src", "cli.ts");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function project() {
  const root = mkdtempSync(join(tmpdir(), "cdesign-flows-"));
  dirs.push(root);
  const put = (f: string, s: string) => { mkdirSync(join(root, f, ".."), { recursive: true }); writeFileSync(join(root, f), s); };
  configure(root, { mode: "react", tailwind: false });
  put("design/design-system.md", "# DS\n");
  put("design/pages/vendas/nova-venda.tsx", "export default function P(){return <main>page</main>}");
  put("design/pages/vendas/lista.tsx", "export default function P(){return <main>lista</main>}");
  put("design/flows/nova-venda.json", JSON.stringify({
    title: "Nova venda",
    frames: [
      { id: "lista", title: "Vendas", page: "design/pages/vendas/lista.tsx", x: 0, y: 0, w: 402, h: 874 },
      { id: "cliente", page: "design/pages/vendas/nova-venda.tsx#venda/cliente", x: 500, y: 40, w: 402, h: 874 },
    ],
  }));
  return { root, put };
}

test("flows parse frames, validate pages and fill in missing positions", () => {
  const { root, put } = project();
  const [f] = listFlows(root);
  expect(f.title).toBe("Nova venda");
  expect(f.frames.map((x) => [x.id, x.x, x.y])).toEqual([["lista", 0, 0], ["cliente", 500, 40]]);
  expect(f.errors).toEqual([]);

  put("design/flows/bad.json", JSON.stringify({ frames: [{ id: "a", page: "design/pages/missing.tsx#x" }, { id: "a", page: "design/pages/vendas/lista.tsx" }, { id: "Bad Id", page: "x" }, { id: "n" }, { page: "design/pages/vendas/lista.tsx", w: 1280, h: 800 }] }));
  const bad = readFlow(root, "bad");
  expect(bad.errors.join("\n")).toContain('frame "a": page file not found: design/pages/missing.tsx');
  expect(bad.errors.join("\n")).toContain('duplicate frame id "a"');
  expect(bad.errors.join("\n")).toContain("frame id must be lowercase");
  expect(bad.errors.join("\n")).toContain('frame "n": needs a page');
  // A frame without a position goes after the others; one without an id gets one from its page.
  expect(bad.frames.at(-1)).toEqual({ id: "lista", page: "design/pages/vendas/lista.tsx", x: 402 + 80, y: 0, w: 1280, h: 800 });

  put("design/flows/broken.json", "{");
  expect(readFlow(root, "broken").errors[0]).toContain("invalid JSON");
});

test("old step/link flows open as frames of their pages", () => {
  const { root, put } = project();
  put("design/flows/old.json", JSON.stringify({
    title: "Old",
    steps: [
      { id: "cliente", title: "Cliente", wireframe: "design/wireframe/c.tsx", page: "design/pages/vendas/nova-venda.tsx" },
      { id: "ok", decision: "Encontrado?" },
      { id: "itens", title: "Itens", wireframe: "design/wireframe/i.tsx" },
      { id: "lista", page: "design/pages/vendas/lista.tsx" },
    ],
    links: [{ from: "cliente", to: "ok" }],
  }));
  const f = readFlow(root, "old");
  expect(f.errors).toEqual([]);
  expect(f.frames.map((x) => [x.id, x.title, x.x])).toEqual([["cliente", "Cliente", 0], ["lista", undefined, 482]]);
  updateFlow(root, "old", { title: "Old flow" });
  const saved = JSON.parse(readFileSync(join(root, "design/flows/old.json"), "utf8"));
  expect(saved.steps).toBeUndefined();
  expect(saved.frames).toHaveLength(2);
});

test("tabs are created, renamed, laid out and deleted", () => {
  const { root } = project();
  expect(newFlow(root, "cadastro", "Cadastro")).toBe("design/flows/cadastro.json");
  expect(() => newFlow(root, "cadastro")).toThrow("already exists");
  expect(() => newFlow(root, "No")).toThrow("lowercase");
  expect(createFlow(root, "Cadastro").id).toBe("cadastro-2");
  expect(createFlow(root, "Revisão de pedido").id).toBe("revisao-de-pedido");

  const f = updateFlow(root, "cadastro", { title: "Cadastro novo", frames: [{ page: "design/pages/vendas/lista.tsx", x: 10.4, y: -20, w: 50, h: 9000 }] });
  expect(f.title).toBe("Cadastro novo");
  expect(f.frames).toEqual([{ id: "lista", page: "design/pages/vendas/lista.tsx", x: 10, y: -20, w: 200, h: 4000 }]);
  expect(() => updateFlow(root, "cadastro", { frames: [{ page: "design/pages/nope.tsx" }] })).toThrow("page file not found");
  expect(() => updateFlow(root, "nope", { title: "x" })).toThrow("does not exist");

  const added = addFrame(root, "cadastro", "design/pages/vendas/nova-venda.tsx#venda/cliente", "Cliente");
  expect(added).toEqual({ id: "cliente", title: "Cliente", page: "design/pages/vendas/nova-venda.tsx#venda/cliente", x: 290, y: -20, w: 200, h: 4000 });
  expect(pageFlowNote(root, "design/pages/vendas/nova-venda.tsx")).toBe("Flow: shown as cadastro/cliente, nova-venda/cliente.");
  expect(removeFrame(root, "cadastro", "cliente")).toBe(true);
  expect(removeFrame(root, "cadastro", "cliente")).toBe(false);

  deleteFlow(root, "cadastro");
  expect(existsSync(join(root, "design/flows/cadastro.json"))).toBe(false);
  expect(() => deleteFlow(root, "cadastro")).toThrow("does not exist");
});

test("stacked frames round-trip, validate stacked pages, and appear in flowText and pageFlowNote", () => {
  const { root } = project();
  const f = updateFlow(root, "nova-venda", {
    frames: [{
      id: "takes",
      title: "Lista (5 takes)",
      page: "design/pages/vendas/lista.tsx",
      x: 10, y: 20, w: 402, h: 874,
      originalPage: "design/pages/vendas/nova-venda.tsx",
      stack: [
        { page: "design/pages/vendas/lista.tsx", title: "Take 1" },
        { page: "design/pages/vendas/nova-venda.tsx#venda/cliente", title: "Take 2" },
      ],
    }],
  });
  expect(f.errors).toEqual([]);
  expect(f.frames[0].originalPage).toBe("design/pages/vendas/nova-venda.tsx");
  expect(f.frames[0].stack).toEqual([
    { page: "design/pages/vendas/lista.tsx", title: "Take 1" },
    { page: "design/pages/vendas/nova-venda.tsx#venda/cliente", title: "Take 2" },
  ]);
  expect(flowText(f)).toContain("[stack of 2:");
  expect(pageFlowNote(root, "design/pages/vendas/nova-venda.tsx")).toBe("Flow: shown as nova-venda/takes.");
  expect(() => updateFlow(root, "nova-venda", {
    frames: [{
      id: "bad-stack",
      page: "design/pages/vendas/lista.tsx",
      stack: [{ page: "design/pages/vendas/missing.tsx" }],
    }],
  })).toThrow("page file not found");
});

test("CLI and daemon expose flows", async () => {
  const { root } = project();
  const run = (...a: string[]) => { const p = Bun.spawnSync([process.execPath, cli, ...a], { cwd: root, env: { ...process.env, CDESIGN_HOME: join(root, ".home") } }); return p.stdout.toString() + p.stderr.toString(); };
  expect(run("flows")).toContain("nova-venda  Nova venda  (2 frames)");
  expect(run("flows", "check")).toContain("flows ok");
  expect(run("flows", "show", "nova-venda")).toContain('lista "Vendas": design/pages/vendas/lista.tsx at 0,0 size 402×874');
  expect(run("flows", "add", "nova-venda", "design/pages/vendas/lista.tsx", "--title", "Outra")).toContain("added frame outra");
  expect(run("flows", "rm", "nova-venda", "outra")).toContain("removed outra");
  expect(run("flows", "stack", "nova-venda", "lista", "design/pages/vendas/nova-venda.tsx", "--title", "Alternativa", "--rationale", "Foco na lista")).toContain("stacked design/pages/vendas/nova-venda.tsx onto frame lista");
  expect(run("flows", "add", "nova-venda", "design/pages/vendas/nova-venda.tsx#v2", "--stack", "lista", "--title", "V2")).toContain("stacked design/pages/vendas/nova-venda.tsx#v2 onto frame lista");
  const stackedFlow = readFlow(root, "nova-venda");
  expect(stackedFlow.frames[0].originalPage).toBe("design/pages/vendas/lista.tsx");
  expect(stackedFlow.frames[0].stack).toEqual([
    { page: "design/pages/vendas/lista.tsx", title: "Vendas" },
    { page: "design/pages/vendas/nova-venda.tsx", title: "Alternativa", rationale: "Foco na lista" },
    { page: "design/pages/vendas/nova-venda.tsx#v2", title: "V2" },
  ]);
  expect(run("sync")).not.toContain("wireframe"); // the sync command is gone

  const home = join(root, ".home");
  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], { env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "ignore" });
  try {
    let port = 0;
    for (let i = 0; i < 200 && !port; i++) { try { port = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).port; } catch { await Bun.sleep(50); } }
    const url = (p: string) => `http://127.0.0.1:${port}/__cd/${p}?project=${projectId(root)}`;
    const data = await (await fetch(url("flows"))).json() as any;
    expect(data.flows[0].title).toBe("Nova venda");
    const created = await (await fetch(url("flows"), { method: "POST", body: JSON.stringify({ title: "Checkout" }) })).json() as any;
    expect(created.flow.id).toBe("checkout");
    const moved = await (await fetch(url("flows/checkout"), { method: "POST", body: JSON.stringify({ frames: [{ id: "a", page: "design/pages/vendas/lista.tsx", x: 5, y: 6, w: 768, h: 1024 }] }) })).json() as any;
    expect(moved.flow.frames[0]).toEqual({ id: "a", page: "design/pages/vendas/lista.tsx", x: 5, y: 6, w: 768, h: 1024 });
    expect((await fetch(url("flows/checkout"), { method: "POST", body: JSON.stringify({ frames: [{ page: "../x.tsx" }] }) })).status).toBe(400);
    const stale = await fetch(url("flows/checkout"), { method: "POST", body: JSON.stringify({ frames: moved.flow.frames, placementVersion: "[]" }) });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as any).conflict).toBe(true);
    expect((await fetch(url("flows/checkout/delete"), { method: "POST", body: "{}" })).status).toBe(200);
    expect(existsSync(join(root, "design/flows/checkout.json"))).toBe(false);
    expect((await fetch(url("app/main.js").replace(/\?.*/, ""))).status).toBe(200);
    expect((await fetch(url("app/main.css").replace(/\?.*/, ""))).status).toBe(200);
  } finally { daemon.kill(); await daemon.exited; }
});

test("stackFrame stacks variations, reports unknown frames, and unstages staged variants", () => {
  const { root } = project();
  const initial = readFlow(root, "nova-venda").frames;
  const { added } = createReviewVariants(root, initial, [initial[0]], ["Improved"], "owner-1");
  const stagedPage = added[0].page;
  expect(stagedVariantEntry(root, stagedPage)).toBe(true);
  expect(visibleVariantEntry(root, stagedPage)).toBe(false);

  expect(() => stackFrame(root, "nova-venda", "missing", stagedPage)).toThrow('Available frames: lista, cliente');
  const updated = stackFrame(root, "nova-venda", "lista", stagedPage, "Vendas v2", "Cards as filters");
  expect(updated.originalPage).toBe("design/pages/vendas/lista.tsx");
  expect(updated.stack).toEqual([
    { page: "design/pages/vendas/lista.tsx", title: "Vendas" },
    { page: stagedPage, title: "Vendas v2", rationale: "Cards as filters" },
  ]);
  expect(stagedVariantEntry(root, stagedPage)).toBe(false);
  expect(visibleVariantEntry(root, stagedPage)).toBe(true);

  // Calling stackFrame again with the same page updates metadata without duplicating.
  const revised = stackFrame(root, "nova-venda", "lista", stagedPage, "Vendas v2 final");
  expect(revised.stack).toHaveLength(2);
  expect(revised.stack![1].title).toBe("Vendas v2 final");
});

/** A transport over the real updateFlow on disk, with switches for offline and dropped replies. */
function diskTransport(root: string) {
  const t = { offline: false, dropReply: false, posts: 0, gate: null as Promise<void> | null };
  const transport: FlowTransport = {
    async post(id, body) {
      if (t.gate) await t.gate;
      if (t.offline) return { ok: false, kind: "network", error: "offline" };
      t.posts++;
      try {
        const flow = updateFlow(root, id, body);
        if (t.dropReply) return { ok: false, kind: "network", error: "dropped" };
        return { ok: true, frames: flow.frames };
      } catch (e) {
        return { ok: false, kind: (e as any).conflict ? "conflict" : "invalid", error: (e as Error).message };
      }
    },
    async get(id) {
      if (t.offline) return undefined;
      return listFlows(root).find((f) => f.id === id)?.frames ?? null;
    },
  };
  return { t, transport };
}
const settle = () => Bun.sleep(5);
const moved = (frames: FlowFrame[], dx: number, w?: number) => frames.map((f, i) => (i === 0 ? { ...f, x: f.x + dx, ...(w ? { w } : {}) } : f));

test("flow saver serializes, coalesces and ends at the final layout on disk", async () => {
  const { root } = project();
  const { t, transport } = diskTransport(root);
  const saver = new FlowSaver(transport);
  saver.receive({ flows: listFlows(root) });
  const base = readFlow(root, "nova-venda").frames;
  let release!: () => void;
  t.gate = new Promise((r) => (release = r));
  saver.save("nova-venda", moved(base, 10));          // move (in flight)
  saver.save("nova-venda", moved(base, 20));          // intermediate drag, coalesced away
  saver.save("nova-venda", moved(base, 30, 450));     // resize
  expect(saver.state("nova-venda")?.status).toBe("saving");
  // switching tabs re-fetches; the stale echo must not replace pending work
  saver.receive({ flows: listFlows(root) });
  expect(saver.view({ flows: listFlows(root) }).flows[0].frames[0]).toMatchObject({ x: 30, w: 450 });
  t.gate = null; release();
  for (let i = 0; i < 20 && saver.state("nova-venda"); i++) await settle();
  expect(t.posts).toBe(2);
  expect(saver.state("nova-venda")).toBeNull();
  const disk = readFlow(root, "nova-venda").frames;  // "after restart": read from disk
  expect(disk[0]).toMatchObject({ x: 30, w: 450 });
  expect(disk[1].page).toBe("design/pages/vendas/nova-venda.tsx#venda/cliente");
});

test("flow saver keeps offline saves pending and a dropped reply does not duplicate frames on retry", async () => {
  const { root } = project();
  const { t, transport } = diskTransport(root);
  const saver = new FlowSaver(transport);
  saver.receive({ flows: listFlows(root) });
  const base = readFlow(root, "nova-venda").frames;
  const added = [...moved(base, 40), { id: "extra", page: "design/pages/vendas/lista.tsx", x: 1000, y: 0, w: 402, h: 874 }];

  t.offline = true;
  saver.save("nova-venda", added);
  await settle();
  expect(saver.state("nova-venda")?.status).toBe("unsaved");
  expect(saver.view({ flows: listFlows(root) }).flows[0].frames).toHaveLength(3);
  expect(readFlow(root, "nova-venda").frames).toHaveLength(2);
  await saver.retry("nova-venda");
  expect(saver.state("nova-venda")?.status).toBe("unsaved");

  // Back online, the write lands but its reply is lost
  t.offline = false; t.dropReply = true;
  await saver.retry("nova-venda");
  expect(saver.state("nova-venda")?.status).toBe("unsaved");
  expect(readFlow(root, "nova-venda").frames).toHaveLength(3);
  t.dropReply = false;
  const posts = t.posts;
  await saver.retry("nova-venda");                     // refetch sees the write landed: no resend
  expect(t.posts).toBe(posts);
  expect(saver.state("nova-venda")).toBeNull();
  expect(readFlow(root, "nova-venda").frames.map((f) => f.id)).toEqual(["lista", "cliente", "extra"]);
});

test("flow saver reports conflicts from another viewer and never overwrites them silently", async () => {
  const { root } = project();
  const a = diskTransport(root), b = diskTransport(root);
  const va = new FlowSaver(a.transport), vb = new FlowSaver(b.transport);
  va.receive({ flows: listFlows(root) }); vb.receive({ flows: listFlows(root) });
  const base = readFlow(root, "nova-venda").frames;
  va.save("nova-venda", moved(base, 50));
  await settle();
  vb.save("nova-venda", moved(base, -50));
  await settle();
  expect(vb.state("nova-venda")?.status).toBe("conflict");
  expect(readFlow(root, "nova-venda").frames[0].x).toBe(50);
  // Retry after an ambiguous failure also refuses to overwrite an external change
  b.t.offline = true;
  const vc = new FlowSaver(b.transport);
  vc.receive({ flows: listFlows(root) });
  vc.save("nova-venda", moved(readFlow(root, "nova-venda").frames, 5));
  await settle();
  b.t.offline = false;
  va.save("nova-venda", moved(readFlow(root, "nova-venda").frames, 1));
  await settle();
  await vc.retry("nova-venda");
  expect(vc.state("nova-venda")?.status).toBe("conflict");
  expect(readFlow(root, "nova-venda").frames[0].x).toBe(51);
  // Explicit choices: reload shows disk, reapply writes the local layout
  await vc.reload("nova-venda");
  expect(vc.state("nova-venda")).toBeNull();
  expect(vc.view({ flows: listFlows(root) }).flows[0].frames[0].x).toBe(51);
  await vb.reapply("nova-venda");
  expect(vb.state("nova-venda")).toBeNull();
  expect(readFlow(root, "nova-venda").frames[0].x).toBe(-50);
});

test("flow saver ignores replies for deleted flows and keeps stack metadata", async () => {
  const { root, put } = project();
  put("design/pages/vendas/lista-b.tsx", "export default function P(){return <main>b</main>}");
  const { t, transport } = diskTransport(root);
  const saver = new FlowSaver(transport);
  saver.receive({ flows: listFlows(root) });
  const base = readFlow(root, "nova-venda").frames;
  const stacked = [{ ...base[0], stack: [{ page: "design/pages/vendas/lista.tsx" }, { page: "design/pages/vendas/lista-b.tsx" }] }, base[1]] as FlowFrame[];
  saver.save("nova-venda", stacked);
  await settle();
  expect(readFlow(root, "nova-venda").frames[0].stack?.map((s) => s.page)).toEqual(["design/pages/vendas/lista.tsx", "design/pages/vendas/lista-b.tsx"]);
  let release!: () => void;
  t.gate = new Promise((r) => (release = r));
  saver.save("nova-venda", moved(readFlow(root, "nova-venda").frames, 7));
  saver.forget("nova-venda");
  deleteFlow(root, "nova-venda");
  release(); t.gate = null;
  await settle();
  expect(saver.state("nova-venda")).toBeNull();
  expect(saver.pendingCount()).toBe(0);
});

/** A saver whose move failed offline, after which another viewer moved the same frame. */
async function unsavedThenExternal() {
  const { root } = project();
  const { t, transport } = diskTransport(root);
  const saver = new FlowSaver(transport);
  saver.receive({ flows: listFlows(root) });
  const base = readFlow(root, "nova-venda").frames;
  t.offline = true;
  saver.save("nova-venda", moved(base, -10));
  await settle();
  t.offline = false;
  updateFlow(root, "nova-venda", { frames: moved(base, -99) });
  const x = () => readFlow(root, "nova-venda").frames[0].x;
  return { root, t, saver, base, x };
}

test("flow saver keeps the original base when the SSE fetch delivers another viewer's write", async () => {
  const { root, t, saver, base, x } = await unsavedThenExternal();
  saver.receive({ flows: listFlows(root) });
  expect(saver.state("nova-venda")?.status).toBe("conflict");
  // Neither repeated retries, another echo (reconnect) nor a new drag may write over it
  await Promise.all([saver.retry("nova-venda"), saver.retry("nova-venda")]);
  saver.receive({ flows: listFlows(root) });
  saver.save("nova-venda", moved(base, -20));
  await settle();
  await saver.retry("nova-venda");
  expect(saver.state("nova-venda")?.status).toBe("conflict");
  expect(x()).toBe(-99);
  expect(t.posts).toBe(0);
  // An unreachable server keeps the local layout for either choice
  t.offline = true;
  await saver.reload("nova-venda");
  await saver.reapply("nova-venda");
  expect(saver.state("nova-venda")?.status).toBe("conflict");
  expect(saver.pendingCount()).toBe(1);
  t.offline = false;
  await Promise.all([saver.reapply("nova-venda"), saver.reapply("nova-venda")]);
  expect(t.posts).toBe(1);
  expect(x()).toBe(-20);
});

test("flow saver retry without an SSE echo, and with a drag during its GET, still conflicts", async () => {
  const { saver, base, x, t } = await unsavedThenExternal();
  const retrying = saver.retry("nova-venda");
  saver.save("nova-venda", moved(base, -20));
  await retrying;
  await settle();
  expect(saver.state("nova-venda")?.status).toBe("conflict");
  expect(x()).toBe(-99);
  expect(t.posts).toBe(0);
});

test("flow saver recognizes its own lost write under a newer drag", async () => {
  for (const echo of [true, false]) {
    const { root } = project();
    const { t, transport } = diskTransport(root);
    const saver = new FlowSaver(transport);
    saver.receive({ flows: listFlows(root) });
    const base = readFlow(root, "nova-venda").frames;
    t.dropReply = true;
    saver.save("nova-venda", moved(base, -10));
    await settle();
    t.dropReply = false;
    if (echo) saver.receive({ flows: listFlows(root) });
    saver.save("nova-venda", moved(base, -20), moved(base, -10));
    await settle();
    expect(saver.state("nova-venda")).toBeNull();
    expect(readFlow(root, "nova-venda").frames[0].x).toBe(-20);
  }
});

test("flow saver ignores delayed data, catches up on skipped echoes and rejects a stale drag", async () => {
  const { root } = project();
  const { t, transport } = diskTransport(root);
  const saver = new FlowSaver(transport);
  saver.receive({ flows: listFlows(root) });
  const base = readFlow(root, "nova-venda").frames;
  const view = () => saver.view({ flows: listFlows(root) }).flows[0].frames[0].x;

  const since = saver.stamp(), delayed = { flows: listFlows(root) };
  saver.save("nova-venda", moved(base, -10));
  await settle();
  saver.receive(delayed, since);
  expect(saver.view(delayed).flows[0].frames[0].x).toBe(-10);

  // Our write lands, another viewer writes, and the echo arrives before our reply
  let release!: () => void;
  const post = transport.post;
  transport.post = async (id, body) => { const r = await post(id, body); await new Promise<void>((done) => (release = done)); return r; };
  saver.save("nova-venda", moved(base, -20));
  await settle();
  updateFlow(root, "nova-venda", { frames: moved(base, -99) });
  saver.receive({ flows: listFlows(root) });
  release();
  await settle();
  transport.post = post;
  expect(view()).toBe(-99);

  // A drag that started from the layout shown before that change arrived
  const posts = t.posts;
  saver.save("nova-venda", moved(base, -30), moved(base, -20));
  await settle();
  expect(saver.state("nova-venda")?.status).toBe("conflict");
  expect(t.posts).toBe(posts);
  expect(readFlow(root, "nova-venda").frames[0].x).toBe(-99);
});

test("flow saver writes a correction after a rejection against the original base, without looping", async () => {
  for (const during of [false, true]) {
    const { root } = project();
    const { t, transport } = diskTransport(root);
    const saver = new FlowSaver(transport);
    saver.receive({ flows: listFlows(root) });
    const base = readFlow(root, "nova-venda").frames;
    let release!: () => void;
    if (during) t.gate = new Promise((r) => (release = r));
    saver.save("nova-venda", moved(base, 200)); // overlaps the second frame
    if (during) { saver.save("nova-venda", moved(base, -20)); t.gate = null; release(); }
    await settle();
    if (!during) {
      expect(saver.state("nova-venda")?.status).toBe("invalid");
      saver.receive({ flows: listFlows(root) });
      await saver.retry("nova-venda");
      expect(t.posts).toBe(1);
      saver.save("nova-venda", moved(base, -20));
      await settle();
    }
    expect(t.posts).toBe(2);
    expect(saver.state("nova-venda")).toBeNull();
    expect(readFlow(root, "nova-venda").frames[0].x).toBe(-20);
  }
});

test("flow saver stops on an invalid correction and never corrects over another viewer's write", async () => {
  const { root } = project();
  const { t, transport } = diskTransport(root);
  const saver = new FlowSaver(transport);
  saver.receive({ flows: listFlows(root) });
  const base = readFlow(root, "nova-venda").frames;
  let release!: () => void;
  t.gate = new Promise((r) => (release = r));
  saver.save("nova-venda", moved(base, 200));
  saver.save("nova-venda", moved(base, 210));
  t.gate = null; release();
  await Bun.sleep(30);
  expect(t.posts).toBe(2);
  expect(saver.state("nova-venda")?.status).toBe("invalid");

  updateFlow(root, "nova-venda", { frames: moved(base, -99) });
  saver.save("nova-venda", moved(base, -20)); // no SSE echo yet: the server's version check catches it
  await settle();
  expect(saver.state("nova-venda")?.status).toBe("conflict");
  expect(readFlow(root, "nova-venda").frames[0].x).toBe(-99);
});

test("frame states survive layout saves and must include the saved hash", () => {
  const { root } = project();
  const frames = readFlow(root, "nova-venda").frames;
  const states = { "": "Padrão", "venda/cliente": "Cliente" };
  frames[1].states = states;
  updateFlow(root, "nova-venda", { frames });
  const saved = readFlow(root, "nova-venda");
  expect(saved.errors).toEqual([]);
  expect(saved.frames[1].states).toEqual(states);
  expect(flowText(saved)).toContain("Padrão");
  frames[1].states = { "": "Default", error: "Error" };
  expect(() => updateFlow(root, "nova-venda", { frames })).toThrow("saved state");
});
