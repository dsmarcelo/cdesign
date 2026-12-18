/** The viewer's "Create a first page": only for a project without any page, so it never overwrites work. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addFrame, createFlow, listFlows } from "./flows";
import { listPages } from "./modes";
import { readConfig } from "./project";

export function createStarterPage(root: string): { page: string; flow: string } {
  if (listPages(root).length) throw new Error("This project already has pages.");
  const { mode, tailwind } = readConfig(root);
  const page = `design/pages/Home.${mode === "react" ? "tsx" : "html"}`;
  const text = "Edit this page, or ask your agent to design it.";
  const main = tailwind ? 'class="mx-auto max-w-md p-8"' : 'style="max-width: 28rem; margin: 0 auto; padding: 2rem;"';
  const title = tailwind ? ' class="text-2xl font-semibold"' : "";
  const body = mode === "react"
    ? `export default function Home() {\n  return (\n    <main ${tailwind ? main.replace("class=", "className=") : 'style={{ maxWidth: "28rem", margin: "0 auto", padding: "2rem" }}'}>\n      <h1${title.replace("class=", "className=")}>Home</h1>\n      <p>${text}</p>\n    </main>\n  );\n}\n`
    : `<!doctype html>\n<html>\n<head></head>\n<body>\n  <main ${main}>\n    <h1${title}>Home</h1>\n    <p>${text}</p>\n  </main>\n</body>\n</html>\n`;
  mkdirSync(dirname(join(root, page)), { recursive: true });
  writeFileSync(join(root, page), body, { flag: "wx" });
  const flow = listFlows(root)[0]?.id ?? createFlow(root, "Main").id;
  addFrame(root, flow, page, "Home");
  return { page, flow };
}
