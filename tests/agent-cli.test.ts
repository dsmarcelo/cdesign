import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELP, checkFlags, nearest, usageOf } from "../src/usage";
import { startup } from "../src/context";
import { cli } from "./viewer-harness";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function project() {
  const root = mkdtempSync(join(tmpdir(), "cdesign-agent-"));
  dirs.push(root);
  const run = (args: string[], cwd = root) => {
    const p = Bun.spawnSync([process.execPath, cli, ...args], { cwd, env: { ...process.env, CDESIGN_HOME: join(root, ".home") }, stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  expect(run(["init"]).code).toBe(0);
  mkdirSync(join(root, "design/pages/shop"), { recursive: true });
  writeFileSync(join(root, "design/pages/shop/Home.tsx"), "export default function Home() { return <main>Home</main>; }\n");
  return { root, run };
}

test("check and context work from any folder of the project and on one file", () => {
  const { root, run } = project();
  const inside = join(root, "design/pages/shop");
  expect(run(["check"], inside)).toMatchObject({ code: 0, out: expect.stringContaining("design system in sync\n") });
  writeFileSync(join(inside, "Broken.tsx"), 'import { Nope } from "./Nope";\nexport default () => <Nope />;\n');
  expect(run(["check"], inside).code).toBe(1);
  for (const [file, cwd] of [["design/pages/shop/Home.tsx", root], ["Home.tsx", inside], ["design/pages/shop/Home.tsx#open", inside]])
    expect(run(["check", file], cwd)).toMatchObject({ code: 0, out: expect.stringContaining("design/pages/shop/Home.tsx: no problems found\n") });
  const broken = run(["check", "Broken.tsx"], inside);
  expect(broken.code).toBe(1);
  expect(broken.out).toContain("design/pages/shop/Broken.tsx");
  expect(run(["check", "Missing.tsx"]).err).toContain("No such file or folder");
  expect(run(["context", "design/pages/shop/Home.tsx"]).out).toContain("Shared setup");
}, 60000);

test("wait listens on the project it was started inside", () => {
  const { root, run } = project();
  mkdirSync(join(root, ".cdesign"), { recursive: true });
  writeFileSync(join(root, ".cdesign/comments.json"), JSON.stringify([{ id: "abc123", status: "queued", file: "design/pages/shop/Home.tsx", text: "Bigger title", selector: "main", snippet: "<main>", uses: [] }]));
  expect(run(["wait", "--timeout", "2"], join(root, "design/pages")).out).toContain("Bigger title");
  expect(run(["resolve", "zzzz"])).toMatchObject({ code: 1, out: "" });
  const mixed = run(["resolve", "abc123", "zzzz"], join(root, "design"));
  expect(mixed).toMatchObject({ code: 1, out: "resolved: abc123\n" });
  expect(mixed.err).toContain("zzzz");
  expect(JSON.parse(readFileSync(join(root, ".cdesign/comments.json"), "utf8"))[0].status).toBe("done");
}, 30000);

test("typos fail with the closest real spelling instead of being ignored", () => {
  const { run } = project();
  const flag = run(["shot", "design/pages/shop/Home.tsx", "--widht", "390"]);
  expect(flag.code).toBe(1);
  expect(flag.err).toContain("Did you mean --width?");
  const command = run(["screenshot", "design/pages/shop/Home.tsx"]);
  expect(command.code).toBe(1);
  expect(command.err).toContain("Did you mean `cdesign shot`?");
  expect(run(["shot", "design/pages/shop/Nope.tsx"])).toMatchObject({ code: 1, err: expect.stringContaining("No such page") });
  const help = run(["shot", "--help"]);
  expect(help.code).toBe(0);
  expect(help.out).toContain("--responsive");
  expect(help.out).not.toContain("tunnel");
}, 30000);

test("usage lines are the source of the accepted flags", () => {
  expect(usageOf("flows")).toContain("stack <id>");
  expect(usageOf("tokens").split("\n")).toHaveLength(1);
  expect(checkFlags("shot", ["a.tsx", "--width=390", "--selector=[data-x=1]"])).toEqual({ args: ["a.tsx", "--width", "390", "--selector", "[data-x=1]"] });
  expect(checkFlags("tokens", ["set", "color/x", "--light", "#fff"])).toEqual({ args: ["set", "color/x", "--light", "#fff"] });
  expect(nearest("chekc", ["check", "shot"])).toBe("check");
  expect(nearest("completely-different", ["check", "shot"])).toBeUndefined();
  // every flag the CLI reads for a checked command is documented, or agents could not use it
  const source = readFileSync(cli, "utf8");
  for (const cmd of ["shot", "wait", "check", "flows", "context", "open"]) {
    const body = source.slice(source.indexOf(`case "${cmd}": {`)).split(/\n  case "/)[0];
    for (const m of body.matchAll(/(?:flag|bool|includes)\("(--[a-z-]+)"\)/g)) expect(usageOf(cmd), `${cmd} ${m[1]}`).toContain(m[1]);
  }
  expect(HELP).toContain("cdesign [command]");
});

test("skill topics can be read, and every topic the guidance names exists", () => {
  const { run } = project();
  const list = run(["skills"]).out;
  const topics = [...list.matchAll(/Topics: (.+)/g)].flatMap((m) => m[1].split(", "));
  expect(topics).toContain("cdesign/flows");
  expect(run(["skills", "get", "cdesign/flows"]).out).toStartWith("# Flows");
  expect(run(["skills", "get", "cdesign/flow"])).toMatchObject({ code: 1, err: expect.stringContaining("cdesign/flows") });
  expect(run(["skills", "get", "../src"]).code).toBe(1);
  const skills = [...list.matchAll(/skills get ([\w-]+)$/gm)].map((m) => m[1]);
  const guidance = [startup(), ...skills.map((s) => run(["skills", "get", s]).out)].join("\n");
  const named = [...guidance.matchAll(/skills get ([a-z-]+(?:\/[a-z-]+)?)(?![\w<\/-])/g)].map((m) => m[1]);
  expect(named.length).toBeGreaterThan(8);
  expect(named.filter((n) => !topics.includes(n) && !skills.includes(n))).toEqual([]);
}, 30000);

test("review points at saved drafts instead of saying there is nothing", () => {
  const { root, run } = project();
  expect(run(["review"]).out).toContain("No comments sent or saved");
  mkdirSync(join(root, ".cdesign"), { recursive: true });
  writeFileSync(join(root, ".cdesign/comments.json"), JSON.stringify([{ id: "abc123", status: "draft", file: "design/pages/shop/Home.tsx", text: "Bigger title", selector: "main", snippet: "<main>", uses: [] }]));
  expect(run(["review"]).out).toContain("1 is saved as draft");
}, 30000);
