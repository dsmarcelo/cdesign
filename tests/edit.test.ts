import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyEdit, classGroup, editInfo } from "../src/edit";

function project(mode: "react" | "html", tailwind: boolean, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "cdesign-edit-"));
  const put = (f: string, b: string) => { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), b); };
  put("design/cdesign.json", JSON.stringify({ version: 1, mode, tailwind }));
  for (const [f, b] of Object.entries(files)) put(f, b);
  return { root, read: (f: string) => readFileSync(join(root, f), "utf8") };
}

test("classGroup tells colors from sizes, alignment, widths and variants", () => {
  const sizes = new Set(["sm", "lg", "body"]);
  expect(classGroup("text-red-500", sizes)).toBe("color");
  expect(classGroup("text-sm", sizes)).toBe("font-size");
  expect(classGroup("text-body", sizes)).toBe("font-size");
  expect(classGroup("text-[18px]", sizes)).toBe("font-size");
  expect(classGroup("text-[#fff]", sizes)).toBe("color");
  expect(classGroup("text-center", sizes)).toBe(null);
  expect(classGroup("bg-cover", sizes)).toBe(null);
  expect(classGroup("bg-primary/50", sizes)).toBe("background-color");
  expect(classGroup("border", sizes)).toBe(null);
  expect(classGroup("border-2", sizes)).toBe(null);
  expect(classGroup("border-t-red-500", sizes)).toBe(null);
  expect(classGroup("border-zinc-200", sizes)).toBe("border-color");
  expect(classGroup("font-semibold", sizes)).toBe("font-weight");
  expect(classGroup("font-sans", sizes)).toBe(null);
  expect(classGroup("hover:bg-red-500", sizes)).toBe(null);
});

test("React + Tailwind: replaces classes in literals, cn() calls and templates, or adds className", () => {
  const page = [
    'export default function Home({on}:{on:boolean}){return <main>',
    '<button className="px-4 bg-red-500 text-white hover:bg-red-600 font-medium text-sm">A</button>',
    '<p className={cn("p-2 text-zinc-500", on && "underline")}>B</p>',
    '<span className={`px-1 text-lg ${on ? "a" : "b"}`}>C</span>',
    '<b>D</b>',
    '<i className={cn("p-1", on && "bg-blue-500")}>E</i>',
    '</main>}',
  ].join("\n");
  const { root, read } = project("react", true, { "design/pages/Home.tsx": page });
  const f = "design/pages/Home.tsx";
  expect(applyEdit(root, { file: f, cdId: "2:1", changes: [{ prop: "background-color", token: "primary", value: "#00f" }, { prop: "font-weight", value: "700" }, { prop: "font-size", token: "lg", value: "1.125rem" }] }).ok).toBe(true);
  expect(read(f).split("\n")[1]).toBe('<button className="px-4 text-white hover:bg-red-600 bg-primary font-bold text-lg">A</button>');
  expect(applyEdit(root, { file: f, cdId: "3:1", changes: [{ prop: "color", value: "#123456" }] }).ok).toBe(true);
  expect(read(f).split("\n")[2]).toBe('<p className={cn("p-2 text-[#123456]", on && "underline")}>B</p>');
  expect(applyEdit(root, { file: f, cdId: "4:1", changes: [{ prop: "font-size", value: "22px" }] }).ok).toBe(true);
  expect(read(f).split("\n")[3]).toBe('<span className={`px-1 text-[22px] ${on ? "a" : "b"}`}>C</span>');
  expect(applyEdit(root, { file: f, cdId: "5:1", changes: [{ prop: "color", token: "ink", value: "#111" }] }).ok).toBe(true);
  expect(read(f).split("\n")[4]).toBe('<b className="text-ink">D</b>');
  const r = applyEdit(root, { file: f, cdId: "6:1", changes: [{ prop: "background-color", token: "ink", value: "#111" }] });
  expect(r.ok).toBe(false);
});

