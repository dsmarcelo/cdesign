import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { ARITY } from "./act";

const CLI = join(import.meta.dir, "cli.ts");

const INSTRUCTIONS = `cdesign is a local viewer for React (TSX) and HTML UI prototypes inside \`design/\`, with element-level comments from the user.
Use it whenever the user mentions cdesign, asks to design, prototype or mock up UI, or asks you to apply design comments.
Prototyping only: work ONLY inside \`design/\` — never edit the real app outside \`design/\`, and do NOT run app tests, linters, typechecks, builds, or dev servers (cdesign compiles and live-reloads \`design/\` directly). Focus on designing.
Start with \`open\`: it scaffolds design/ if missing and returns compact directions and the current target. Use \`context\` to find relevant guidance and component contracts; do not load all documents. Use \`run\` with "skills get cdesign" for the usage guide, "skills get cdesign-system" to build/maintain a system, or "skills get cdesign-review" for a review. For HTML/React conversion, read "skills get cdesign-convert". New projects default to React with Tailwind CSS; existing projects keep their mode.
When the user is vague about location ("this page", "change this", "here", "this button"), call \`page\` before asking anything: it returns the page open in the viewer and the element the user selected with the pointer tool. \`open\` reuses the shared viewer process (one for all projects, chosen by the folder you run in), so never ask the user for a localhost link.
Never read design/tokens.json directly (it is huge); query it with \`run\` ("tokens search <words>").
Flows (boards and stacks): the viewer is a canvas with one tab per flow, design/flows/<id>.json; each flow places pages as frames (x, y, w, h) that the user drags and resizes. After creating a new page, always put it on the right board with \`flows\` (\`action: "add"\` to add a new frame, or \`action: "stack"\` with \`frame\` to add a variation into an existing frame's stack). In the viewer's stack view, the user can Iterate, Add to board (keep as a separate variant frame), Replace original (overwrite canonical design/ files and discard the rest), or Discard stack (delete all variants, keeping only the original). Never leave variant files unused off a board — removing a variant from all boards deletes its folder automatically. For meaningful same-page states like loading, errors or dialogs, call \`flows\` with \`action: "states"\` and {"": "Default", "error": "Error"} (hashes without #, including the frame's own). The canvas provides the selector. Omit it on ordinary pages. Implement each hash on page load and verify with screenshots. Read "skills get cdesign" > Flows for the file format.`;

