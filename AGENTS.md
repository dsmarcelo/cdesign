# AGENTS.md

cdesign is a local viewer for React TSX prototypes with element-level comments that are delivered to coding agents. Runtime is **Bun** (TypeScript, ESM, no build step). See `README.md` for the full CLI and user docs.

## Commands

```bash
bun install                 # full install (devDependencies needed for typecheck)
bun test                    # all tests, one file at a time (~3.5 min); CI runs only `bun run test:ci` (fast subset, ~20s)
bun test tests/edit.test.ts # one file
bun run typecheck           # tsc --noEmit over src, tests, ui, electron, scripts (no tsconfig.json)
bun src/cli.ts <command>    # run the CLI from the checkout (bin: cdesign -> src/cli.ts)
CDESIGN_SRC=$PWD ./install.sh   # dev install: symlinks ~/.local/share/cdesign to this checkout
bun run dev:electron        # Electron shell on the local daemon (plain `bun run dev` = browser, no Electron)
bun run smoke:electron      # Electron smoke test; needs a display. `-- --packaged <AppImage>` tests a build
bun run dist:linux          # stage-app + electron-builder -> release/*.AppImage (dist:win on Windows)
```

- **Lint/format:** none configured (no ESLint, Biome or Prettier, no tsconfig). Don't invent a lint step.
- `typecheck` needs `@types/bun`. A `bun install --production` checkout (what `install.sh` does) lacks it and fails with `Cannot find type definition file for 'bun'`; run a plain `bun install` first.
- `tests/browser.test.ts` and `tests/export-browser.test.ts` use `test.skipIf(!chrome)`: they are silently skipped unless Chrome/Chromium is on PATH (`google-chrome`, `chromium`) or `CDESIGN_CHROME` is set. A green run without Chrome does not cover the browser paths.
- Tests create temp projects with `mkdtempSync(tmpdir())`. Tests that spawn the daemon use `serve <root> --port 0` with a throwaway `CDESIGN_HOME` and `CDESIGN_IDLE_SECONDS=300`; follow that pattern so tests never touch the real `~/.cdesign` or port 4747.

## Project structure

