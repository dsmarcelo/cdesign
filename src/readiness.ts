/** Checks a website before export or publish, and reports publication progress. Kept apart from export.ts/publish.ts, which do the work. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { exportWebsite, type WebsiteOptions } from "./export";
import { publisherConfig, vercelCommand } from "./publish";

export type Problem = { message: string; fix: string };
export type WebsiteCheck = {
  /** These stop both the local export and publishing. */
  problems: Problem[];
  /** These stop publishing only. */
  publishProblems: Problem[];
  /** Whether the pages differ from what is published under this name; null when nothing is, or the build fails. */
  changed: boolean | null;
};

const FIXES: [RegExp, string][] = [
  [/^Website name/, "Change the website name."],
  [/^Select existing pages|^Starting page/, "Select the pages to include and one of them as the starting page."],
  [/unselected page/, "Include the linked page, or remove the link."],
  [/Missing export asset/, "Add the file, or correct the path in the page that references it."],
  [/Unsupported|[Ee]xcluded/, "Move the file inside design/, outside prototype/ and previews/, and use a web asset type."],
  [/Duplicate website route/, "Rename one of the two pages."],
  [/missing or cyclic HTML component/, "Create the component or break the cycle."],
];
const fixFor = (message: string) => FIXES.find(([pattern]) => pattern.test(message))?.[1] ?? "Open the named file, fix the error, then try again. Check project (project menu) lists build errors by page.";

function digest(directory: string) {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else hash.update(relative(directory, path).split(sep).join("/") + "\0").update(readFileSync(path));
    }
  };
  walk(directory);
  return hash.digest("hex");
}

const json = (path: string): any => {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
};

/** Builds into a throwaway folder, so what it reports is what an export would hit. */
export async function checkWebsite(root: string, options: WebsiteOptions): Promise<WebsiteCheck> {
  const problems: Problem[] = [], publishProblems: Problem[] = [];
  const config = publisherConfig();
  const owner = config ? json(join(config.directory, "sites.json"))?.[options.name]?.root : undefined;
  if (!config) publishProblems.push({ message: "Publishing is not set up.", fix: "Follow Set up Vercel publishing below. Export and preview work without it." });
  else {
    const link = json(join(config.directory, ".vercel/project.json"));
    if (link?.projectId !== config.projectId || link?.orgId !== config.orgId) publishProblems.push({ message: "The publisher folder is no longer linked to the configured Vercel project.", fix: "Run cdesign publish setup again." });
    if (!Bun.which("vercel")) publishProblems.push({ message: "The Vercel CLI was not found.", fix: "Install it and run vercel login." });
    if (owner && owner !== root) publishProblems.push({ message: `The name ${options.name} is used by another project (${owner}).`, fix: "Choose another website name." });
  }
  const scratch = join(root, ".cdesign", `export-check-${randomUUID()}`);
  let changed: boolean | null = null;
  try {
    await exportWebsite(root, options, scratch);
    const published = config && join(config.directory, "sites", options.name);
    if (published && existsSync(published) && (!owner || owner === root)) changed = digest(join(scratch, options.name)) !== digest(published);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    problems.push({ message, fix: fixFor(message) });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { problems, publishProblems, changed };
}

const stages = new Map<string, string>();
export const publishStage = (root: string) => stages.get(root) ?? "";
/** A publisher command that records which step the publication of `root` has reached. */
export function stagedPublisher(root: string, run = vercelCommand) {
  stages.set(root, "Building pages…");
  return (args: string[], cwd: string) => {
    stages.set(root, args[0] === "deploy" ? "Uploading and deploying…" : "Checking the Vercel project…");
    return run(args, cwd);
  };
}
export const clearPublishStage = (root: string) => void stages.delete(root);