/** Every tool is a thin wrapper over the CLI, run in the project the agent was started in. */
async function run(args: string[]) {
  const p = Bun.spawn([process.execPath, CLI, ...args], { cwd: process.cwd(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  // `check` exits 1 when it has findings: that is its answer, not a failed call
  const failed = (await p.exited) !== 0 && args[0] !== "check" && !(args[0] === "flows" && args[1] === "check");
  return { text: (out + (err ? `\n${err}` : "")).trim() || "(no output)", failed };
}
const cli = async (args: string[]) => (await run(args)).text;

/** `cdesign act`: a failed step is an error that still shows the page it failed on. */
async function act(args: string[]) {
  const { text } = await run(["act", ...args.filter((a) => a !== "--json"), "--json"]);
  try {
    const { path, mime, note, failed } = JSON.parse(text);
    return { content: [{ type: "image", data: readFileSync(path).toString("base64"), mimeType: mime }, { type: "text", text: note }], ...(failed ? { isError: true } : {}) };
  } catch { return { content: [{ type: "text", text }], isError: true }; }
}

/** Images a flow returns at once; the rest are named by path. */
const MAX_SHEETS = 4;

/** The image and its facts from `cdesign shot --json`, or the error text it printed. */
async function shot(args: string[], before = "") {
  const { text: out, failed } = await run(["shot", ...args.filter((a) => a !== "--json"), "--json"]);
  try {
    if (failed) throw new Error(out);
    const sheets = args.includes("--flow") ? JSON.parse(out).sheets as { path: string; mime: string; note: string }[] : undefined;
    if (sheets) return { content: [
      ...sheets.slice(0, MAX_SHEETS).map((s) => ({ type: "image", data: readFileSync(s.path).toString("base64"), mimeType: s.mime })),
      { type: "text", text: sheets.map((s, i) => `Sheet ${i + 1}/${sheets.length}${i < MAX_SHEETS ? "" : ` (not shown, read ${s.path})`}\n${s.note}`).join("\n") },
    ] };
    const info = JSON.parse(out.split("\n").filter((l) => l.startsWith("{")).pop() ?? "");
    const facts = info.inspection ? JSON.stringify(info.inspection)
      : `${info.page}${info.selector ? ` ${info.selector}` : ""}: ${info.width}x${info.height} ${info.mime}, ${(info.bytes / 1024).toFixed(1)} KB, saved at ${info.path}${info.note ? `\n${info.note}` : ""}`;
    return { content: [{ type: "image", data: readFileSync(info.path).toString("base64"), mimeType: info.mime }, { type: "text", text: [before, facts].filter(Boolean).join("\n") }] };
  } catch { return { content: [{ type: "text", text: out }], isError: true }; }
}

/** split "tokens set color/x --usage 'a b'" like a shell would (quotes only) */
const split = (s: string) => [...s.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

const viewport = {
  width: { type: "integer", minimum: 200, maximum: 4000 },
  height: { type: "integer", minimum: 200, maximum: 4000 },
  theme: { type: "string", enum: ["light", "dark"] },
  nodes: { type: "boolean", description: "Also list the page's source tags (file, data-cd-id, text). Long; findings already name their element." },
};
const tools = [
  ...[
    ["inspect_frame", "Inspect a prototype page including its #state, screenshot, layout findings with their source element and related design context."],
    ["preview_variant", "Render a staged or published variant page in its own viewport without adding it to the canvas."],
    ["validate_frame", "Check a rendered page for runtime errors, overflow, broken images, clipping, action visibility and a #state the page ignores. Returns heuristics with the source element behind each, and a screenshot."],
  ].map(([name, description]) => ({
    name, description, inputSchema: { type: "object", properties: { page: { type: "string" }, ...viewport }, required: ["page"] },
  })),
  {
    name: "compare_frames", description: "Render two to eight prototype pages or hash states at a common size in a numbered comparison sheet.",
    inputSchema: { type: "object", properties: { pages: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 8 }, ...viewport }, required: ["pages"] },
  },
  {
    name: "inspect_component", description: "Get a component contract, preview and usage list with a rendered sample of up to three pages.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, offset: { type: "integer", minimum: 0 }, ...viewport }, required: ["query"] },
  },
  {
    name: "design_context", description: "Retrieve project identity, page dependencies and relevant guidance and tokens by keyword.",
    inputSchema: { type: "object", properties: { page: { type: "string" }, query: { type: "string" } } },
  },
  {
    name: "open",
    description: "Start the viewer (scaffolds design/ if missing); return compact directions and the current page/selection. Call first, then retrieve relevant context.",
    inputSchema: { type: "object", properties: { mode: { type: "string", enum: ["react", "html"] }, tailwind: { type: "boolean", description: "Enable or disable Tailwind CSS; new React projects default to enabled." } } },
  },
  {
    name: "context",
    description: "Discover maintained design guidance and component contracts without loading implementation. Start with get design-system#overview; find searches content, for maps a target's direct dependencies. Imported reference bundles are excluded. Results are paginated.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "find", "get", "for"], default: "list" },
        query: { type: "string", description: "Search words, exact context id, or project-relative target path, depending on action." },
        offset: { type: "integer", minimum: 0, description: "Continuation offset from the result: entries for lists/find/for; characters for get." },
      },
    },
  },
  {
    name: "page",
    description: "Return the page currently open in the cdesign viewer for this project (the most recently active tab) and the element the user selected, if any. Use it to resolve vague references like \"this page\" or \"change this\".",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "screenshot",
    description: "Screenshot a prototype page or one element and get it back as a compact image (WebP, at most 1568px on the long side), without opening a browser. Cheaper and sharper than screenshotting the viewer. Defaults to the page open in the viewer; use selected:true for the element the user picked, or selector for any CSS selector. Long pages are cropped from the top (see the note in the result): use y, or full, or a selector. Use responsive:true to check the design at all screen sizes at once: one image with mobile (iPhone, 390px), tablet (portrait, 768px) and desktop (1280px) side by side.",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "string", description: "Page path relative to the project, e.g. design/prototype/home.html. Default: the page open in the viewer." },
        flow: { type: "string", description: "Flow id: show every frame and state of that flow on numbered contact sheets instead of one page. Only theme applies with it." },
        selected: { type: "boolean", description: "Capture the element the user selected in the viewer." },
        selector: { type: "string", description: "CSS selector of the element to capture." },
        width: { type: "number", description: "Viewport width in CSS px (default 1280; use 390 for mobile). Ignored with responsive." },
        height: { type: "number", description: "Viewport height in CSS px (default 900): what 100vh and fixed bars are laid out against. The shot still covers the page below it." },
        responsive: { type: "boolean", description: "One image with mobile (390px), tablet portrait (768px) and desktop (1280px) side by side, left to right. Use it to verify a design at every screen size." },
        theme: { type: "string", enum: ["light", "dark"] },
        format: { type: "string", enum: ["webp", "jpeg", "png"], description: "Default webp." },
        y: { type: "number", description: "Page shots: start this many px from the top." },
        full: { type: "boolean", description: "Page shots: do not crop tall pages (the image is scaled down instead)." },
      },
    },
  },
  {
    name: "act",
    description: "Use a prototype like a person: click, type and check what it shows, with real mouse and keyboard input, then get a screenshot of where it ended. Use it to verify interactions and multi-step flows instead of another browser. Every call starts from a fresh page with empty storage and stops at the first step that cannot be done, listing the controls that are there.",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "string", description: "Project-relative page, optionally with #state." },
        steps: { type: "array", minItems: 1, items: { type: "object", required: ["action", "target"], properties: {
          action: { type: "string", enum: Object.keys(ARITY) },
          target: { type: "string", description: "click/hover/fill: the name the control shows, or a CSS selector starting with # . or [. press: a key such as Enter. wait: milliseconds or a text to appear. expect/gone: a text the page must show or no longer show." },
          value: { type: "string", description: "fill: the text to enter (an option for a select)." },
        } } },
        width: viewport.width, height: viewport.height, theme: viewport.theme,
      },
      required: ["page", "steps"],
    },
  },
  {
    name: "review",
    description: "Return the batch of comments the user sent from the viewer (Send button). Apply every one, then call resolve with all the ids.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "resolve",
    description: "Mark comments as done after applying them.",
    inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
  },
  {
    name: "flows",
    description: "Canvas tabs (design/flows/*.json): list them, show one's frames (page, position, size), check them for errors, create an empty one, add a page as a frame, stack a variation onto an existing frame, change a frame (set), set the states its selector offers (states), move a page file with every link to it (mv), or remove a frame.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "show", "check", "new", "add", "stack", "set", "states", "mv", "rm"], default: "list" },
        id: { type: "string", description: "Flow id (file name without .json), e.g. nova-venda." },
        frame: { type: "string", description: "stack, set, states (or add with stack): the frame's id or page." },
        page: { type: "string", description: "add/stack: project-relative page, optionally with #state; rm: frame id or page; set: the page the frame should show; mv: the current path." },
        to: { type: "string", description: "mv: the new project-relative path." },
        size: { type: "string", description: "set: phone, tablet, desktop or WxH." },
        at: { type: "string", description: "set: canvas position as x,y." },
        states: { type: "object", additionalProperties: { type: "string" }, description: 'states: hash without # to label, e.g. {"": "Default", "error": "Error"}, including the hash in the frame\'s page. {} removes the selector.' },
        title: { type: "string", description: "Title for new, or the frame/variation label for add/stack." },
        rationale: { type: "string", description: "Optional short rationale shown in the Stack Viewer for stack." },
      },
    },
  },
  {
    name: "run",
    description: 'Run any other cdesign command, for example "tokens search danger border", "tokens set color/x --light #fff --usage \\"…\\"", "check --json" (diagnose config, builds, flows, previews and tokens), "comments", "context", "init". A "shot …" returns the image like the screenshot tool.',
    inputSchema: { type: "object", properties: { args: { type: "string", description: "Arguments after `cdesign`" } }, required: ["args"] },
  },
];

