import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromePath, launchBrowser, makeFixture, startDaemon, until } from "./viewer-harness";

const chrome = chromePath();

test.skipIf(!chrome)("browser: keyboard setup from an empty folder to a first preview, in browser and desktop", async () => {
  const f = makeFixture({ mode: "html" });
  const empty = join(f.dir, "empty folder"), native = join(f.dir, "native");
  mkdirSync(empty); mkdirSync(join(native, "design"), { recursive: true });
  writeFileSync(join(native, "design/cdesign.json"), "{}");
  const daemon = await startDaemon(f);
  const b = await launchBrowser(chrome!, f.profile);
  try {
    const wait = (js: string) => until(() => b.ev(js).catch(() => false), 20000, js);
    const key = async (k: string, code: number, text?: string) => {
      await b.cmd("Input.dispatchKeyEvent", { type: "keyDown", key: k, windowsVirtualKeyCode: code, ...(text ? { text } : {}) });
      await b.cmd("Input.dispatchKeyEvent", { type: "keyUp", key: k, windowsVirtualKeyCode: code });
    };
    const enter = () => key("Enter", 13, "\r");
    const submit = "document.querySelector('#setup-dialog button[type=submit]')";
    const openSetup = () => b.ev(`[...document.querySelectorAll('#project-tools [role=menuitem]')].find(n => n.textContent === 'Add folder…').click()`);
    const type = async (text: string) => {
      await b.ev("document.querySelector('#setup-dialog input[type=text]').select()");
      await b.cmd("Input.insertText", { text });
    };

    await b.viewport(1280, 800);
    await b.open(daemon.base + "/", "document.querySelector('#project-tools [role=menuitem]')");
    await openSetup();
    await wait("document.querySelector('#setup-dialog').open && document.activeElement.type === 'text'");
    await key("Escape", 27);
    await wait("!document.querySelector('#setup-dialog').open");

    await openSetup();
    await type(join(f.dir, "nope"));
    await enter();
    await wait("document.querySelector('#setup-error').textContent.includes('existing absolute folder')");
    await type(empty); // corrected in place
    await enter();
    await wait(`${submit}.textContent === 'Create project'`);
    expect(await b.ev("[...document.querySelectorAll('#setup-dialog input:checked')].length")).toBe(2);
    const shot = process.env.CDESIGN_SETUP_SHOTS;
    if (shot) writeFileSync(join(shot, "setup-new.png"), await b.screenshot());
    await b.ev("document.querySelector('#setup-dialog button[type=button]').click()");
    expect(existsSync(join(empty, "design"))).toBe(false); // cancel created nothing

    await openSetup();
    await type(empty);
    await enter();
    await wait(`${submit}.textContent === 'Create project'`);
    await b.ev(`${submit}.focus()`);
    await enter();
    await wait("[...document.querySelectorAll('.cv-empty button')].some(n => n.textContent === 'Create a first page')");
    expect(JSON.parse(readFileSync(join(empty, "design/cdesign.json"), "utf8"))).toMatchObject({ mode: "react", tailwind: true });
    if (shot) writeFileSync(join(shot, "setup-empty.png"), await b.screenshot());
    await b.ev("document.querySelector('.cv-empty button').click()");
    await wait("document.querySelector('#map iframe')?.contentDocument?.querySelector('h1')?.textContent === 'Home'");

    await b.ev("[...document.querySelectorAll('#project-tools [role=menuitem]')].find(n => n.textContent === 'Check project').click()");
    await wait("/No errors or warnings|\\d+ (error|warning)/.test(document.querySelector('#check-dialog [role=status]')?.textContent)");
    expect(await b.ev("document.querySelector('#check-dialog').open && !document.querySelector('#check-dialog li[data-severity=error]')")).toBe(true);
    if (shot) writeFileSync(join(shot, "check.png"), await b.screenshot());
    await key("Escape", 27);

    // desktop: the native picker supplies the folder; a broken config is fixed without picking again
    await b.cmd("Page.addScriptToEvaluateOnNewDocument", { source: `if (window === top) { window.__picks = 0; window.cdesignDesktop = { pickFolder: async () => (window.__picks++, ${JSON.stringify(native)}), installCli: async () => ({ ok: true, message: "" }), openLogs: async () => {}, getInfo: async () => ({ version: "1.2.3" }), getUpdateState: async () => null, checkForUpdates: async () => null, quitAndInstall: async () => false, onUpdateState: () => () => {}, openExternal: async () => {} }; }` });
    await b.open(daemon.base + "/", "document.querySelector('#project-tools [role=menuitem]')");
    await openSetup();
    await wait("document.querySelector('#setup-error')?.textContent.includes('Invalid design/cdesign.json')");
    writeFileSync(join(native, "design/cdesign.json"), '{"version":1,"mode":"html","tailwind":false}');
    await b.ev(`${submit}.click()`);
    await wait(`${submit}.textContent === 'Open project'`);
    expect(await b.ev("window.__picks")).toBe(1);
    await b.ev(`${submit}.click()`);
    await wait("location.hostname !== " + JSON.stringify(new URL(daemon.base).hostname));
    expect(readFileSync(join(native, "design/cdesign.json"), "utf8")).toBe('{"version":1,"mode":"html","tailwind":false}');

    // a folder deleted while registered stays listed, with a way out
    rmSync(native, { recursive: true, force: true });
    await b.open(daemon.base + "/", "document.querySelector('.pt-moved')");
    await b.ev("[...document.querySelectorAll('.pt-moved button')].find(n => n.textContent.startsWith('Forget')).click()");
    await wait("!document.querySelector('.pt-moved')");
  } finally { b.close(); await daemon.stop(); f.cleanup(); }
}, 120000);