test("React without Tailwind edits the style object", () => {
  const { root, read } = project("react", false, { "design/pages/Home.tsx": 'export default function Home(){return <main>\n<h1 style={{ padding: 8, color: "red" }}>A</h1>\n<h2>B</h2>\n</main>}' });
  const f = "design/pages/Home.tsx";
  applyEdit(root, { file: f, cdId: "2:1", changes: [{ prop: "color", token: "ink", value: "#111" }, { prop: "font-weight", value: "600" }] });
  expect(read(f).split("\n")[1]).toBe('<h1 style={{ padding: 8, color: "var(--color-ink)", fontWeight: "600" }}>A</h1>');
  applyEdit(root, { file: f, cdId: "3:1", changes: [{ prop: "font-size", value: "20px" }] });
  expect(read(f).split("\n")[2]).toBe('<h2 style={{ fontSize: "20px" }}>B</h2>');
});

test("shared React components: edit every instance or only one (when className is forwarded)", () => {
  const button = 'export default function Button({className=""}:{className?:string}){return <button className={`px-4 bg-red-500 ${className}`}>Go</button>}';
  const plain = 'export default function Tag(){return <span className="bg-zinc-100">Tag</span>}';
  const home = 'import Button from "../components/ui/Button";\nimport Tag from "../components/ui/Tag";\nexport default function Home(){return <main><Button/><Button className="mt-2 bg-blue-500"/><Tag/></main>}';
  const { root, read } = project("react", true, { "design/components/ui/Button.tsx": button, "design/components/ui/Tag.tsx": plain, "design/pages/Home.tsx": home });
  const btn = "design/components/ui/Button.tsx", page = "design/pages/Home.tsx";
  const info = editInfo(root, btn, "1:75", [`${page}:3:54`]);
  expect(info.instance).toMatchObject({ ok: true, component: "Button", where: `${page}:3` });
  expect(applyEdit(root, { file: btn, cdId: "1:75", uses: [`${page}:3:54`], scope: "instance", changes: [{ prop: "background-color", token: "primary", value: "#00f" }] }).ok).toBe(true);
  expect(read(page)).toContain('<Button/><Button className="mt-2 bg-primary!"/>');
  expect(applyEdit(root, { file: btn, cdId: "1:75", uses: [`${page}:3:45`], scope: "instance", changes: [{ prop: "color", token: "surface", value: "#fff" }] }).ok).toBe(true);
  expect(read(page)).toContain('<Button className="text-surface!"/>');
  expect(applyEdit(root, { file: btn, cdId: "1:75", uses: [`${page}:3:45`], scope: "element", changes: [{ prop: "background-color", token: "ink", value: "#000" }] }).ok).toBe(true);
  expect(read(btn)).toContain("className={`px-4 bg-ink ${className}`}");
  const tag = editInfo(root, "design/components/ui/Tag.tsx", "1:38", [`${page}:3:92`]);
  expect(tag.instance?.ok).toBe(false);
  expect(tag.instance?.reason).toContain("doesn't pass className");
  expect(tag.element.ok).toBe(true);
});

test("HTML: class and style attributes, self-closing components and instance overrides", () => {
  const { root, read } = project("html", false, {
    "design/components/badge.html": '<span class="badge" style="color: red">{{label}}</span>',
    "design/index.html": '<!doctype html><html><body>\n<c-badge label="a" /> <h1 class="t">Hi</h1>\n<c-badge label="b"></c-badge>\n</body></html>',
  });
  const page = "design/index.html", badge = "design/components/badge.html";
  expect(applyEdit(root, { file: page, cdId: "2:31", changes: [{ prop: "font-size", value: "32px" }] }).ok).toBe(true);
  expect(read(page)).toContain('<c-badge label="a" /> <h1 class="t" style="font-size: 32px;">Hi</h1>');
  expect(applyEdit(root, { file: badge, cdId: "1:1", uses: [`${page}:3:1`], scope: "instance", changes: [{ prop: "background-color", value: "#eee" }] }).ok).toBe(true);
  expect(read(page)).toContain('<c-badge label="b" style="background-color: #eee;"></c-badge>');
  expect(applyEdit(root, { file: badge, cdId: "1:1", changes: [{ prop: "color", token: "ink", value: "#111" }] }).ok).toBe(true);
  expect(read(badge)).toBe('<span class="badge" style="color: var(--color-ink);">{{label}}</span>');
});