const mcp = new Server({ name: "cdesign", version: "0.1.0" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const a = (req.params.arguments ?? {}) as { mode?: "react" | "html"; tailwind?: boolean; action?: string; query?: string; offset?: number; ids?: string[]; args?: string; page?: string; pages?: string[]; height?: number; nodes?: boolean; steps?: { action: string; target: string; value?: string }[]; flow?: string; size?: string; at?: string; states?: Record<string, string>; to?: string; selected?: boolean; selector?: string; width?: number; theme?: string; format?: string; y?: number; full?: boolean; responsive?: boolean; id?: string; frame?: string; title?: string; rationale?: string; };
  let text = "", failed = false;
  switch (req.params.name) {
    case "open": text = await cli(["open", ...(a.mode ? ["--mode", a.mode] : []), ...(a.tailwind === undefined ? [] : [a.tailwind ? "--tailwind" : "--no-tailwind"])]); break;
    case "context": ({ text, failed } = await run(["context", a.action ?? "list", ...(a.query ? [a.query] : []), "--offset", String(a.offset ?? 0)])); break;
    case "page": text = await cli(["page"]); break;
    case "design_context": {
      const parts = [await cli(["context", "get", "design-system#overview"])];
      if (a.page) parts.push(await cli(["context", "for", a.page.split("#")[0]]));
      if (a.query) parts.push(await cli(["context", "find", a.query]), await cli(["tokens", "search", ...a.query.split(/\s+/)]));
      text = parts.join("\n\n");
      break;
    }
    case "inspect_component":
    case "inspect_frame":
    case "preview_variant":
    case "validate_frame":
    case "compare_frames": {
      let pages = req.params.name === "compare_frames" ? a.pages : [a.page];
      if (req.params.name === "inspect_component") {
        text = await cli(["context", "component", a.query ?? "", "--offset", String(a.offset ?? 0)]);
        let component;
        try { component = JSON.parse(text); } catch { return { content: [{ type: "text", text }], isError: true }; }
        pages = [...new Set<string>([component.preview, ...component.usedIn].filter(Boolean))].slice(0, 3);
        if (!pages.length) break;
      }
      if (!Array.isArray(pages) || !pages.length || pages.length > 8 ||
        pages.some(page => typeof page !== "string" || !page.startsWith("design/")) ||
        [a.width ?? 1280, a.height ?? 900].some(n => !Number.isInteger(n) || n < 200 || n > 4000) ||
        !["light", "dark"].includes(a.theme ?? "light")) throw new Error("Invalid preview or dimensions.");
      if (req.params.name === "inspect_frame") text = await cli(["context", "for", pages[0]!.split("#")[0]]);
      return shot([pages.length > 1 ? "--compare" : "--inspect", ...pages as string[],
        "--width", String(a.width ?? 1280), "--height", String(a.height ?? 900), "--theme", a.theme ?? "light", ...(a.nodes ? ["--nodes"] : [])], text);
    }
    case "screenshot": {
      const args: string[] = a.flow ? ["--flow", a.flow] : [];
      if (a.page) args.push(a.page);
      if (a.selected) args.push("--selected");
      if (a.selector) args.push("--selector", a.selector);
      if (a.width) args.push("--width", String(a.width));
      if (a.height) args.push("--height", String(a.height));
      if (a.responsive) args.push("--responsive");
      if (a.theme) args.push("--theme", a.theme);
      if (a.format) args.push("--format", a.format);
      if (a.y) args.push("--y", String(a.y));
      if (a.full) args.push("--full");
      return shot(args);
    }
    case "act": return act([a.page ?? "", ...(a.steps ?? []).flatMap((s) => [s.action, s.target, ...(s.action === "fill" ? [s.value ?? ""] : [])]),
      "--width", String(a.width ?? 1280), "--height", String(a.height ?? 900), ...(a.theme ? ["--theme", a.theme] : [])]);
    case "review": text = await cli(["review"]); break;
    case "flows": {
      const action = a.action ?? "list";
      const args = ["flows", action];
      if (a.id && action !== "mv") args.push(a.id);
      if (action === "mv") args.push(...[a.page, a.to].filter((x): x is string => !!x));
      else if (action === "set" || action === "states") {
        if (a.frame) args.push(a.frame);
        if (action === "states") args.push(...(Object.keys(a.states ?? {}).length ? Object.entries(a.states!).map(([k, v]) => `${k}=${v}`) : a.states ? ["--clear"] : []));
        else for (const [name, value] of [["--page", a.page], ["--size", a.size], ["--at", a.at]] as const) if (value) args.push(name, value);
      } else if (action === "stack") {
        if (a.frame) args.push(a.frame);
        if (a.page) args.push(a.page);
      } else {
        if (a.page) args.push(a.page);
        if (a.frame) args.push("--stack", a.frame);
      }
      if (a.title) args.push("--title", a.title);
      if (a.rationale) args.push("--rationale", a.rationale);
      ({ text, failed } = await run(args));
      break;
    }
    case "resolve": ({ text, failed } = await run(["resolve", ...(a.ids ?? [])])); break;
    case "run": {
      const args = split(a.args ?? "");
      if (args[0] === "shot" && !args.includes("--help")) return shot(args.slice(1));
      if (args[0] === "act" && !args.includes("--help")) return act(args.slice(1));
      ({ text, failed } = await run(args));
      break;
    }
    default: throw new Error(`unknown tool: ${req.params.name}`);
  }
  return { content: [{ type: "text", text }], ...(failed ? { isError: true } : {}) };
});

export const startMcp = () => mcp.connect(new StdioServerTransport());
