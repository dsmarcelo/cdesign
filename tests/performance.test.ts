import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { configure } from "../src/project";
import { isPreviewPage, listPages, sourceSnippet } from "../src/modes";
import { buildReact, invalidateReact, reactAsset, renderReact } from "../src/react";
import { instrument, jsxSnippets } from "../src/tsx";
import { snippetsFor } from "../src/render";
import { projectId } from "../src/store";

const roots: string[] = [];
const cli = join(import.meta.dir, "../src/cli.ts");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cdesign-perf-"));
  roots.push(root);
  const put = (file: string, body: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), body);
  };
  return { root, put };
}

async function waitFor<T>(fn: () => T | Promise<T>, timeout = 10000): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    await Bun.sleep(25);
  }
  throw new Error("Timed out");
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    invalidateReact(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("instrument handles edge cases, rejects malformed JSX, and keeps data-cd-id aligned with snippets", async () => {
  const { root, put } = fixture();
  const file = "design/pages/Edge.tsx";
  const source = `\uFEFF/** Leading contract comment */\n"use client";\nfunction Box<T>({ header, value }: { header: any; value: T }) { return <div // trailing comment\n data-v={String(value)}>{header}</div>; }\nconst Foo = { Bar: ({ label }: { label: string }) => <span>{label}</span> };\nexport default function Edge() {\n  return (\n    <section>\n      <Box<string> value="ok" header={<Foo.Bar label="hi" />} />\n    </section>\n  );\n}\n`;
  const instrumented = instrument(source, file);
  expect(instrumented.startsWith("/** @jsxRuntime classic */")).toBe(true);
  expect(instrumented).toContain("/** @jsx __cdCreateElement */");
  expect(instrumented).toContain("/** @jsxFrag __cdFragment */");
  expect(instrumented).not.toContain("\uFEFF");
  expect(instrumented).toContain(`data-cd-file=${JSON.stringify(file)}`);
  expect(instrumented).toContain(`__cdSource=${JSON.stringify(`${file}:9:7`)}`);
  expect(instrumented).toContain(`__cdSource=${JSON.stringify(`${file}:9:39`)}`);

  put(file, source);
  expect(sourceSnippet(root, file, "8:5")).toContain("<section>");
  expect(jsxSnippets(source, new Set(["8:5", "9:7", "9:39"]), 600, file).size).toBe(3);

  expect(() => instrument("export default function Bad(){ return <div>} }", "Bad.tsx")).toThrow();
  expect(() => instrument("export default function Bad(){ return <h1>Settings</h1>{(} }", "Bad.tsx")).toThrow();

  const html = `<!doctype html><html><body><section><h1>One</h1><p>Two</p></section></body></html>`;
  const h1Col = `1:${html.indexOf("<h1>") + 1}`;
  const pCol = `1:${html.indexOf("<p>") + 1}`;
  const htmlSnips = snippetsFor(html, new Set([h1Col, pCol]));
  expect(htmlSnips.get(h1Col)).toBe("<h1>One</h1>");
  expect(htmlSnips.get(pCol)).toBe("<p>Two</p>");
});

test("ordinary React+Tailwind builds share vendor importmap and Tailwind CSS URL; exports and review captures stay self-contained", async () => {
  const { root, put } = fixture();
  configure(root, { mode: "react", tailwind: true });
  put("design/pages/One.tsx", 'export default function One(){return <div className="p-4 text-blue-600">One</div>}');
  put("design/pages/Two.tsx", 'export default function Two(){return <div className="p-6 text-emerald-600">Two</div>}');

  const one = await renderReact(root, "design/pages/One.tsx");
  const two = await renderReact(root, "design/pages/Two.tsx");
  expect(one.html).toContain('<script type="importmap">');
  expect(one.html).toContain("/__cd/react/vendor/");
  expect(one.html).toContain("/__cd/react/css/");
  const vendorPrefix = (html: string) => html.match(/\/__cd\/react\/vendor\/[a-f0-9]+\//)?.[0];
  const cssUrl = (html: string) => html.match(/\/__cd\/react\/css\/[a-f0-9]+-tailwind\.css/)?.[0];
  expect(vendorPrefix(one.html)).toBeTruthy();
  expect(vendorPrefix(one.html)).toBe(vendorPrefix(two.html));
  expect(cssUrl(one.html)).toBeTruthy();
  expect(cssUrl(one.html)).toBe(cssUrl(two.html));
  expect(await reactAsset(root, cssUrl(one.html)!)).toBeTruthy();
  expect(await reactAsset(root, `${vendorPrefix(one.html)!}react.js`)).toBeTruthy();

  const oneJs = await [...one.assets].find(([k]) => k.endsWith("/page.js"))![1].text();
  expect(oneJs.length).toBeLessThan(20_000);

  const exported = await buildReact(root, "design/pages/One.tsx", {
    prefix: "/assets/",
    transform: (s) => s,
    validate: () => {},
  });
  expect(exported.html).not.toContain('type="importmap"');
  expect(exported.html).not.toContain("/__cd/react/vendor/");
  expect(exported.html).not.toContain("/__cd/react/css/");
  expect([...exported.assets.keys()].some((k) => k === "/assets/tailwind.css")).toBe(true);

  const captured = await buildReact(root, "design/pages/One.tsx", undefined, () => undefined);
  expect(captured.html).not.toContain('type="importmap"');
  expect(captured.html).not.toContain("/__cd/react/vendor/");
  expect(captured.html).not.toContain("/__cd/react/css/");
  expect([...captured.assets.keys()].some((k) => k.endsWith("/tailwind.css"))).toBe(true);
});

test("renderReact retains more than 30 builds and resolves assets via O(1) prefix map", async () => {
  const { root, put } = fixture();
  configure(root, { mode: "react", tailwind: false });
  for (let i = 0; i < 35; i++) {
    put(`design/pages/P${i}.tsx`, `export default function P${i}(){return <p>Page ${i}</p>}`);
  }
  const first = await renderReact(root, "design/pages/P0.tsx");
  const firstJsUrl = first.html.match(/\/__cd\/react\/[a-f0-9]+\/page\.js/)![0];
  for (let i = 1; i < 35; i++) {
    await renderReact(root, `design/pages/P${i}.tsx`);
  }
  const kept = await reactAsset(root, firstJsUrl);
  expect(kept).toBeTruthy();
  expect(await kept!.text()).toContain("Page 0");
});

test("isPreviewPage matches listPages across valid entries, hidden files, variants, and symlinks", () => {
  const { root, put } = fixture();
  configure(root, { mode: "react", tailwind: false });
  put("design/pages/Home.tsx", "export default function Home(){return <div/>}");
  put("design/pages/_Draft.tsx", "export default function Draft(){return <div/>}");
  put("design/pages/Legacy.html", "<h1>Hi</h1>");
  put("design/pages/Ignore.jsx", "export default () => <div/>");
  put("design/components/ui/Card.tsx", "export default function Card(){return <div/>}");
  put("design/components/ui/previews/Card.preview.tsx", "export default function Preview(){return <div/>}");
  put("design/prototype/variants/11111111-1111-4111-8111-111111111111/Alt.tsx", "export default function Alt(){return <div/>}");
  put("design/prototype/variants/11111111-1111-4111-8111-111111111111/_variant.json", JSON.stringify({ entry: "design/prototype/variants/11111111-1111-4111-8111-111111111111/Alt.tsx" }));
  put("design/prototype/variants/22222222-2222-4222-8222-222222222222/Staged.tsx", "export default function Staged(){return <div/>}");
  put("design/prototype/variants/22222222-2222-4222-8222-222222222222/_variant.json", JSON.stringify({ staged: true, entry: "design/prototype/variants/22222222-2222-4222-8222-222222222222/Staged.tsx" }));
  symlinkSync(join(root, "design/pages/Home.tsx"), join(root, "design/pages/Link.tsx"));

  const listed = new Set(listPages(root));
  const candidates = [
    "design/pages/Home.tsx",
    "design/pages/_Draft.tsx",
    "design/pages/Legacy.html",
    "design/pages/Ignore.jsx",
    "design/pages/Link.tsx",
    "design/pages/Missing.tsx",
    "design/pages/../pages/Home.tsx",
    "design/components/ui/Card.tsx",
    "design/components/ui/previews/Card.preview.tsx",
    "design/prototype/variants/11111111-1111-4111-8111-111111111111/Alt.tsx",
    "design/prototype/variants/22222222-2222-4222-8222-222222222222/Staged.tsx",
  ];
  for (const rel of candidates) {
    expect(isPreviewPage(root, rel)).toBe(listed.has(rel));
  }
});

test("daemon serves immutable React/versioned overlay assets, 304 ETags, and overlay-free ?thumb=1 previews with guards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cdesign-perf-srv-"));
  const root = join(dir, "project"), home = join(dir, "home");
  roots.push(dir);
  mkdirSync(join(root, "design/pages"), { recursive: true });
  mkdirSync(home, { recursive: true });
  configure(root, { mode: "react", tailwind: true });
  writeFileSync(join(root, "design/pages/Home.tsx"), 'export default function Home(){return <main className="p-4">Hello</main>}');
  writeFileSync(join(root, "design/pages/_Hidden.tsx"), "export default function Hidden(){return <div/>}");

  const daemon = Bun.spawn([process.execPath, cli, "serve", root, "--port", "0"], {
    env: { ...process.env, CDESIGN_HOME: home, CDESIGN_IDLE_SECONDS: "300" },
    stdout: "ignore",
    stderr: "pipe",
  });
  try {
    const { port } = await waitFor(() => existsSync(join(home, "daemon.json")) ? JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) : null);
    const base = `http://${projectId(root)}.localhost:${port}`;

    const full = await fetch(`${base}/p/design/pages/Home.tsx`);
    expect(full.status).toBe(200);
    const fullHtml = await full.text();
    const overlaySrc = fullHtml.match(/\/__cd\/overlay\.js\?v=\d+/)?.[0];
    expect(overlaySrc).toBeTruthy();

    const overlayImmutable = await fetch(`${base}${overlaySrc}`);
    expect(overlayImmutable.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const overlayBare = await fetch(`${base}/__cd/overlay.js`);
    expect(overlayBare.headers.get("cache-control")).toBe("no-cache");
    const overlayEtag = overlayBare.headers.get("etag")!;
    expect((await fetch(`${base}/__cd/overlay.js`, { headers: { "if-none-match": overlayEtag } })).status).toBe(304);

    const jsUrl = fullHtml.match(/\/__cd\/react\/[a-f0-9]+\/page\.js/)![0];
    expect((await fetch(`${base}${jsUrl}`)).headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

    const tw = await fetch(`${base}/__cd/tailwind.css`);
    expect(tw.status).toBe(200);
    expect(tw.headers.get("cache-control")).toBe("no-cache");
    const twEtag = tw.headers.get("etag")!;
    expect((await fetch(`${base}/__cd/tailwind.css`, { headers: { "if-none-match": twEtag } })).status).toBe(304);

    const thumb = await fetch(`${base}/p/design/pages/Home.tsx?thumb=1`);
    expect(thumb.status).toBe(200);
    const thumbHtml = await thumb.text();
    expect(thumbHtml).not.toContain("/__cd/overlay.js");
    expect(thumbHtml).toContain("scrollbar-width:none");

    expect((await fetch(`${base}/p/design/pages/_Hidden.tsx?thumb=1`)).status).toBe(404);
  } finally {
    daemon.kill();
    await daemon.exited.catch(() => {});
  }
});
