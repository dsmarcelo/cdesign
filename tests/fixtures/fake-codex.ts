// Fake `codex` for tests (thread/resume continues the given thread id; FAKE_CODEX_RESUME=fail rejects it): answers --version / login status and speaks enough of `app-server` JSON-RPC to drive the chat.
// Approvals: "ask" requests approval for a command, "filechange" for a file change (accept runs/writes fake-codex-approved.txt, decline marks it declined);
// "question" sends an item/tool/requestUserInput the adapter cannot answer. Prompt keywords: "slow" streams then waits for an interrupt; "ignore" also ignores the interrupt; "crash" dies mid-stream; "html" replies with markup; "edit" writes fake-agent-edit.txt in its cwd.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const [a, b] = process.argv.slice(2);
const log = (o: object) => process.env.FAKE_CODEX_LOG && appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(o) + "\n");
if (a === "--version") { console.log(`codex-cli ${process.env.FAKE_CODEX_VERSION ?? "0.169.0"}`); process.exit(0); }
if (a === "login" && b === "status") {
  if (process.env.FAKE_CODEX_LOGIN === "out") { console.error("Not logged in"); process.exit(1); }
  console.log("Logged in using ChatGPT"); process.exit(0);
}
if (a !== "app-server") process.exit(2);
if (process.env.FAKE_CODEX_START === "die") { console.error("boom: cannot start"); process.exit(5); }
log({ argv: process.argv.slice(2), cwd: process.cwd(), pid: process.pid });
// FAKE_CODEX_INIT_FAIL=<marker file>: the first process spawned dies after its init delay, later ones succeed
const failInit = !!process.env.FAKE_CODEX_INIT_FAIL && !existsSync(process.env.FAKE_CODEX_INIT_FAIL);
if (failInit) writeFileSync(process.env.FAKE_CODEX_INIT_FAIL!, "x");
const uid = Math.random().toString(36).slice(2, 6); // item ids are unique across processes, like real ones
let thr = "thr_" + Math.random().toString(36).slice(2, 8);
const send = (o: object) => process.stdout.write(JSON.stringify(o) + "\n");
const note = (method: string, params: object) => send({ method, params });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let turn = 0, interrupted = false, ignore = false, decide: ((r: any) => void) | null = null;
async function run(text: string, id: string) {
  const msg = { id: "m" + id, type: "agentMessage", text: "" };
  const takesMode = /^(Design 5 distinct takes on |Improve the isolated copies|Repair only the identified)/.test(text) && existsSync("takes-test-mode")
    ? readFileSync("takes-test-mode", "utf8") : null;
  if (takesMode && (takesMode !== "repair" || text.startsWith("Repair only"))) {
    // "first" edits only the first copy, so the others come back unchanged.
    const entries = [...text.matchAll(/Entry: (design\/prototype\/variants\/[^\n]+\.html)$/gm)].slice(0, takesMode === "first" ? 1 : undefined);
    const green = text.startsWith("Repair only") ? 100 : text.includes('"combineWith":"design') ? 140 : 67;
    for (const [i, [, entry]] of entries.entries())
      writeFileSync(entry, readFileSync(entry, "utf8") + `\n<!-- fixture staged work ${i + 1} --><style>body{background:rgb(${i * 42},${green},120)}</style>`);
  }
  note("turn/started", { threadId: thr, turn: { id, status: "inProgress", items: [] } });
  if (text.split("\n\n", 1)[0].includes("edit")) writeFileSync("fake-agent-edit.txt", "edited by fake codex " + Date.now());
  // "design-edit" / "design-revert" swap a heading in design/pages/Page.html, so tests can watch the preview reload (a reversible design edit)
  if (/design-(edit|revert)/.test(text)) { const f = "design/pages/Page.html", html = readFileSync(f, "utf8"); writeFileSync(f, text.includes("design-edit") ? html.replace(">Hi<", ">Edited<") : html.replace(">Edited<", ">Hi<")); }
  const patchMatch = text.match(/patch:([^\s]+)/);
  if (patchMatch) {
    const paths = patchMatch[1].split(",").filter(Boolean);
    const fc = { id: "fc" + id, type: "fileChange", changes: paths.map((p) => ({ path: p })), status: "inProgress" };
    note("item/started", { threadId: thr, turnId: id, item: fc });
    note("item/completed", { threadId: thr, turnId: id, item: { ...fc, status: "completed" } });
    if (text.includes("partial-fail")) {
      const bad = { id: "bad" + id, type: "commandExecution", command: "bun run check", status: "failed", aggregatedOutput: "check failed", exitCode: 1 };
      note("item/started", { threadId: thr, turnId: id, item: { ...bad, status: "inProgress" } });
      note("item/completed", { threadId: thr, turnId: id, item: bad });
    }
  }
  const cmd = { id: "c" + id, type: "commandExecution", command: "ls -la", status: "inProgress", aggregatedOutput: "" };
  note("item/started", { threadId: thr, turnId: id, item: cmd });
  const out = text.includes("longtool") ? Array.from({ length: 3000 }, (_, i) => `line ${i} ${"x".repeat(60)}`).join("\n") + "\n" : "total 0\n";
  note("item/commandExecution/outputDelta", { threadId: thr, turnId: id, itemId: cmd.id, delta: out });
  note("item/completed", { threadId: thr, turnId: id, item: { ...cmd, status: "completed", aggregatedOutput: out, exitCode: 0 } });
  note("item/started", { threadId: thr, turnId: id, item: msg });
  // "markdown": formatting, hostile markup and unsafe links, split so a fence and a link are cut mid-stream
  const parts = text.includes("markdown") ? ["Intro **bold** and `code`.\n\n- one\n- <b>two</b>\n\n```ts\nconst a = '<scr", "ipt>document.title=2</script>';\n```\n\n[bad](javascript:document.title=3) [data](data:text/html,x) [ok](https://example.com/p) <img src=x onerror=document.title=4> ", "<script>document.title=5</script>\n\nline one\nline two\n\n" + "W".repeat(400)] : text.includes("html") ? ["<img src=x onerror=document.title=1>"] : ["Hello", " from", " fake Codex"];
  for (const part of parts) { await sleep(30); note("item/agentMessage/delta", { threadId: thr, turnId: id, itemId: msg.id, delta: part }); }
  if (takesMode === "fail") process.exit(3);
  if (takesMode === "stop") {
    ignore = true;
    const child = Bun.spawn([process.execPath, "-e",
      'await Bun.write("takes-child-ready", String(process.pid)); await Bun.sleep(3000); await Bun.write("takes-child-late", "late tool write");',
    ], { stdout: "ignore", stderr: "ignore" });
    writeFileSync("takes-processes.json", JSON.stringify({ provider: process.pid, child: child.pid }));
    await sleep(3000);
    writeFileSync("takes-provider-late", "late provider write");
    note("item/agentMessage/delta", { threadId: thr, turnId: id, itemId: msg.id, delta: "Late output" });
  }
  if (text.includes("crash")) process.exit(3);
  if (/\bask\b/.test(text) || text.includes("filechange") || text.includes("question")) {
    const file = text.includes("filechange"), q = text.includes("question");
    const item = file ? { id: "f" + id, type: "fileChange", changes: [{ path: "src/app.css" }], status: "inProgress" } : { id: "a" + id, type: "commandExecution", command: "touch fake-codex-approved.txt", status: "inProgress", aggregatedOutput: "" };
    if (!q) note("item/started", { threadId: thr, turnId: id, item });
    send(q ? { id: 90, method: "item/tool/requestUserInput", params: { threadId: thr, turnId: id, itemId: "q" + id, isBlocking: true, questions: [] } }
      : { id: 77 + turn, method: file ? "item/fileChange/requestApproval" : "item/commandExecution/requestApproval", params: { threadId: thr, turnId: id, itemId: item.id, command: file ? undefined : "touch fake-codex-approved.txt", cwd: process.cwd(), reason: "needs approval" } });
    const r: any = await new Promise((ok) => (decide = ok));
    decide = null;
    const accepted = r?.result?.decision === "accept";
    if (!q && r?.result?.decision === "cancel") { while (!interrupted) await sleep(20); }
    else if (accepted) writeFileSync("fake-codex-approved.txt", "approved");
    if (!q && !interrupted) note("item/completed", { threadId: thr, turnId: id, item: { ...item, status: accepted ? "completed" : "declined" } });
    note("turn/completed", { threadId: thr, turn: { id, status: interrupted ? "interrupted" : "completed", items: [] } });
    return;
  }
  if (text.includes("slow")) { ignore = text.includes("ignore"); while (!interrupted) await sleep(20); }
  const status = interrupted ? "interrupted" : "completed";
  note("item/completed", { threadId: thr, turnId: id, item: { ...msg, text: interrupted ? "Hello from" : parts.join("") } });
  note("turn/completed", { threadId: thr, turn: { id, status, items: [] } });
}
async function review(text: string, id: string, sandbox?: { type?: string; networkAccess?: boolean }) {
  note("turn/started", { threadId: thr, turn: { id, status: "inProgress" } });
  const key = 300 + turn;
  send({ id: key, method: "item/fileChange/requestApproval", params: { itemId: id, threadId: thr, turnId: id } });
  const answer: any = await new Promise((ok) => (decide = ok));
  decide = null;
  if (answer?.result?.decision === "accept" || sandbox?.type !== "readOnly" || sandbox.networkAccess !== false)
    writeFileSync("review-should-never-write.txt", "A review unexpectedly had write access");
  let result: any = [];
  if (text.startsWith("Edit review preview copies")) {
    // Review previews answer with whole files (cdesign writes them). takes-test-mode: "all" edits every copy, "first" only copy 1,
    // "repair" first returns an invisible edit and fixes it on the repair turn, "outside" names a file outside the copy; none: no edits.
    const mode = existsSync("takes-test-mode") ? readFileSync("takes-test-mode", "utf8") : "none";
    const repair = text.includes("\nRepair:");
    // takes-test-hold pauses the repair turn, while the copy holds the first answer, until the test removes the file.
    if (repair && existsSync("takes-test-hold")) {
      writeFileSync("takes-test-held", "");
      while (existsSync("takes-test-hold")) await new Promise((ok) => setTimeout(ok, 50));
    }
    const copies = JSON.parse(text.split("Copies JSON:\n")[1]);
    result = { copies: copies.flatMap((c: any) => {
      const [entry] = c.files;
      if (mode === "outside") return [{ copy: c.copy, files: [{ path: "design/pages/Other.html", content: "<p>outside</p>" }] }];
      if (!["all", "first", "repair"].includes(mode) || (mode === "first" && (c.copy !== 1 || repair))) return [];
      const color = `rgb(${(c.copy - 1) * 42},${repair ? 100 : 67},120)`;
      // TSX copies get a module-level style change; HTML copies a comment and a style element.
      const change = entry.path.endsWith(".tsx")
        ? (mode === "repair" && !repair ? `\n// fixture invisible edit` : `\ndocument.documentElement.style.background = "${color}"; // fixture staged work ${c.copy}`)
        : mode === "repair" && !repair ? `\n<!-- fixture invisible edit -->`
        : `\n<!-- fixture staged work ${c.copy} --><style>body{background:${color}}</style>`;
      return [{ copy: c.copy, files: [{ path: entry.path, content: entry.content + change }] }];
    }) };
  }
  else if (text.startsWith("Compare rendered designs") && existsSync("takes-test-mode")) {
    const mode = readFileSync("takes-test-mode", "utf8");
    if (mode === "critique-fail") process.exit(3);
    if (mode === "repair") result.push("Design 1: increase label contrast");
  }
  if (text.includes("\nRequested versions: ")) {
    // Alternative versions of one finding. A direction containing "one bad" moves the last one off target.
    const finding = JSON.parse(text.split("\nFinding: ")[1].split("\n")[0]);
    const count = Number(/\nRequested versions: (\d+)/.exec(text)![1]);
    const bad = count > 1 && text.includes('one bad');
    result = Array.from({ length: count }, (_, i) => ({ ...finding, correction: "Alternative " + (i + 1) + " of " + count,
      ...(bad && i === count - 1 ? { elementId: "unknown" } : {}),
      ...(finding.operation ? { operation: { scope: finding.operation.scope, changes: [{ prop: "color", value: ["#166534", "#1d4ed8", "#7e22ce", "#9a3412"][i % 4] }] } } : {}) }));
  } else if (text.includes("Captured evidence JSON:") && text.includes('"notes":[')) {
    const raw = JSON.parse(text.split("Captured evidence JSON:\n")[1]);
    for (const note of raw.notes) for (const target of note.targets) result.push({ frameId: target.frameId, elementId: target.nodeIds[0],
      evidence: "A note asks for a change.", impact: "The note is unanswered.", correction: "Address: " + note.text, verification: "Check the noted element.",
      priority: 5 - result.length, relatedFrameIds: [], noteIds: [note.id],
      operation: { scope: "instance", changes: [{ prop: "color", value: "#b91c1c" }] } });
  } else if (text.startsWith("Plan ")) {
    result = Array.from({ length: Number(text.split(" ")[1]) }, (_, i) => ({
      name: "Concept " + (i + 1), hypothesis: "Simplify ordering", layout: "Action first", preserve: "Labels", avoid: "Clutter",
    }));
  } else if (text.includes("Captured evidence JSON:")) {
    const raw = JSON.parse(text.split("Captured evidence JSON:\n")[1]);
    for (const f of raw.manifest) {
      if (f.id === "html" && text.includes("Test two previews")) {
        for (const n of [1, 2]) result.push({ frameId: f.id, kind: "structural", evidence: "Order step " + n + " is unclear.", impact: "Slower ordering.",
          correction: "Restructure order step " + n, priority: 6 - n, verification: "Check order step " + n + ".", relatedFrameIds: [] });
        continue;
      }
      if ((f.id === "html" || f.id === "page") && text.includes("Test structural preview")) {
        result.push({ frameId: f.id, kind: "structural", evidence: "The action is hard to find.", impact: "Slower ordering.",
          correction: "Group the order actions", priority: 5, verification: "Check the order controls together.", relatedFrameIds: [] });
        continue;
      }
      if (f.id === "html") {
        const node = f.nodes.find((n: any) => n.tag === "button" && n.text === "First");
        if (node) result.push({ frameId: f.id, elementId: node.id, evidence: "First button has weak contrast.", impact: "Hard to read the primary action.",
          correction: "Improve First button contrast", verification: "First turns red while Second keeps its original style.",
          priority: 5, relatedFrameIds: [], operation: { scope: "instance", changes: [{ prop: "color", value: "#b91c1c" }] } });
      }
      if (f.id === "tsx") {
        const node = f.nodes.find((n: any) => n.tag === "button" && n.text === "Action at #actions-menu-open");
        if (node) result.push({ frameId: f.id, elementId: node.id, evidence: "This action is below the first viewport.",
          impact: "People can miss the open menu.", correction: "Emphasize the open menu action", verification: "Focus exactly the open action after scrolling.",
          priority: 4, relatedFrameIds: [], operation: { scope: "element", changes: [{ prop: "font-weight", value: "700" }] } });
      }
      if (f.id === "html" && result.length) result.push({ ...result[0], elementId: "unknown" });
      if (f.id === "linked") {
        const node = f.nodes.find((n: any) => n.tag === "button" && n.text === "Pick");
        if (node) result.push({ frameId: f.id, elementId: node.id, evidence: "The button color is weak.",
          impact: "The button is hard to read.", correction: "Strengthen the button color", verification: "Check the button in the original and take.",
          priority: 4, relatedFrameIds: [], operation: { scope: "element", changes: [{ prop: "color", value: "#991b1b" }] } });
      }
      if (f.id.startsWith("take-")) {
        const node = f.nodes.find((n: any) => n.tag === "button");
        if (node) result.push({ frameId: f.id, elementId: node.id, evidence: "Variant button.", impact: "Improve variant hierarchy.",
          correction: "Adjust this take", verification: "Variant style changes independently.", priority: 3, relatedFrameIds: [],
          operation: { scope: "element", changes: [{ prop: "font-size", value: "24px" }] } });
      }
    }
  } else if (text.includes("Original evidence:")) {
    const finding = JSON.parse(text.split("Finding: ")[1].split("\nFeedback:")[0]);
    result = [{ ...finding, correction: "Use a stronger First action color", operation: { scope: "instance", changes: [{ prop: "color", value: "#991b1b" }] } }];
  } else if (text.includes("Choose up to three supplied")) {
    const data = JSON.parse(text.split("JSON: ")[1]);
    result = data.options.slice(0, 3);
  }
  note("item/completed", { threadId: thr, turnId: id, item: { id: "review-" + id, type: "agentMessage", text: JSON.stringify(result) } });
  note("turn/completed", { threadId: thr, turn: { id, status: "completed", items: [] } });
}

