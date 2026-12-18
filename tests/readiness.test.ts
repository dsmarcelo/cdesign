import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { configurePublisher, publishWebsite } from "../src/publish";
import { checkWebsite, clearPublishStage, publishStage, stagedPublisher } from "../src/readiness";

const dirs: string[] = [];
const oldHome = process.env.CDESIGN_HOME;
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (oldHome === undefined) delete process.env.CDESIGN_HOME;
  else process.env.CDESIGN_HOME = oldHome;
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cdesign-ready-"));
  dirs.push(root);
  const put = (file: string, body: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), body); };
  put("design/cdesign.json", JSON.stringify({ version: 1, mode: "react", tailwind: false }));
  put("design/pages/home.tsx", "export default ()=> <h1>A</h1>");
  return { root, put };
}
const fakeVercel = async (args: string[]) => (args[0] === "deploy" ? JSON.stringify({ status: "ok", deployment: { url: "https://example-123.vercel.app", readyState: "READY" } }) : "");
const options = { name: "alpha", start: "design/pages/home.tsx", pages: ["design/pages/home.tsx"] };

test("reports build problems with a fix and leaves no scratch output", async () => {
  const { root, put } = fixture();
  process.env.CDESIGN_HOME = join(root, "..", "none-" + Date.now());
  put("design/pages/home.tsx", 'export default ()=> <img src="/design/missing.png"/>');
  const check = await checkWebsite(root, options);
  expect(check.problems[0]?.message).toContain("Missing export asset");
  expect(check.problems[0]?.fix).toContain("Add the file");
  expect(check.publishProblems[0]?.message).toBe("Publishing is not set up.");
  expect(check.changed).toBeNull();
  expect(readdirSync(join(root, ".cdesign")).filter((f) => f.startsWith("export-check"))).toEqual([]);
});

test("tells whether local pages differ from the publication, and catches a taken name", async () => {
  const a = fixture(), b = fixture(), publisher = fixture();
  process.env.CDESIGN_HOME = join(publisher.root, "home");
  publisher.put(".vercel/project.json", JSON.stringify({ projectId: "prj_test", orgId: "team_test" }));
  configurePublisher(publisher.root, "https://example.vercel.app");
  expect((await checkWebsite(a.root, options)).changed).toBeNull();

  const seen: string[] = [];
  const run = stagedPublisher(a.root, async (args) => { seen.push(publishStage(a.root)); return fakeVercel(args); });
  expect(publishStage(a.root)).toBe("Building pages…");
  await publishWebsite(a.root, options, run);
  clearPublishStage(a.root);
  expect(seen).toEqual(["Checking the Vercel project…", "Uploading and deploying…"]);
  expect(publishStage(a.root)).toBe("");

  expect((await checkWebsite(a.root, options)).changed).toBe(false);
  a.put("design/pages/home.tsx", "export default ()=> <h1>Edited</h1>");
  expect((await checkWebsite(a.root, options)).changed).toBe(true);
  expect((await checkWebsite(b.root, options)).publishProblems.map((p) => p.message).join()).toContain("used by another project");
  expect(existsSync(join(publisher.root, "publish.lock"))).toBe(false);
});
