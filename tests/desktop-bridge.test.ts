import { expect, test } from "bun:test";
import { chooseProjectFolder } from "../ui/lib";

test("the native picker is used when the desktop bridge exists, and never falls back to the text prompt", async () => {
  const asked: string[] = [];
  const ask = (m: string) => (asked.push(m), "/typed");
  expect(await chooseProjectFolder({ pickFolder: async () => "/picked" }, ask)).toEqual({ root: "/picked", native: true });
  expect(await chooseProjectFolder({ pickFolder: async () => null }, ask)).toEqual({ root: null, native: true });
  expect(await chooseProjectFolder({ pickFolder: async () => { throw new Error("blocked"); } }, ask)).toEqual({ root: null, native: true });
  expect(asked).toEqual([]);
});

test("a browser (no bridge) keeps the path prompt", async () => {
  expect(await chooseProjectFolder(undefined, () => "/typed")).toEqual({ root: "/typed", native: false });
  expect(await chooseProjectFolder(undefined, () => null)).toEqual({ root: null, native: false });
  expect(await chooseProjectFolder(undefined, () => "  ")).toEqual({ root: null, native: false });
});