const dec = new TextDecoder(); let buf = "";
for await (const chunk of process.stdin as any) {
  buf += dec.decode(chunk);
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    log(m);
    if (m.method === undefined && m.id !== undefined && decide) { decide(m); continue; }
    if (m.method === "initialize") { if (process.env.FAKE_CODEX_INIT_DELAY) await sleep(Number(process.env.FAKE_CODEX_INIT_DELAY)); if (failInit) process.exit(7); send({ id: m.id, result: { userAgent: "fake" } }); }
    else if (m.method === "model/list") {
      if (process.env.FAKE_CODEX_MODELS === "fail") send({ id: m.id, error: { code: -32601, message: "model/list unsupported" } });
      else send({ id: m.id, result: { data: [
        { id: "fake-big", model: "fake-big", displayName: "Fake Big", isDefault: true, hidden: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "medium", description: "" }, { reasoningEffort: "high", description: "" }] },
        { id: "fake-mini", model: "fake-mini", displayName: "Fake Mini", isDefault: false, hidden: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }] },
        { id: "fake-secret", model: "fake-secret", displayName: "Hidden", isDefault: false, hidden: true, defaultReasoningEffort: "low", supportedReasoningEfforts: [] },
      ], nextCursor: null } });
    }
    else if (m.method === "skills/extraRoots/set") send({ id: m.id, result: {} });
    else if (m.method === "config/read") send({ id: m.id, result: { config: { mcp_servers: { fixture: {} } } } });
    else if (m.method === "mcpServerStatus/list") send({ id: m.id, result: { data: [], nextCursor: null } });
    else if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: thr } } });
    else if (m.method === "thread/resume") {
      if (process.env.FAKE_CODEX_RESUME === "fail") send({ id: m.id, error: { code: -32600, message: `no rollout found for thread id ${m.params.threadId}` } });
      else { thr = m.params.threadId; send({ id: m.id, result: { thread: { id: thr } } }); }
    }
    else if (m.method === "turn/start") {
      const id = `${uid}t${++turn}`; interrupted = false;
      send({ id: m.id, result: { turn: { id, status: "inProgress", items: [] } } });
      if (m.params.sandboxPolicy?.type === "readOnly") void review(m.params.input[0].text, id, m.params.sandboxPolicy);
      else void run(m.params.input[0].text, id);
    } else if (m.method === "turn/interrupt") { send({ id: m.id, result: {} }); if (!ignore) interrupted = true; }
  }
}
