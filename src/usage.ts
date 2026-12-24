/**
 * The CLI's help text, and what is derived from it: the usage of one command (`cdesign shot --help`) and the flags
 * it accepts. Agents read a silently ignored flag as success, so the documented flags are the accepted ones.
 */
export const HELP = `cdesign export [dir] [--name slug] [--start design/pages/Home.tsx] [--pages file,file] [--out dir] [--preview]
cdesign publish [dir] [--name slug] [--start file]
cdesign publish setup --project-dir <linked-folder> --origin https://cdesign-ds.vercel.app
cdesign [command]
  (no args)                             fully restart cdesign (preserving tunnel), open a browser tab, and print URLs
  restart [--port n] [--no-tunnel] [--open]  restart the daemon (preserving tunnel)
  status                                show daemon PID, port, tunnel URL, and open projects
  logs                                  print the daemon log (~/.cdesign/daemon.log)
  app                                   open the project picker and start the tunnel (used by the desktop launcher)
  open [dir] [--tailwind|--no-tailwind] [--port n] [--no-browser] [--browser] [--tunnel] [--full]  open the viewer (in the desktop app when it runs; --browser or CDESIGN_BROWSER=1 forces the system browser) with compact agent directions; --full opts into the old guide/inventories
  tunnel [dir] | tunnel stop [dir]      share the project (random link, no auth): fixed domain if set, else a random cloudflared quick tunnel
  tunnel set --provider tailscale [--https-port n] [--port n] | --provider ngrok --domain <name.ngrok-free.dev> | --provider cloudflare --hostname <h> --token <t> [--port n]
                                        use a fixed domain; tunnel show | tunnel unset
  close [dir] [--all]                   close the project in the viewer; --all stops the viewer for every project
  page                                  what the user has open in the viewer (page + selected element)
  shot --flow <id> [--theme light|dark] [--json]  every frame and state of a flow, on numbered contact sheets
  shot [page[#state]] [--inspect | --compare more-pages...] [--nodes] [--selected|--selector css] [--responsive|--width n] [--height n] [--theme light|dark] [--format webp|jpeg|png] [--full] [--y n] [--out file] [--json]
                                        screenshot a page or one element (headless Chrome) as a small image file;
                                        --inspect/--compare: fixed viewport plus layout findings with their source element (--nodes: every source tag);
                                        --responsive: ONE image with mobile (390), tablet portrait (768) and desktop (1280) side by side
  act <page[#state]> <step>... [--width n] [--height n] [--theme light|dark] [--json]
                                        use the page like a person, then screenshot it. Steps, in order:
                                        click <target>, fill <field> <text>, press <key>, hover <target>, wait <ms|text>, expect <text>, gone <text>.
                                        A target is the name it shows ("Buy now"), or a CSS selector starting with # . or [
  review                                print the comments the user sent from the viewer
  wait [dir] [--timeout s]                    run in the background: exits with the batch when the user presses Send
  resolve <id...>                       mark comments done
  comments [--all]                      list pending comments
  flows [list|show <id>|check|new <id> [--title t]|add <id> <page> [--stack <frame>]|stack <id> <frame> <page>|rm <id> <frame>|mv <old-page> <new-page>] [--rationale text]
        set <id> <frame> [--page p] [--title t] [--size phone|tablet|desktop|WxH] [--at x,y] | states <id> <frame> "=Default" "error=Error" | --clear
                                        canvas tabs in design/flows/*.json: pages placed as frames or stacked variations
  init [dir] [--tailwind|--no-tailwind]  scaffold design/ (design-system.md, tokens, pages, components, features, prototype)
  check [dir|file] [--render] [--fix] [--json]  diagnose config, pages, builds, flows, previews and tokens; a file limits the report to it;
                                        --render also opens every page and flow state in Chrome: runtime errors, empty pages, overflow, ignored #states
  tokens <sub>                          query/change design/tokens.json, export css or tailwind (run: cdesign tokens)
  mcp                                   MCP server (stdio): tells agents how to use cdesign
  install-mcp [claude|codex|agy|all]    register the MCP server with agents found on this machine
  uninstall-mcp [claude|codex|agy|all]  remove it again
  uninstall [--dry-run] [--yes]       remove a script installation and preserve project data
  update                                check for and install a cdesign update
  skills [get <name[/topic]>]            list bundled skills and their topics, or read one
  context [list|find <words>|get <id>|for <path>|component <name>] [--offset n] [--full]
                                        discover guidance/contracts; --full prints legacy inventories
  serve [dir] [--port n]                run the viewer in the foreground (it normally starts by itself)`;

/** A command's lines: the ones that start with its name, each with the indented description lines under it. */
export function usageOf(cmd: string): string {
  const out: string[] = [];
  let on = false;
  for (const line of HELP.split("\n")) {
    const name = /^(?:cdesign |  )([a-z][a-z-]*)\b/.exec(line)?.[1];
    if (name) on = name === cmd;
    else if (!/^ {8,}/.test(line)) on = false;
    if (on) out.push(line.replace(/^  (?=[a-z])/, "cdesign "));
  }
  return out.join("\n");
}

export const COMMANDS = [...new Set([...HELP.matchAll(/^(?:cdesign |  )([a-z][a-z-]*)\b/gm)].map((m) => m[1]))];

/** Words agents reach for that are not close in spelling to the real command. */
const SYNONYMS: Record<string, string> = { screenshot: "shot", capture: "shot", lint: "check", validate: "check", flow: "flows", token: "tokens", skill: "skills", start: "open" };

function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + Number(a[i - 1] !== b[j - 1]));
    row = next;
  }
  return row[b.length];
}

export function nearest(word: string, options: string[]): string | undefined {
  if (options.includes(SYNONYMS[word])) return SYNONYMS[word];
  const [best] = options.map((o) => ({ o, d: distance(word, o) })).sort((a, b) => a.d - b.d);
  return best && best.d <= Math.ceil(word.length / 3) ? best.o : undefined;
}

/** Commands whose flags are all in the usage text. `tokens` takes one flag per value kind and checks them itself. */
const CHECKED = new Set(["open", "page", "shot", "act", "review", "wait", "resolve", "comments", "flows", "check", "context", "status", "close"]);

/** Splits `--flag=value` and refuses unknown flags. Returns the arguments, or the problem to report. */
export function checkFlags(cmd: string, args: string[]): { args: string[] } | { error: string } {
  if (!CHECKED.has(cmd)) return { args };
  const usage = usageOf(cmd), known = [...new Set(usage.match(/--[a-z][a-z-]*/g) ?? [])];
  if (cmd === "open") known.push("--mode"); // undocumented since HTML mode was removed; setupOptions explains it
  const out: string[] = [];
  for (const arg of args) {
    const m = /^(--[a-zA-Z][\w-]*)(?:=([\s\S]*))?$/.exec(arg);
    if (!m) { out.push(arg); continue; }
    if (!known.includes(m[1])) {
      const near = nearest(m[1], known);
      return { error: `Unknown option ${m[1]} for \`cdesign ${cmd}\`.${near ? ` Did you mean ${near}?` : ""}\n${usage}` };
    }
    out.push(m[1], ...(m[2] === undefined ? [] : [m[2]]));
  }
  return { args: out };
}
