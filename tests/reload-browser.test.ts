/** Source edits reload only the frames that used the file, keep unrelated live state and the last working preview. */
import { expect, test } from "bun:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromePath, launchBrowser, makeFixture, startDaemon, until, type Browser } from "./viewer-harness";

const chrome = chromePath();
const frame = (id: string) => `document.querySelector('.frame[data-frame=${id}] iframe')`;
const doc = (id: string) => `${frame(id)}?.contentDocument`;
const ready = (n: number) => `document.querySelectorAll('.cv-canvas .frame iframe').length === ${n} && [...document.querySelectorAll('.cv-canvas .frame iframe')].every(i => i.contentDocument?.body?.childElementCount > 0 && i.contentWindow.__cdReady !== false)`;

async function session(mode: "react" | "html", fn: (b: Browser, root: string, edit: (file: string, from: RegExp | string, to: string) => void) => Promise<void>) {
  const f = makeFixture({ mode, frames: 4 });
  const d = await startDaemon(f);
  const b = await launchBrowser(chrome!, f.profile);
  try {
    await b.viewport(1280, 900, false);
    await b.open(`${d.base}/#flow:main`, ready(4), 30000);
    await fn(b, f.root, (file, from, to) => {
      const path = join(f.root, file), before = readFileSync(path, "utf8"), after = before.replace(from, to);
      expect(after).not.toBe(before);
      writeFileSync(path, after);
    });
  } finally { b.close(); await d.stop(); f.cleanup(); }
}

/** Marks each frame's window (gone after a reload) and gives it form-like state and a scroll offset. */
const dirty = (b: Browser) => b.ev(`for (const i of document.querySelectorAll('.cv-canvas .frame iframe')) {
  i.contentWindow.__kept = true;
  const input = i.contentDocument.querySelector('#name'); if (input) input.value = 'typed';
  i.contentWindow.scrollTo(0, 40);
}`);
const kept = (b: Browser) => b.ev(`[...document.querySelectorAll('.cv-canvas .frame')].filter(f => f.querySelector('iframe').contentWindow.__kept).map(f => f.dataset.frame).sort()`) as Promise<string[]>;
const shows = (b: Browser, id: string, selector: string) => until(() => b.ev(`!!${doc(id)}?.querySelector(${JSON.stringify(selector)})`), 30000, `${id} ${selector}`);

test.skipIf(!chrome)("React edits reload only consumers, keep state, survive broken builds", () => session("react", async (b, root, edit) => {
  // Frames: f0 Home, f1 Settings, f2 List, f3 Home#dialog.
  for (const rev of [1, 2]) {
    await dirty(b);
    edit("design/pages/List.tsx", /<ul[^>]*>/, `<ul data-rev="${rev}">`);
    await shows(b, "f2", `[data-rev="${rev}"]`);
    await Bun.sleep(400);
    expect(await kept(b)).toEqual(["f0", "f1", "f3"]);
    expect(await b.ev(`${doc("f1")}.querySelector('#name').value`)).toBe("typed");
    expect(await b.ev(`${frame("f3")}.contentWindow.scrollY`)).toBe(40);
  }

  await dirty(b);
  edit("design/components/Badge.tsx", `background:"#eef"`, `background:"#fee"`);
  await until(() => b.ev(`['f0','f3'].every(id => !document.querySelector('.frame[data-frame=' + id + '] iframe').contentWindow.__kept)`), 30000, "consumers");
  await shows(b, "f3", "#dlg"); // the #state survived
  await until(async () => (await b.ev(`${frame("f3")}.contentWindow.scrollY`)) === 40, 10000, "scroll restored");
  expect(await kept(b)).toEqual(["f1", "f2"]);

  await dirty(b);
  edit("design/pages/Settings.tsx", "<h1>Settings</h1>", "<h1>Settings</h1>{(");
  await shows(b, "f1", "#__cd-stale");
  expect(await b.ev(`${doc("f1")}.querySelector('#name').value`)).toBe("typed");
  expect(await kept(b)).toEqual(["f0", "f1", "f2", "f3"]);
  edit("design/pages/Settings.tsx", "<h1>Settings</h1>{(", `<h1 id="fixed">Settings</h1>`);
  await shows(b, "f1", "#fixed");
  expect(await b.ev(`!!${doc("f1")}.querySelector('#__cd-stale')`)).toBe(false);

  // A burst of writes, ending with an atomic save, converges on the last source.
  for (let i = 0; i < 8; i++) edit("design/pages/List.tsx", /<ul[^>]*>/, `<ul data-burst="${i}">`);
  const list = join(root, "design/pages/List.tsx");
  writeFileSync(list + ".tmp.1", readFileSync(list, "utf8").replace('data-burst="7"', 'data-burst="last"'));
  renameSync(list + ".tmp.1", list);
  await shows(b, "f2", `[data-burst="last"]`);

  // A file nothing is known to use refreshes everything.
  await dirty(b);
  writeFileSync(join(root, "design/pages/data.json"), "{}");
  await until(async () => (await kept(b)).length === 0, 30000, "full refresh");
}), 120000);

test.skipIf(!chrome)("HTML edits reload only consumers and unknown files reload all", () => session("html", async (b, root, edit) => {
  // Frames: f0 index, f1 settings, f2 list, f3 index.
  await dirty(b);
  edit("design/list.html", "<ul>", '<ul data-rev="1">');
  await shows(b, "f2", `[data-rev="1"]`);
  await Bun.sleep(400);
  expect(await kept(b)).toEqual(["f0", "f1", "f3"]);
  expect(await b.ev(`${doc("f1")}.querySelector('#name').value`)).toBe("typed");

  await dirty(b);
  writeFileSync(join(root, "design/new.css"), "body{}");
  await until(async () => (await kept(b)).length === 0, 30000, "full refresh");
}), 90000);