```
src/
  cli.ts        entry point and command dispatch (`cmd = process.argv[2]`), daemon lifecycle, `open`/`wait`/`review`/`page`
  server.ts     the single Bun.serve daemon: all projects, comments API, SSE live reload, tunnels (cloudflared/ngrok)
  mcp.ts        MCP stdio server; shells out to cli.ts, so MCP tools mirror CLI commands
  install.ts    registers/removes the MCP server in Claude Code, Codex, agy
  project.ts    design/ scaffolding (`setup`), `design/cdesign.json` config (`readConfig`), `projectFiles`
  modes.ts      page/component listing, page rendering and build errors
  tsx.ts        TypeScript-compiler instrumentation that stamps data-cd-id / data-cd-file on JSX
  react.ts      Bun.build bundling, Tailwind v4 compile (`@tailwindcss/node`)
  previews.ts   inline `Preview` export vs `*.preview.tsx` sidecar resolution
  catalog.ts    Components space catalog (`/__cd/components`): React components grouped by folder, preview kind, contract, props, `usedIn` pages
  flows.ts      flows = canvas tabs (design/flows/<id>.json: frames with page, x/y, w/h): `cdesign flows`, MCP flows, viewer `/__cd/flows`
  edit.ts       direct style editing of elements, addressed by file + data-cd-id
  starter.ts    the viewer's "Create a first page" (`/__cd/starter`); setup UI is `ui/ProjectSetup.tsx`
  diagnose.ts   read-only project checks behind `cdesign check` and `/__cd/diagnostics` (viewer: `ui/Diagnostics.tsx`)
  history.ts    per-project undo/redo stacks of those edits (`/__cd/edit/{undo,redo}[/discard]`, 50 steps, in daemon memory)
  tokens.ts     tokens.json / Tailwind `@theme` tokens: search, show, set, rm, build, export
  context.ts    compact `open` directions and `context` list/find/get/for retrieval
  usage.ts      the CLI help text, per-command usage (`cdesign shot --help`) and the flags each agent-facing command accepts (a new flag must appear in its usage line, or it is refused)
  act.ts        `cdesign act`: finds controls by visible name and drives them with real input over DevTools
  render-check.ts  `check --render`: which pages and states to open, and what is reported
  page-checks.ts   layout heuristics evaluated inside the page (`pageIssues`), shared by inspect, generation and `check --render`
  shot.ts       headless-Chrome screenshots (talks to Chrome over DevTools; `--responsive` = 390/768/1280px); `sharedChrome` runs a review batch in one Chrome, one browser context per capture
  export.ts     standalone website export;  publish.ts: deploys an export to a Vercel project (needs `vercel link` and an HTTPS publisher origin)
  store.ts      per-project `.cdesign/` state (comments.json, agent.json heartbeat) and `~/.cdesign` daemon/tunnel files
ui/             viewer front end: index.html (shell), Canvas.tsx/canvas.css (free canvas of draggable page frames, Design/Preview modes), StackViewer.tsx (desktop stack overlay) + StackSheet.tsx (phone stack sheet) + StackButton.tsx (`#mdock-stack`: tap opens the sheet, hold shows the original, swipe switches) over the shared helpers in stack.ts, Components.tsx/components.css (`#components` sheet + Inspector), Chat.tsx (chat state, server protocol, composer on assistant-ui `ComposerPrimitive`) + ChatThread.tsx (assistant-ui external-store runtime over the chat's items, transcript, image upload adapter), overlay.js (injected into previews; selection + comments)
skills/         bundled agent skills (cdesign, cdesign-system, cdesign-review, cdesign-convert, impeccable — trimmed from pbakaus/impeccable, Apache-2.0), printed by `cdesign skills get <name>`; detail lives in `skills/<name>/reference/<topic>.md`, printed by `skills get <name>/<topic>`, so keep `SKILL.md` to what every task needs; also loaded into every non-review chat session (Claude `--plugin-dir` on the repo root via `.claude-plugin/plugin.json`, Codex `skills/extraRoots/set`). `resourcesDir()` in `store.ts` locates them; `CDESIGN_RESOURCES` overrides it for packaged apps
electron/       desktop shell (main.ts, preload.ts, security.ts navigation/IPC guards, control.ts `cdesign open` focus endpoint, daemon.ts sidecar spawn/attach, launcher.ts CLI shim, updater.ts, tray.ts, cli-entry.ts = AppImage CLI); bundled by scripts/build-electron.ts, packed by electron-builder.yml
scripts/        build-electron, stage-app (build/stage: runtime + bun + cli.cjs), dev-electron, smoke-electron, generate-icons
.github/workflows/desktop-release.yml   typecheck + `test:ci` (no browser suites), Linux AppImage built alongside it (no Windows build on CI), versioned GitHub Release on every successful main push or manual dispatch on main (draft by default), verification on pull requests targeting main
tests/          bun:test suites, one per area
design/         a sample design project used by this repo itself; not application code
install.sh / install.ps1   curl-pipe installers (Bun + launcher in ~/.local/bin + MCP registration)
```

`.trail/` and `graft/` are tool caches (repo-map / session data) committed to git; do not hand-edit them.

## Code style

- TypeScript with `type: module`; import local files **without extensions** (`from "./store"`), Node builtins with the `node:` prefix.
- Prefer Bun APIs where the code already does (`Bun.serve`, `Bun.build`, `Bun.spawn`, `Bun.resolveSync`, `Bun.which`).
- Two quoting/formatting styles coexist. `cli.ts`, `server.ts` and most of `src/` use double quotes and 2-space indent; `export.ts`, `publish.ts` and `tests/export*.test.ts` use single quotes and denser one-line blocks. **Match the file you edit**; do not reformat.
- Short `/** ... */` comments explain *why* (invariants, edge cases) rather than restating code; keep that tone.
- Dependencies are minimal (MCP SDK, parse5, postcss, tailwindcss, react, typescript, qrcode-terminal, and assistant-ui + remark-gfm for the chat transcript and composer). Don't add one without a strong reason: the installer runs `bun install --production` on the user's machine.
- Tests use `bun:test` and mostly remove their temp dirs in `afterEach` or `finally`; do the same in new tests.

## Gotchas

- **Element ids:** the server stamps `data-cd-id="line:col"` (start tag position in its own source file) and `data-cd-file` at serve time (`tsx.ts`). User files are never modified. Comments, `edit.ts` and `shot --selected` all address elements this way, so any change to the stamping must keep ids stable. `export.ts` strips every `data-cd-*` attribute from exported output.
- **One daemon for all projects:** a single process (default port 4747, bound to `127.0.0.1`) serves every project at `http://<id>.localhost:<port>/`; its pid/port/`startedAt` live in `~/.cdesign/daemon.json` (override the home dir with `CDESIGN_HOME`). Requests with an unexpected `Host` get 403 (DNS-rebinding guard). It exits on its own after 2 minutes with no viewer tab and no `cdesign wait` (`CDESIGN_IDLE_SECONDS`).
- **Stale daemon:** `cli.ts` restarts the daemon if any `src/*.ts` mtime is newer than its `startedAt`. After editing `src/` while testing manually, expect the next `open` to respawn it.
- **Never reach the viewer by guessing a URL**; the project folder you run in determines the project. MCP tools use the agent's working directory as the project.
- **Comment lifecycle:** `draft` (viewer) → `queued` (Send) → `sent` (agent ran `cdesign review`) → `done` (`cdesign resolve`). Older files with `status: "open"` are migrated to `draft` on read (`store.ts`). State lives in `<project>/.cdesign/`, which writes its own `*` `.gitignore`.
- **React only:** `design/cdesign.json` is `{version: 1, mode: "react", tailwind: boolean}`. HTML mode was removed: a config with `mode: "html"` still opens (`readConfig` returns `react`, the file is not rewritten), and leftover `.html` sources (`htmlSources` in `project.ts`) are reported by `open`, `check` and flow validation, never rendered or deleted. Pages are **TSX only**; React/ReactDOM are resolved from cdesign's own `node_modules` (`react.ts`), not the host project, so previews must use browser-compatible dependencies only.
- **Tailwind:** compiled locally from `design/tailwind.css` (the `@theme` entry); no CDN. Utility class names must appear in source as complete strings or they will not be generated.
- **Tokens:** `design/tokens.json` is huge; query it with `cdesign tokens search|show`, never read it whole. `design/tokens.css` is generated (`tokens set/rm/build`); don't hand-edit.
- **Chrome:** `shot` and the browser tests locate Chrome via `CDESIGN_CHROME`, then `google-chrome`/`chromium`; `shot` throws a clear error if none exists.
- **Export/publish:** `forbidden()` in `export.ts` excludes dot-paths, `prototype/`, `previews/` and `node_modules/` from website exports, and the React build also throws if a dependency pulls one of them in. Website names must match `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`.
- **Installer:** `install.sh` / `install.ps1` replace `~/.local/share/cdesign`; with `CDESIGN_SRC` it symlinks to a checkout instead, and tracked Bash installs retain their install type on update. Keep both scripts in sync when changing install behaviour.
- **Flows (canvas tabs):** each `design/flows/<id>.json` is `{title, description?, frames:[{id,title?,page,x,y,w,h}]}`; the viewer rewrites it on drag/resize, and the server's watcher sends a `flows` SSE event (not `reload`) for flow JSON so frames keep their state. Old `steps`/`links` files are read as frames of their screen steps and rewritten in the new format on the next save. There are no wireframes, arrows or sync state. Frames are live iframes at device size inside `.cv-canvas`, scaled with a top-left `transform: scale()` (never CSS `zoom`: WebKit mis-sizes iframes under a zoomed ancestor), so labels counter-scale with `--z`. In Design mode iframes get `pointer-events:none` and clicks are forwarded as a `cd-board-pick` event; in Preview the parent sets `__cd-live` on each frame's `<html>` so overlay.js stops locking scroll. Hash routes: `#flow:<id>` is the canvas (legacy `#map:flows`/`#map:pages` open the first tab), `#components` is the Components space (React projects only; `isComponentsHash`), `#<page path>` is the full-page view (`isMapHash`, `flowOfHash` in `ui/lib.ts`). A frame `page` may end in `#state` (`baseFile` in `flows.ts`, `splitState` in `ui/lib.ts`): validation uses the file before `#` and the iframe gets the state as its URL hash.
- **Desktop app:** Electron is a devDependency only (`install.sh` runs `bun install --production`). The app spawns or attaches to the daemon (`electron/daemon.ts`; it stops only a daemon it spawned, with `CDESIGN_IDLE_SECONDS=0` and `CDESIGN_OWNER_PID`) and writes `~/.cdesign/desktop.json` (0600: control port + token) so `cdesign open` can focus the window (`src/desktop.ts`, `--browser`/`CDESIGN_BROWSER=1` bypass). Every navigation, popup and IPC handler is limited to `http://localhost:<port>` and `http://<id>.localhost:<port>` (`electron/security.ts`); keep new IPC behind `handleTrusted`. `electron/updater.ts` sets `autoInstallOnAppQuit=false`; install is refused while `/__cd/health` reports `busy`. Bundled `__dirname`/`module.filename` are frozen at build time, so `cli-entry.ts` locates resources from `process.execPath`. `electron/window-state.ts` persists bounds and the last URL (by project hostname, since the port can change); quit goes through `requestQuit()` so busy work on an owned daemon is confirmed. The viewer must not call `prompt()` when `window.cdesignDesktop` exists (Electron has none). Packaged-app checks: `smoke:electron --packaged`, and a local generic feed via `CDESIGN_UPDATE_URL`.
- **Preview reloads:** `src/deps.ts` records what each preview entry was rendered from (Bun `onLoad` inputs in `react.ts`). A source change sends `reload:{rev, keep}`: the viewer reloads every frame whose entry is not in `keep` (`ui/reload.ts`). Unknown files, directories, CSS, `tokens.json`/`cdesign.json` and a skipped `rev` reload everything; failed builds are never recorded, and the viewer keeps the last working document under a `#__cd-stale` note. A new way of reading a source file must report it to these records, or its pages stay stale.
- **Components space:** `ui/Components.tsx` renders `/__cd/components` (`src/catalog.ts`: React components by folder, preview kind, contract, props, transitive `usedIn` pages). Its iframes live in `#cmp`, which overlay.js treats like `#map` (board mode), so the sheet does its own picking via `elementAt` and outlines picks inside the previews. Picks go to `/__cd/selection` as `selections` (up to 20 mixed `component`/`element`, validated by `parsePicks` in `src/chat-context.ts`; the single `selection` payload still works). The sheet reports `file: null` for its tab, because reporting a page clears that tab's picks. Frame sizes are in `localStorage` (`cd-cmp-size:<file>`), never in project files.
- **Daemon outages:** the viewer has one connection state (`.conn-status`). After a same-instance drop it resyncs in place; a new instance reloads the page only once `FlowSaver.pendingCount()` is 0. The server forgets a tab's picks when its stream drops, so the last `postSelection` body (`cd-selection`) is re-posted. Drafts live in `sessionStorage` per project and conversation (`cd-draft:*`) and are cleared only by a confirmed send or the user emptying the box.
- **Chat composer:** it is a controlled assistant-ui input; write its text through `runtime.thread.composer.setText`, never `textarea.value`. Browser tests type with the native setter (`Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set`) plus a bubbling `input` event; a plain `t.value = ...` is ignored by React.
- **Skills and README:** the agent-facing guidance in `skills/*/SKILL.md`, its `reference/` topics, `INSTRUCTIONS` (`src/mcp.ts`), `startup()` (`src/context.ts`) and the CLI table in `README.md` describe real commands and are read on every task, so say each thing once and link to it; update them in the same change as the command or flag they document.
