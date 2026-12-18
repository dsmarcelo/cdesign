import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clampBounds, loadWindowState, restoreUrl, saveWindowState } from "../electron/window-state";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const primary = { x: 0, y: 0, width: 1920, height: 1080 };
const second = { x: 1920, y: 0, width: 2560, height: 1440 };

test("saved bounds stay reachable when the display changes", () => {
  const onSecond = { x: 2200, y: 100, width: 1600, height: 900 };
  expect(clampBounds(onSecond, [primary, second])).toEqual(onSecond);
  expect(clampBounds(onSecond, [primary])).toEqual({ x: 160, y: 90, width: 1600, height: 900 });
  expect(clampBounds({ x: 1800, y: 1000, width: 2400, height: 1300 }, [primary])).toEqual(primary);
});

test("window state round-trips and a damaged file is ignored", () => {
  const home = mkdtempSync(join(tmpdir(), "cdesign-window-"));
  dirs.push(home);
  expect(loadWindowState(home)).toBeNull();
  const state = { bounds: primary, maximized: true, url: "http://a.localhost:4747/#flow:main" };
  saveWindowState(home, state);
  expect(loadWindowState(home)).toEqual(state);
  writeFileSync(join(home, "window.json"), '{"bounds":{"x":"0"}}');
  expect(loadWindowState(home)).toBeNull();
});

test("the last page is restored on the current port; a missing project goes to the picker", () => {
  const projects = [{ url: "http://a.localhost:5000/" }];
  const origin = "http://localhost:5000/";
  expect(restoreUrl("http://a.localhost:4747/#flow:main", projects, origin)).toBe("http://a.localhost:5000/#flow:main");
  expect(restoreUrl("http://gone.localhost:4747/#flow:main", projects, origin)).toBe(origin);
  expect(restoreUrl("", projects, origin)).toBe(origin);
});
