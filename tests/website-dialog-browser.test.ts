import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromePath, launchBrowser, makeFixture, startDaemon, until, type Browser, type Daemon } from "./viewer-harness";

const chrome = chromePath();

test.skipIf(!chrome)("browser: website dialog shows readiness, stages, copy fallback and a failed update", async () => {
  const f = makeFixture({ mode: "react" });
  // A fake publisher: its own home, a linked folder and a `vercel` that fails on demand.
  const publisher = join(f.dir, "publisher"), fail = join(f.dir, "fail");
  mkdirSync(join(publisher, ".vercel"), { recursive: true });
  writeFileSync(join(publisher, ".vercel/project.json"), JSON.stringify({ projectId: "prj_test", orgId: "team_test" }));
  writeFileSync(join(f.home, "publisher.json"), JSON.stringify({ directory: publisher, origin: "https://example.vercel.app", projectId: "prj_test", orgId: "team_test" }));
  writeFileSync(join(f.bin, "vercel"), `#!/bin/sh\n[ -e ${fail} ] && { echo offline >&2; exit 1; }\n[ "$1" = deploy ] && echo '{"status":"ok","deployment":{"url":"https://example-1.vercel.app","readyState":"READY"}}'\nexit 0\n`);
  chmodSync(join(f.bin, "vercel"), 0o755);
  f.env.PATH = `${f.bin}:${process.env.PATH}`;
  let daemon: Daemon | undefined, b: Browser | undefined;
  try {
    daemon = await startDaemon(f);
    b = await launchBrowser(chrome!, f.profile);
    const { ev } = b;
    const text = (id: string) => ev(`document.querySelector('${id}')?.textContent || ''`);
    await b.viewport(1100, 900);
    await b.open(daemon.base, "document.querySelector('#website')");
    await ev("document.querySelector('#website').click()");
    await until(() => ev("document.querySelector('#website-dialog').open"));
    await until(async () => (await text("#website-summary")).includes("pages, opening on"));
    await ev("document.querySelector('#website-publish').click()");
    await until(async () => (await text("#website-status")).startsWith("Published."), 30000, "publication");
    await until(async () => (await text("#website-published")).includes("Local pages match it."), 30000, "change check");

    await ev("navigator.clipboard.writeText = () => Promise.reject(new Error('denied')); document.querySelector('#website-copy').click()");
    await until(() => ev("const i = document.querySelector('#website-url'); document.activeElement === i && i.selectionEnd === i.value.length && i.value.startsWith('https://example.vercel.app/')"));

    writeFileSync(fail, "");
    await ev("document.querySelector('#website-publish').click()");
    await until(async () => (await text("#website-status")).includes("was not replaced"), 30000, "failure");
    expect(await ev("!document.querySelector('#website-result').hidden")).toBe(true);
    if (process.env.CDESIGN_WEBSITE_SHOT) writeFileSync(process.env.CDESIGN_WEBSITE_SHOT, await b.screenshot());

    writeFileSync(join(f.root, "design/pages/Home.tsx"), 'export default () => <img src="/design/missing.png" />;\n');
    await ev("document.querySelector('#website-close').click(); document.querySelector('#website').click()");
    await until(async () => (await text("#website-problems")).includes("Missing export asset"), 30000, "readiness problem");
  } finally {
    b?.close();
    await daemon?.stop();
    f.cleanup();
  }
}, 120000);