test("daemon undo keeps the entry on conflict, missing file and empty history, retries once, and discards stale steps", async () => {
  const { rmSync, existsSync, chmodSync } = await import("node:fs");
  const { projectId } = await import("../src/store");
  const { root, read } = project("react", false, { "design/pages/Home.tsx": 'export default function Home(){return <main>\n<h1 style={{ color: "red" }}>A</h1>\n<h2>B</h2>\n</main>}' });
  const home = mkdtempSync(join(tmpdir(), "cdesign-edit-home-"));
  const daemon = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "serve", root, "--port", "0"], { env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "ignore" });
  const f = "design/pages/Home.tsx";
  try {
    let port = 0;
    for (let i = 0; i < 200 && !port; i++) { try { port = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).port; } catch { await Bun.sleep(50); } }
    const call = async (p: string, body?: unknown) => { const r = await fetch(`http://127.0.0.1:${port}/__cd/${p}?project=${projectId(root)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }); return { status: r.status, ...(await r.json() as any) }; };
    const original = read(f);
    expect(await call("edit/undo")).toMatchObject({ ok: false, code: "empty", undo: 0, status: 422 });
    expect(await call("edit/undo/discard")).toMatchObject({ ok: false, code: "empty", status: 422 });
    expect((await call("edit", { file: f, cdId: "2:1", changes: [{ prop: "color", value: "#111111" }] })).undo).toBe(1);
    expect((await call("edit", { file: f, cdId: "3:1", changes: [{ prop: "color", value: "#222222" }] })).undo).toBe(2);
    const second = read(f);
    // conflict: external content stays, entry stays
    writeFileSync(join(root, f), second + "// x\n");
    expect(await call("edit/undo")).toMatchObject({ ok: false, code: "conflict", file: f, undo: 2, status: 409 });
    expect(read(f)).toBe(second + "// x\n");
    // missing file: entry stays
    rmSync(join(root, f));
    expect(await call("edit/undo")).toMatchObject({ ok: false, code: "missing", file: f, undo: 2, status: 409 });
    expect(existsSync(join(root, f))).toBe(false);
    // restore exact post-edit content: retry succeeds exactly once, concurrently
    writeFileSync(join(root, f), second);
    const [a, b] = await Promise.all([call("edit/undo"), call("edit/undo")]);
    expect(a).toMatchObject({ ok: true, undo: 1 });
    expect(b).toMatchObject({ ok: true, undo: 0 });
    expect(read(f)).toBe(original);
    // failed write keeps the entry; retry after the file is writable succeeds once
    const w = await call("edit", { file: f, cdId: "2:1", changes: [{ prop: "color", value: "#444444" }] });
    const afterW = read(f);
    chmodSync(join(root, f), 0o444);
    if (process.getuid?.() !== 0) {
      expect(await call("edit/undo", { id: w.id })).toMatchObject({ ok: false, code: "write", file: f, undo: 1, id: w.id, status: 500 });
      expect(read(f)).toBe(afterW);
    }
    chmodSync(join(root, f), 0o644);
    expect(await call("edit/undo", { id: w.id })).toMatchObject({ ok: true, undo: 0, id: null });
    expect(read(f)).toBe(original);
    expect(await call("edit/undo", { id: w.id })).toMatchObject({ ok: false, code: "empty" });
    // A sees a conflict, B makes a newer edit: A's bound retry/discard are refused, history and disk unchanged
    const a1 = await call("edit", { file: f, cdId: "2:1", changes: [{ prop: "color", value: "#333333" }] });
    writeFileSync(join(root, f), read(f) + "// ext\n");
    expect(await call("edit/undo", { id: a1.id })).toMatchObject({ code: "conflict", undo: 1, id: a1.id });
    const b1 = await call("edit", { file: f, cdId: "3:1", changes: [{ prop: "color", value: "#555555" }] });
    expect(b1).toMatchObject({ ok: true, undo: 2 });
    const afterB = read(f);
    expect(await call("edit/undo/discard", { id: a1.id })).toMatchObject({ ok: false, code: "stale", undo: 2, id: b1.id, status: 409 });
    expect(await call("edit/undo", { id: a1.id })).toMatchObject({ ok: false, code: "stale", undo: 2, id: b1.id });
    expect(await call("edit/undo/discard")).toMatchObject({ ok: false, code: "stale", undo: 2 });
    expect(read(f)).toBe(afterB);
    // discard is bound and happens once; a double discard is refused
    expect(await call("edit/undo/discard", { id: b1.id })).toMatchObject({ ok: true, file: f, undo: 1, id: a1.id });
    expect(await call("edit/undo/discard", { id: b1.id })).toMatchObject({ ok: false, code: "stale", undo: 1 });
    expect(await call("edit/undo/discard", { id: a1.id })).toMatchObject({ ok: true, undo: 0, id: null });
    expect(read(f)).toBe(afterB);
    expect(await call("edit/undo")).toMatchObject({ code: "empty" });
  } finally { daemon.kill(); await daemon.exited; rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

test("daemon redo replays exact bytes, keeps history on refusals, drops stale branches and stays per project", async () => {
  const { rmSync, chmodSync } = await import("node:fs");
  const { projectId } = await import("../src/store");
  const source = { "design/pages/Home.tsx": 'export default function Home(){return <main>\r\n<h1 style={{ color: "red" }}>é</h1>\n<h2>B</h2>\n</main>}' };
  const one = project("react", false, source), two = project("react", false, source);
  const home = mkdtempSync(join(tmpdir(), "cdesign-edit-home-"));
  const daemon = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "serve", one.root, "--port", "0"], { env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" }, stdout: "ignore", stderr: "ignore" });
  const f = "design/pages/Home.tsx", path = join(one.root, f);
  const bytes = (p = path) => readFileSync(p).toString("hex");
  try {
    let port = 0;
    for (let i = 0; i < 200 && !port; i++) { try { port = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")).port; } catch { await Bun.sleep(50); } }
    const post = async (url: string, body: unknown) => { const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json() as any) }; };
    expect((await post(`http://127.0.0.1:${port}/__cd/projects`, { root: two.root })).status).toBe(200);
    const on = (root: string) => (p: string, body: unknown = {}) => post(`http://127.0.0.1:${port}/__cd/${p}?project=${projectId(root)}`, body);
    const call = on(one.root), other = on(two.root);
    const edit = (cdId: string, value: string, c = call) => c("edit", { file: f, cdId, changes: [{ prop: "color", value }] });

    expect(await call("edit/redo")).toMatchObject({ code: "empty", status: 422, undo: 0, redo: 0, redoId: null });
    const v0 = bytes();
    const e1 = await edit("2:1", "#111111");
    const v1 = bytes();
    const e2 = await edit("3:1", "#222222");
    const v2 = bytes();
    expect(e2).toMatchObject({ undo: 2, redo: 0, redoId: null });

    // multiple steps both ways, twice
    for (let i = 0; i < 2; i++) {
      expect(await call("edit/undo", { id: e2.id })).toMatchObject({ ok: true, undo: 1, id: e1.id, redo: 1, redoId: e2.id });
      expect(bytes()).toBe(v1);
      expect(await call("edit/undo", { id: e1.id })).toMatchObject({ ok: true, undo: 0, id: null, redo: 2, redoId: e1.id });
      expect(bytes()).toBe(v0);
      expect(await call("edit/redo", { id: e1.id })).toMatchObject({ ok: true, undo: 1, id: e1.id, redo: 1, redoId: e2.id });
      expect(bytes()).toBe(v1);
      expect(await call("edit/redo", { id: e2.id })).toMatchObject({ ok: true, undo: 2, redo: 0 });
      expect(bytes()).toBe(v2);
    }

    // stale, unbound and concurrent redos
    await call("edit/undo"); await call("edit/undo");
    for (const body of [{ id: e2.id }, {}]) {
      expect(await call("edit/redo", body)).toMatchObject({ code: "stale", status: 409, redo: 2, redoId: e1.id });
      expect(await call("edit/redo/discard", body)).toMatchObject({ code: "stale", status: 409, redo: 2 });
    }
    expect(bytes()).toBe(v0);
    const both = await Promise.all([call("edit/redo", { id: e1.id }), call("edit/redo", { id: e1.id })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(bytes()).toBe(v1);

    // isolation: the other project has its own empty history and untouched file
    expect(await other("edit/redo", { id: e2.id })).toMatchObject({ code: "empty", undo: 0, redo: 0 });
    expect(bytes(join(two.root, f))).toBe(v0);
    await edit("2:1", "#999999", other);
    expect(await call("edit/redo/discard", { id: "nope" })).toMatchObject({ undo: 1, redo: 1, redoId: e2.id });

    // conflict, missing file and failed write keep the redo step
    writeFileSync(path, readFileSync(path, "utf8") + "// ext\n");
    const external = bytes();
    expect(await call("edit/redo", { id: e2.id })).toMatchObject({ code: "conflict", status: 409, file: f, undo: 1, redo: 1 });
    expect(bytes()).toBe(external);
    rmSync(path);
    expect(await call("edit/redo", { id: e2.id })).toMatchObject({ code: "missing", status: 409, redo: 1 });
    writeFileSync(path, Buffer.from(v1, "hex"));
    if (process.getuid?.() !== 0) {
      chmodSync(path, 0o444);
      expect(await call("edit/redo", { id: e2.id })).toMatchObject({ code: "write", status: 500, undo: 1, redo: 1, redoId: e2.id });
      expect(bytes()).toBe(v1);
      chmodSync(path, 0o644);
    }
    // failed and no-op edits keep redo; a real edit drops it
    expect((await edit("99:1", "#333333")).status).toBe(422);
    expect(await edit("2:1", "#111111")).toMatchObject({ ok: true, id: null, undo: 1, redo: 1, redoId: e2.id });
    expect(await call("edit/redo", { id: e2.id })).toMatchObject({ ok: true, redo: 0 });
    expect(bytes()).toBe(v2);
    await call("edit/undo");
    const e3 = await edit("3:1", "#444444");
    expect(e3).toMatchObject({ undo: 2, redo: 0, redoId: null });
    expect(await call("edit/redo", { id: e2.id })).toMatchObject({ code: "empty" });

    // discarding either top drops the whole redo branch without writing
    const v3 = bytes();
    await call("edit/undo");
    expect(await call("edit/redo/discard", { id: e3.id })).toMatchObject({ ok: true, file: f, undo: 1, id: e1.id, redo: 0 });
    expect(bytes()).toBe(v1);
    const e4 = await edit("3:1", "#444444");
    expect(bytes()).toBe(v3);
    const e5 = await edit("3:1", "#555555");
    const v4 = bytes();
    await call("edit/undo", { id: e5.id });
    expect(await call("edit/undo/discard", { id: e4.id })).toMatchObject({ ok: true, undo: 1, id: e1.id, redo: 0 });
    expect(bytes()).toBe(v3);
    expect(v4).not.toBe(v3);
    expect(await call("edit/redo", { id: e5.id })).toMatchObject({ code: "empty" });

    // at most 50 steps, all of which can be undone and redone
    let last: any;
    for (let i = 0; i < 52; i++) last = await edit("2:1", `#${String(100000 + i)}`);
    expect(last).toMatchObject({ undo: 50, redo: 0 });
    const end = bytes();
    for (let i = 0; i < 50; i++) last = await call("edit/undo");
    expect(last).toMatchObject({ ok: true, undo: 0, redo: 50 });
    expect((await call("edit/undo")).code).toBe("empty");
    for (let i = 0; i < 50; i++) last = await call("edit/redo", { id: last.redoId });
    expect(last).toMatchObject({ ok: true, undo: 50, redo: 0 });
    expect(bytes()).toBe(end);
    expect((await other("edit/undo")).ok).toBe(true);
    expect(bytes(join(two.root, f))).toBe(v0);
  } finally { daemon.kill(); await daemon.exited; for (const d of [one.root, two.root, home]) rmSync(d, { recursive: true, force: true }); }
}, 60_000);

test("spacing, radius, opacity edits, explicit detection and external-change conflict guard (#45)", () => {
  const { rmSync } = require("node:fs");
  const tw = project("react", true, {
    "design/pages/Home.tsx": 'export default function Home(){return <div className="px-4 py-2 rounded-md opacity-75 text-zinc-900">Hi</div>}',
  });
  const plain = project("react", false, {
    "design/pages/Home.tsx": 'export default function Home(){return <div style={{ padding: "8px", borderRadius: "4px" }}>Hi</div>}',
  });
  const html = project("html", false, {
    "design/index.html": '<!doctype html><html><body><div style="padding: 8px; opacity: 0.8;">Hi</div></body></html>',
  });
  try {
    const f = "design/pages/Home.tsx";
    const info = editInfo(tw.root, f, "1:39");
    expect(info.element.ok).toBe(true);
    expect(info.element.hash).toBeTruthy();
    expect(info.element.explicit).toEqual(expect.arrayContaining(["padding", "border-radius", "opacity", "color"]));

    // Tailwind edits replace spacing, radius and opacity cleanly
    const r1 = applyEdit(tw.root, {
      file: f, cdId: "1:39", baseHash: info.element.hash,
      changes: [{ prop: "padding", value: "20px" }, { prop: "margin", value: "12px" }, { prop: "border-radius", value: "8px" }, { prop: "opacity", value: "0.5" }],
    });
    expect(r1.ok).toBe(true);
    expect(tw.read(f)).toContain('className="text-zinc-900 p-[20px] m-[12px] rounded-[8px] opacity-50"');

    // Stale baseHash detects external edit before writing
    const beforeConflict = tw.read(f);
    const conflict = applyEdit(tw.root, {
      file: f, cdId: "1:39", baseHash: info.element.hash,
      changes: [{ prop: "padding", value: "32px" }],
    });
    expect(conflict).toMatchObject({ ok: false, code: "conflict" });
    expect(tw.read(f)).toBe(beforeConflict);

    // React without Tailwind updates inline style object
    const pInfo = editInfo(plain.root, f, "1:39");
    expect(pInfo.element.explicit).toEqual(expect.arrayContaining(["padding", "border-radius"]));
    expect(applyEdit(plain.root, {
      file: f, cdId: "1:39", baseHash: pInfo.element.hash,
      changes: [{ prop: "padding", value: "16px" }, { prop: "opacity", value: "0.9" }],
    }).ok).toBe(true);
    expect(plain.read(f)).toContain('style={{ padding: "16px", borderRadius: "4px", opacity: "0.9" }}');

    // HTML inline style updates cleanly
    const hf = "design/index.html";
    const hInfo = editInfo(html.root, hf, "1:28");
    expect(hInfo.element.explicit).toEqual(expect.arrayContaining(["padding", "opacity"]));
    expect(applyEdit(html.root, {
      file: hf, cdId: "1:28", baseHash: hInfo.element.hash,
      changes: [{ prop: "padding", value: "24px" }, { prop: "border-radius", value: "6px" }],
    }).ok).toBe(true);
    expect(html.read(hf)).toContain('style="padding: 24px; opacity: 0.8; border-radius: 6px;"');
  } finally {
    for (const p of [tw, plain, html]) rmSync(p.root, { recursive: true, force: true });
  }
});
