/** The viewer's "Create a first page": only for a project without any page, so it never overwrites work. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addFrame, createFlow, listFlows } from "./flows";
import { listPages } from "./modes";
import { readConfig } from "./project";

export function createStarterPage(root: string): { page: string; flow: string } {
  if (listPages(root).length) throw new Error("This project already has pages.");
  const page = "design/pages/Home.tsx";
  const [main, title] = readConfig(root).tailwind
    ? ['className="mx-auto max-w-md p-8"', ' className="text-2xl font-semibold"']
    : ['style={{ maxWidth: "28rem", margin: "0 auto", padding: "2rem" }}', ""];
  const body = `export default function Home() {\n  return (\n    <main ${main}>\n      <h1${title}>Home</h1>\n      <p>Edit this page, or ask your agent to design it.</p>\n    </main>\n  );\n}\n`;
  mkdirSync(dirname(join(root, page)), { recursive: true });
  writeFileSync(join(root, page), body, { flag: "wx" });
  const flow = listFlows(root)[0]?.id ?? createFlow(root, "Main").id;
  addFrame(root, flow, page, "Home");
  return { page, flow };
}
