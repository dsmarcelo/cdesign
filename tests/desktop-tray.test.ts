import { expect, test } from "bun:test";
import { bindQuitLifecycle } from "../electron/lifecycle";
import { buildTrayMenu } from "../electron/tray";

const actions = () => {
  const calls: string[] = [];
  return { calls, a: { showWindow: () => calls.push("show"), hideWindow: () => calls.push("hide"), openProject: (u: string) => calls.push(`open ${u}`), quit: () => calls.push("quit") } };
};

test("tray offers show/hide by window visibility, project quick-open and Quit", () => {
  const { calls, a } = actions();
  const projects = [{ id: "p", name: "Proj", url: "http://p.localhost:4747/" }];
  const hidden = buildTrayMenu(projects, false, a);
  expect(hidden[0]!.label).toBe("Show cdesign");
  expect(buildTrayMenu(projects, true, a)[0]!.label).toBe("Hide cdesign");
  (hidden[0] as any).click();
  const sub = (hidden.find((i) => i.label === "Projects") as any).submenu;
  sub[0].click();
  (hidden.at(-1) as any).click();
  expect(calls).toEqual(["show", "open http://p.localhost:4747/", "quit"]);
});

test("tray without projects shows a disabled placeholder", () => {
  const menu = buildTrayMenu([], true, actions().a);
  expect(menu.find((i) => i.label === "No projects open")?.enabled).toBe(false);
  expect(menu.some((i) => i.label === "Projects")).toBe(false);
});

function fakeApp() {
  const handlers: Record<string, (e: { preventDefault: () => void }) => void> = {};
  let quits = 0;
  return {
    handlers,
    get quits() { return quits; },
    app: { on: (n: string, f: any) => void (handlers[n] = f), quit: () => void quits++ },
    fire: (n: string) => { let prevented = false; handlers[n]!({ preventDefault: () => (prevented = true) }); return prevented; },
  };
}

test("quit lifecycle: cleanup runs once on will-quit, then quit is re-issued; a cancelled quit keeps services up", async () => {
  const f = fakeApp();
  let quitting = 0, cleanups = 0, cancel = true;
  bindQuitLifecycle(f.app, { consumeCancelledQuit: () => { const c = cancel; cancel = false; return c; }, onQuitting: () => quitting++, cleanup: async () => void cleanups++ });
  expect(f.fire("before-quit")).toBe(true); // vetoed (failed update install)
  expect(quitting).toBe(0);
  expect(f.fire("before-quit")).toBe(false);
  expect(quitting).toBe(1);
  expect(f.fire("will-quit")).toBe(true);
  await Bun.sleep(20);
  expect([cleanups, f.quits]).toEqual([1, 1]);
  expect(f.fire("will-quit")).toBe(false); // already cleaned up: the re-issued quit goes through
  expect(cleanups).toBe(1);
});
