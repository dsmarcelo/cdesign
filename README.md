# cdesign

A lightweight viewer for React TSX and HTML prototypes, built for coding agents. The agent writes prototypes, you comment on any element in the browser, and the agent receives the comment with the exact file and line to change. The finished prototypes are references another agent can use to build the real code (React, Astro, …).

## How it works

- **Viewer:** `cdesign open` serves React TSX pages/previews or HTML files with live reload, a folder tree, and a comment mode.
- **Element ids:** the server stamps every element with `data-cd-id="line:col"` at serve time. Your files are never modified.
- **Comments to the agent:** a comment carries the file, element id, selector, the element's source and your text. Comments you add in the local desktop viewer stack in the built-in chat composer; **Send** delivers all of them with a guide to apply each one and mark it done, and **Apply** in the comment box sends that one comment right away.
- **Context on demand:** `cdesign open` returns short directions and the current target. Agents retrieve relevant guidance, component contracts and skills as needed; nothing is installed per project.

## Installation

Linux/macOS (bash) and Windows (PowerShell). One command installs Bun if missing, cdesign into `~/.local/share/cdesign`, a `cdesign` launcher in `~/.local/bin`, and registers the MCP server with every agent found (Claude Code, Codex, Antigravity `agy`). Update from the local viewer or run `cdesign update` in a terminal.

cdesign is a web app (PWA): open it in any browser on `localhost` or over a tunnel, and install it from your browser's address bar or menu (or the **Install app** button in the viewer) to run it in a standalone window on desktop or mobile. On Linux, the installer also adds a cdesign launcher to your applications list with **Restart cdesign** and **Stop cdesign** actions. Opening it launches the local project picker in your browser and starts a tunnel automatically. The viewer shows the current tunnel URL or an error; install [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) for the default quick tunnel, or configure a fixed tunnel below. Anyone with the tunnel link can view all open projects and send comments while it is running.

```bash
curl -fsSL https://raw.githubusercontent.com/dsmarcelo/cdesign/main/install.sh | bash
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/dsmarcelo/cdesign/main/install.ps1 | iex
```

This creates `%USERPROFILE%\.localin\cdesign.cmd` and adds that folder to your user PATH (open a new terminal afterwards). Dev mode: `$env:CDESIGN_SRC = $PWD; .\install.ps1`.

Register or remove the MCP server later with `cdesign install-mcp [claude|codex|agy|all]` / `cdesign uninstall-mcp`. Dev mode: `CDESIGN_SRC=$PWD ./install.sh` links the install to the checkout. To remove a script installation, inspect `cdesign uninstall --dry-run`, then run `cdesign uninstall` to confirm. Use `--yes` for a noninteractive uninstall. Removing a linked install leaves its checkout in place. If a locked file interrupts archive removal, release the lock and retry. If the installed CLI is incomplete, run `bun <cdesign-checkout>/src/cli.ts uninstall --yes` to resume using the retained launcher and uninstall record.

### Update a Bash install

When an update is available, select **Update cdesign** in the local viewer toolbar or project picker. The viewer restarts and reopens the current view. Downloaded installs follow the repository and branch selected at install time. Linked installs keep the checkout and use the button to reload local runtime edits or fast-forward a clean checkout from its configured upstream.

For installs made before update tracking was added, rerun the Bash installer once. Use the original `CDESIGN_REPO` and `CDESIGN_REF` for a custom download, or rerun it with `CDESIGN_SRC=$PWD` from the linked checkout. PowerShell installs use `cdesign update`.

## Use

In any project:

```bash
cdesign init     # once: scaffold design/ (React + Tailwind by default)
cdesign open     # start the viewer with compact agent directions
```

In the viewer, press `C`, click an element, and save your comment with **Add** or Ctrl+Enter, or press **Apply** to save it and have the built-in agent apply it now (its own chat turn). Saved comments show as an "N comments" chip in the Chat composer; press **Send** and the built-in agent receives all of them with the instruction to apply each and run `cdesign resolve`. The viewer no longer has a separate Send to agent button, so external agents (`cdesign wait` / `review`) only receive comments that were queued some other way.

| Command | What it does |
|---|---|
| `cdesign` (no args) | Fully restart the daemon (preserving any active tunnel), open a browser tab, and print localhost and tunnel URLs |
| `restart [--port n] [--no-tunnel] [--open]` | Restart the daemon on the same port while keeping the tunnel alive |
| `status` | Show daemon PID, port, localhost URL, tunnel URL, and open projects |
| `logs` | Print the daemon log (`~/.cdesign/daemon.log`) |
| `app` | Open the project picker in a browser and start the tunnel (used by the Linux app launcher) |
| `open [dir] [--port n] [--no-browser] [--browser] [--tunnel] [--full]` | Open the viewer with compact directions and current page/selection. When the desktop app is running it focuses its window on the project; `--browser` (or `CDESIGN_BROWSER=1`) opens the system browser instead. `--full` opts into the usage skill and legacy inventories. `--tunnel` also shares it over the internet |
| `tunnel [dir]` / `tunnel stop [dir]` | Share the whole viewer (every open project, switchable in the header; `dir` picks the one visitors land on) through a [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) quick tunnel. Prints a random link; there is no other authentication, so anyone with the link can view and comment while the tunnel runs |
| `tunnel set --provider tailscale [--https-port n] [--port n]` / `--provider ngrok --domain <name.ngrok-free.dev>` / `--provider cloudflare --hostname <host> --token <token> [--port n]` | Make `tunnel` use a **fixed domain** (stored in `~/.cdesign/tunnel.json`). **tailscale** uses `tailscale serve` for a fixed HTTPS `*.ts.net` URL that is **private to your tailnet** (defaults to `--https-port` matching `--port`, 4748, so it won't collide with an existing port 443 service; on Linux run `sudo tailscale set --operator=$USER` once so `tailscale serve` works without sudo). **ngrok** and **cloudflare** are public with no authentication: anyone who knows the domain can view your open projects and send comments to your agent while the tunnel runs. **ngrok** gives one static domain per free account (install ngrok, run `ngrok config add-authtoken …`, claim the domain at dashboard.ngrok.com > Domains). **cloudflare** needs a domain on your Cloudflare account and a named tunnel whose public hostname points to `http://localhost:<port>` (default 4748). `tunnel show` prints it, `tunnel unset` returns to random quick-tunnel URLs |
| `close [dir] [--all]` | Close the project in the viewer; `--all` stops the viewer for every project |
| `shot [page[#state]] [--selected\|--selector css] [--responsive\|--width n] [--theme light\|dark] [--height n] [--format webp\|jpeg\|png] [--full] [--y n] [--out file]` | Screenshot a page or one element with headless Chrome; `--height` sets the viewport height (900) that `100vh` and fixed bars use, and the extension of `--out` picks the format; `--responsive` captures mobile (390px), tablet portrait (768px) and desktop (1280px) side by side in one image (needs Chrome/Chromium; `CDESIGN_CHROME` overrides the path). Small WebP, long side <= 1568px, so agents spend far fewer tokens than with browser screenshots |
| `shot <page> --inspect [--width n] [--height n] [--theme light\|dark] [--nodes] [--json]` | Inspect a page, hash state or active staged variant at a fixed viewport (default 1280 × 900). Returns WebP and layout warnings. Each finding names its source element; `--nodes` adds every source tag and visible text to the JSON. |
| `shot --flow <id> [--theme light\|dark] [--json]` | Every frame and state of a flow at its own size on numbered contact sheets (six phones or four wider screens each), with layout findings per screen. |
| `shot --compare <page> <page> ... [--width n] [--height n] [--theme light\|dark] [--json]` | Compare two to eight pages in a numbered sheet in argument order, with the same viewport and checks as inspection. |
| `act <page[#state]> <step>... [--width n] [--height n] [--theme light\|dark] [--json]` | Use a page like a person and screenshot where it ended: `cdesign act design/pages/shop.tsx click "Buy now" fill "E-mail" "a@b.co" press Enter expect "Thank you"`. Steps: `click`, `fill`, `press`, `hover`, `wait`, `expect`, `gone`. Targets are the name a control shows, or a CSS selector starting with `#`, `.` or `[`. Every run starts from a fresh page; it stops at the first step that cannot be done and exits 1 |
| `page` | Print the page open in the viewer (most recently active tab) and the element selected with the pointer button (`S`), or the components and elements picked in the Components space |
| `review` | Print the batch the user sent from the viewer (run when asked to apply comments) |
| `wait [dir] [--timeout s]` | Run in the background: exits with the next batch of queued comments, which wakes the agent (the viewer no longer queues comments; its Send delivers them through the chat) |
| `uninstall [--dry-run] [--yes]` | Remove the script installation and its verified MCP registrations. Project data, Bun, and desktop installations are kept. |
| `install-mcp` / `uninstall-mcp` | Register / remove the MCP server in Claude Code, Codex and agy |
| `update` | Check for and apply a cdesign update |
| `mcp` | MCP server (stdio) that teaches agents how to use cdesign |
| `resolve <id...>` | Mark comments done; exits 1 and names any id that does not exist |
| `comments [--all]` | List pending comments |
| `flows [list\|show <id>\|check\|new <id> [--title t]\|add <id> <page[#state]> [--title t] [--stack <frame>]\|stack <id> <frame> <page[#state]> [--title t] [--rationale r]\|set <id> <frame> [--page p] [--title t] [--size phone\|tablet\|desktop\|WxH] [--at x,y]\|states <id> <frame> "=Default" "error=Error" …\|mv <old-page> <new-page>\|rm <id> <frame\|page>]` | Canvas tabs in `design/flows/<id>.json`: place pages as frames or stack variations onto an existing frame; `set` changes a frame, `states` sets its state selector, `mv` moves a page file and updates every flow that shows it |
| `init [dir]` | Scaffold the `design/` structure |
| `tokens <sub>` | Search, show, set, remove, build and export tokens |
| `check [dir\|file] [--render] [--fix] [--json]` | Works from any folder of the project; a file limits the report to it. Diagnose configuration, page builds, flow references, previews, tokens and documentation. Each finding has a severity (`error`, `warning`, `info`) and a recovery step; errors and warnings exit 1, `info` (missing browser or agent CLI) does not. `--render` also opens every page and flow state in Chrome and reports runtime errors, empty pages, broken images, sideways scroll and `#state`s that render like the plain page. The viewer shows the results without `--render` under **Check project** |
| `skills [get <name[/topic]>]` | List available skills and their topics, or read one |
| `context [list\|find <words>\|get <id>\|for <path>\|component <name>] [--offset n]` | Discover guidance, read a topic/contract, map dependencies or list component usage and preview paths. `--full` opts into legacy inventories |
| `serve [dir] [--port n]` | Run the viewer in the foreground (it normally starts by itself) |

## Desktop app (Linux AppImage, Windows installer)

Every push to `main` that passes CI publishes a versioned Linux AppImage and its update feed on [GitHub Releases](https://github.com/dsmarcelo/cdesign/releases). The release also includes a Windows installer and update feed when the Windows build succeeds. The workflow adds its run number minus one to the patch version in `package.json`, so reruns reuse the same version. Manual runs on `main` default to draft releases. Pull requests targeting `main` run `bun run typecheck` and `bun test` on Linux (`ubuntu-latest`) and `bun test tests/windows-safety.test.ts` on Windows (`windows-latest`). Pull request runs skip installer packaging and publishing. Pull request runs also advance the workflow run number, so release patch versions can skip numbers.

The app bundles Bun and the cdesign runtime, runs the same single daemon, and keeps it running in the system tray after you close the window, so agents using `cdesign wait` or MCP keep working until you choose **Quit**.

- **Add folder** uses the native folder picker. **Install CLI / Register MCP** (picker page or File menu) writes a `cdesign` launcher to `~/.local/bin` (`cdesign.cmd` on Windows, added to your user PATH) and registers `cdesign mcp` with the agents it finds. The Linux launcher points at the AppImage file and is rewritten on every app start, so moving the AppImage or updating it is safe.
- Startup shows a progress window. If the viewer service cannot start or stops answering, cdesign restarts it and offers **Retry** / **Open logs** when that fails. `daemon.log` (and `daemon.log.1`, the previous run) are in `~/.cdesign` (`%USERPROFILE%\\.cdesign` on Windows); **Help → Open logs folder** opens it.
- Window size, position and the last page are restored from `~/.cdesign/window.json`, kept inside a connected display. A moved or deleted project opens the picker with **Locate…** / **Forget**. Wayland compositors choose the window position themselves, so only the size is restored there.
- Closing the window (including a popup window) never stops work. **Quit** asks first when a turn or export is running on a daemon the app started; a daemon started by the CLI keeps running after the app exits. Logging out or shutting down does not ask.
- `cdesign open` focuses the desktop window on the project; `cdesign open --browser` (or `CDESIGN_BROWSER=1`) uses your system browser.
- Updates come from GitHub Releases. They download in the background and install only from **Restart & Update**, which is refused while an agent turn or website export is running. A failed install keeps the app running and offers a retry. Browsers and CLI installs keep the existing update button.
- The window only loads cdesign's own `localhost` / `<id>.localhost` origins; other links open in your browser.

Development (Electron is a devDependency, so `install.sh` stays light):

```bash
bun install
bun run dev                # plain browser workflow: http://localhost:4747, no Electron
bun run dev:electron       # the Electron shell against the local daemon
bun run smoke:electron     # headless-style smoke test of navigation, popups and IPC (needs a display)
bun run dist:linux         # release/*.AppImage   (dist:win builds the NSIS installer on Windows)
```

## Canvas and flows

The viewer opens on a free canvas. Each tab in the top bar is a flow (`design/flows/<id>.json`); tabs show their full names and scroll sideways (wheel or the chevrons at either end), support pinning/reordering from the tab menu, and double-click renames one. Agents add flows. The project menu at the left of the top bar opens **Components**, **Design tokens**, **Search and commands** (`Ctrl/⌘+K`), **Check project**, switches or adds projects, and holds **Share flow**, **Export website** and the tunnel status with **Copy** and **Details**. A tab's pages are live frames you place anywhere: drag a frame by its label (or its body in Design mode), `Shift`-click or marquee-drag to select multiple frames (align, distribute, duplicate, move to another flow, or undo/redo canvas layout with `Ctrl/⌘+Z` / `Ctrl/⌘+Shift+Z`), and drag the handles on the selected frame to resize it. The **Design / Preview** switch floats at the top of the canvas. The floating bottom toolbar holds the tools (Select, Hand, Comment), a frame size toggle (phone 402×874, tablet 768×1024, desktop 1440×900) that resizes every frame in the tab at once, and **Fit**, which fits the selected frame to the screen (disabled until a frame is selected). The top-right controls hold the zoom percentage menu (`50%`, `100%`, `200%`, Fit all, Fit selection) and the canvas menu (**Add page** and **More options**). A tab with no pages shows neither. Positions and sizes are saved to the flow file.

- **Design** (`D`): as in Figma, hovering outlines the element under the pointer and a click selects it for the agent (its tag and size show under it). **Comment** (`C`) picks an element and adds a draft; drafts use the same comment workflow as full pages. Click a frame's label to select the frame itself (move, resize, `Delete`).
- **Preview** (`P`): every frame is interactive: scroll, click and type as in the real app.
- Open a frame (the expand button on its label, or `Enter` with the frame or one of its elements selected) to show the page by itself with device sizes, split view and the grouped style inspector (Selection, Layout, Dimensions, Spacing, Typography, Appearance, Border and Effects, with explicit/inherited/computed badges, numeric keyboard increments, live preview/reset, coalesced single-step saves, external-edit conflict detection, and Undo/Redo). `Esc`, ← or `M` returns to the canvas.

**Optional page states.** For meaningful variations of one screen (loading, empty results, validation errors or an open dialog), add a `states` field to the frame in `design/flows/<id>.json` after placing it. For example, `"states": {"": "Padrão", "enviando": "Enviando", "erro": "Código incorreto"}`. Use labels in the product language. Include at least two choices and the saved hash from `page`. Keys omit `#` and whitespace, and `""` means no hash. Render each choice from `location.hash` on load. The canvas shows a selector above that frame. On phones, tap the sliders between Play and chat. Shared flow links show a selector at the bottom of the page. Repeated frames share one published page, so use consistent labels for each hash. Update existing links to publish changes. Choosing a state reloads just that preview, and Reset restores the saved URL. Omit `states` on ordinary screens. Keep the selector out of the page source. Use separate frames when side-by-side review matters.

Navigation follows Figma: two-finger trackpad scroll or the mouse wheel pans, pinch or `Ctrl` / `⌘` + scroll zooms around the pointer, `Space`-drag, middle-drag or the Hand tool (`H`) pans, and dragging empty canvas pans too. Use the zoom percentage menu or keyboard shortcuts: `+` / `−` zoom, `0` is 100%, `Shift+1` fits the tab, `Shift+2` fits the selected frame, `[` / `]` steps to parent/child elements, `R` resets a Preview frame to its saved `#state`, `?` opens the shortcut reference, and arrow keys pan. `Delete` removes the selected frame from the tab (the page file stays). The camera is remembered per tab. On a touch screen one finger pans (in Design, or with Hand in Preview) and two fingers pinch-zoom. A touch tablet with no saved camera opens a tab on its first frame. Phones (700px wide or less) have no canvas and no top bars: a flow opens its first screen full-screen above a black bottom bar with the menu (the flow's screens, the other flows, Components, projects, tools, tunnel and the preview theme), the Select/Play switch, and the chat, which opens as a full-width sheet with a close button beside the composer. Every text field uses 16px on touch screens so iOS does not zoom in on focus.

A frame's `page` may carry a URL state (`nova-venda.tsx#venda/cliente`) so a dialog or sheet is shown open on its page. Flow files in the older `steps`/`links` format still open: their screens become frames and arrows, decisions and wireframes are ignored.

### Components space (React projects)

**Components** in the project menu (`#components`) shows every component under `design/components/` and `design/features/` on one flat sheet, grouped by folder, with search, filter controls, density toggles, temporary interactive prop editing, variant comparison and safe sidecar saving. Each preview (the inline `Preview` export or the `.preview.tsx` sidecar) is a live frame that starts at its content's size; drag its right, bottom or corner handle to resize it (the size is remembered per component in this browser, and **Reset** in the Inspector returns to the automatic size). A component without a preview shows **No preview** with **Add one with Chat**, which fills in the chat draft for you to send. The floating controls at the top right narrow the sheet: the folder menu shows one folder and its subfolders, and **Unused** (with its count) keeps only the components that no page in `design/pages/` or `design/prototype/` uses, directly or through another component.

**Design tokens** in the project menu (or via the inspector's **Tokens** links and command palette) opens a searchable visual token browser with incremental loading, light/dark color swatches, type specimens, size samples, validation warnings, static usage scanning (flagging dynamic references as potentially incomplete), and preview-before-confirm edits with conflict detection.

**Select** (the default) picks for the chat: click a component's name for the whole component, click inside a preview for that element, hold `Ctrl` / `⌘` for its parent, and `Shift`-click to add up to 20 components and elements. Each pick is a chip in the composer, removable one by one or with **Clear all**, and Send attaches them all; `cdesign page` lists them too. **Preview** makes the previews interactive. The left sidebar keeps Chat and Files; the button next to the theme toggle shows or hides the **Inspector** (contract, props, frame size, the pages that use the component, **Open in viewer**). Comments and style edits stay in the full-page viewer (**Open in viewer**). File edits reload the previews in place without resetting sizes.

### Guided design review

Open **Chat** in the corner of a flow. The review actions are suggestion buttons after the last chat message. **Review this flow** captures each frame at its saved size, state and theme. **Review selection** limits the findings to your picks. Hold Ctrl/Command to pick the parent of the element under the pointer. Shift-click adds to the canvas selection (Ctrl/Command-click also adds frames from their labels). A frame selection covers the elements inside it. For one standalone preview, use **Review this page**. Press Esc, or × on the selected element chip in the composer, to clear picks. When the selection offers actions (for example **Duplicate and improve**), the top two show as suggestions and **More…** lists the rest.

Reviews are saved in `.cdesign/reviews/`, so closing the app keeps them, with their findings and decisions (the 20 most recent). A review that was still running when cdesign stopped comes back as interrupted; run it again.

Every frame is reviewed at its own size and at mobile (390px), tablet (768px) and desktop (1280px), and every generated copy must be responsive: it is rendered and checked at all of those widths, and one that adds sideways scrolling at any of them fails. Use **Previous** and **Next** to move through findings and focus each referenced element or frame. Every finding gets a preview: supported style and text changes are simulated in place, and every other finding (structural, task flow, or a style the page cannot simulate) gets a generated copy automatically. Generated copies run in the background, up to four suggestions per agent turn and one turn per project at a time. The agent works read-only and without tools. It sees the files that matter for each suggestion (the page, the reviewed elements' sources, then the page's direct imports and smaller files while they fit) and returns exact find-and-replace edits, so large pages still get previews; large copies get their own agent turn. cdesign applies the edits only to files inside that copy's own variant folder, renders it in its isolated capture browser and checks that it renders and visibly differs (with one repair attempt). That render may read only this copy and the files the original render used, plus cdesign's React and Tailwind runtime; stylesheet plugins, configs and imports, and bundler macros are refused, and each render stops after 60 seconds. The copy is deleted afterwards and never joins a board or stack. What remains is the live preview: exactly the responses the verified renders received, replayed under `.cdesign/review-previews/` on an origin of its own (`rp-<key>.<project>.localhost`), sandboxed with no network access, so it can reach neither the viewer nor the project API. It is real code, so it adapts to any frame or window size and shows on every frame of that page. Tunnel visitors, who cannot reach that origin, see a screenshot instead. **Copy implementation prompt** points the agent at the previewed code. Your design files stay unchanged until you apply. The **Preview / Original** switch shows the suggestion or the untouched original and stays on your choice (click, tap, or Tab and Enter); holding O peeks at the original. A failed preview shows a short reason (for example, no edits, could not render, or looks the same) with **Retry preview** (up to three attempts per suggestion revision); a page whose main file and reviewed sources exceed 200k characters says so and offers no retry; other suggestions in the same batch keep their screenshots. Dismissed suggestions are not previewed; resetting one queues its preview again. Feedback on a finding queues a new preview for its revised suggestion. Enter accepts a finding, R (or D) rejects it and S skips to the next undecided one. **End review** closes the review. **Apply to prototype** writes accepted style changes after checking the reviewed sources. Shared source changes require confirmation. **Copy implementation prompt** includes accepted decisions and identifies which have been applied.

**Review your notes.** When a flow or page has draft comments on it, Chat offers **Turn your N notes into a review?** (up to 20 notes; **Not now** hides the offer until the notes change). Only draft comments are used, and while the review is open they are not also sent to the chat or to `cdesign wait`. A note closes when every suggestion for it has been applied or rejected: applied ones once **Apply to prototype** succeeds, rejected ones at **End review**. Skipped, failed, edited or unaddressed notes stay open. Handing accepted changes to the agent (**Implement** or the copied prompt) asks it to run `cdesign resolve` for those notes.

**Versions.** In a review, choose 1 to 10 with − / + (default 3), optionally type a direction, and press **Versions**. The current proposal stays as **Original**; selecting a number previews it, **Use this version** (or **Accept**) makes it the proposal. Generating versions changes neither your design nor your decisions. A failed version has its own **Retry**.

Type an optional design brief into Chat before choosing a review or generation action. For example, type “Make it easier to reorder on a phone” and click **Review selection**. Reviews distinguish visual details, structural changes and task flow issues. On a standalone page, generated previews are shown over the page while you step through findings.

Open **Design options** under the selection actions to choose how far to explore.

- **Duplicate and improve** generates one working copy per selected screen. Each copy joins the original in a stack at the same board position. New iterations append to that stack. Choose **Polish** to preserve layout, **Improve** (default) to reconsider hierarchy and usability, or **Reimagine** to rethink the task flow.
- **5 takes** adds five alternatives to the original frame’s stack. Choose **Visual** for composition and art direction, **UX** for task paths, or **Mixed** (default) for both. Describe specific directions in the composer.

Chat shows each plan and its rationale. The agent works sequentially inside copies under `design/prototype/variants/`. Planning and comparison use separate read-only turns with screenshots. Each batch uses a planning turn, an editing turn and a critique. A failed comparison can add one repair and a final critique. These turns use the selected provider and count toward its usage. The editor has the normal chat permissions. Its folder restriction is a prompt instruction. Source checks block publication when tracked originals change.

Chromium checks the frame size and an alternate width (390 or 1280 pixels). Checks include overflow, broken images, clipped or obscured controls, runtime errors and visible actions. These are heuristics. Test interactions manually before promoting. Completed edits remain available with a warning if comparison fails or visual issues persist after one repair. Interrupted runs, unchanged copies and unsafe publication attempts stay staged. Chat records the outcome and recovery paths across follow-ups. Retry starts from fresh copies and preserves earlier work.

Open the stack to browse all pages and hold **Original** (`O`) to compare. From the stack viewer you can **Discard stack** (deletes all generated variants and keeps only the original frame), **Add to board** (places the selected variant as its own frame so you can keep multiple variants on the canvas), **Replace original** (copies the selected variant's modified files onto the original in `design/`, collapses the stack, and deletes the unused variants), or **Iterate** (creates a new copy, optionally combining it with another take). On phones, a page in a stack shows a stack button in the bottom bar. It opens a sheet that switches designs and has the same actions. Swipe the button left or right to switch without the sheet, or hold it to see the original.

A take or duplicate frame has a **Discard** button (or press Delete) that removes the frame and deletes its variant folder. Removing a variant from all boards (or deleting the board tab) automatically deletes its unreferenced variant folder so unused files are not left behind. **Make this change in other frames** shows compatible call sites for confirmation. Frames and variants remain freely positioned. If a drag or resize would cause an overlap, it stops at the last legal placement.

MCP exposes `inspect_frame`, `compare_frames`, `validate_frame`, `preview_variant`, `inspect_component` and `design_context`. Inspection runs with the same local resource restrictions as review.

For offline evaluation, `bun scripts/design-eval.ts` creates a temporary project with ordering, sales pipeline and booking tasks. Run both workflows with the same model, brief and frame size. Save matching WebP captures or sheets as `baseline/{order,pipeline,booking}.webp` and `candidate/{order,pipeline,booking}.webp` under the printed directory. Run `bun scripts/design-eval.ts <directory>` to generate a randomized blind comparison, ratings CSV and separate answer key. Record preference, task completion, diversity, failures, elapsed seconds and provider cost. The script makes no model calls.

Review uses the installed agent selected in Chat and shares its project turn limit. Chromium captures can read same-origin project resources such as images, styles, fonts, scripts, and fixtures. Apply requires a fresh review when the captured inputs change. The viewer reports resources it cannot verify, such as bundles that read outside the project and the installed cdesign runtime, and keeps the review available during the same daemon run.

## React or HTML mode

New projects default to **React with Tailwind CSS**. First-time terminal setup offers React/HTML and Tailwind/plain CSS choices. Noninteractive setup uses the defaults; MCP `open` accepts `mode` and `tailwind` options.

In the viewer (browser or desktop), **Add folder…** shows the selected folder and what it contains. An existing design is opened with its own configuration; an empty folder gets React or HTML, with or without Tailwind, and nothing is written until you choose **Create project**. A project without pages offers **Create a first page** on the canvas. Folders that were moved or deleted stay listed with **Locate…** and **Forget**.

```bash
cdesign init --mode react --tailwind     # default
cdesign open --mode react --no-tailwind  # React with plain CSS
cdesign init --mode html --no-tailwind   # HTML fragments
```

Choices persist in `design/cdesign.json` (`version: 1`, `mode: "react" | "html"`, `tailwind: boolean`). Reopening preserves them. Existing unconfigured HTML projects retain HTML mode. Explicit flags update settings without converting or deleting source.

React mode supports **TSX only**. Pages in `design/pages/` and experiments in `design/prototype/` must default-export a component. Reusable components live under `design/components/` and `design/features/` and can use named or default exports. Add a named `Preview` export in the same component file: opening that file in cdesign renders the examples, while normal imports still use the reusable component. Imports, typed props, hooks, CSS and local asset imports work. React is bundled by cdesign rather than installed into the host application. Host dependencies must be browser-compatible; framework server features are outside the preview runtime.

```tsx
// design/pages/Home.tsx
import { useState } from "react";
export default function Home() {
  const [count, setCount] = useState(0);
  return <button className="rounded-md p-4" onClick={() => setCount(count + 1)}>
    Clicked {count} times
  </button>;
}
```

```tsx
// design/components/ui/Button.tsx
/** Purpose: Button with explicit example states. */
interface ButtonProps { children: React.ReactNode; disabled?: boolean }

export function Button({ children, disabled }: ButtonProps) {
  return <button disabled={disabled}>{children}</button>;
}

export function Preview() {
  return <div className="flex gap-4 p-8">
    <Button>Save</Button>
    <Button disabled>Disabled</Button>
  </div>;
}
```

`Preview` is an ordinary React component: use hooks, wrappers and providers for realistic examples. It is not a separate reusable component in cdesign's inventory. A separate `previews/Name.preview.tsx` with a default export remains supported for larger showcases or heavy preview-only dependencies. When opening a component, cdesign prefers its inline `Preview`, falls back to its sidecar, or shows a helpful empty state; it never guesses required props. Sidecars remain directly openable. Pages keep using their default export, even if they also export `Preview`. `cdesign context` and `check` recognize either preview format, and selection/comments preserve implementation and preview call-site locations. Same-file imports are part of the component module, so use a sidecar when preview-only dependencies should stay separate.

In Tailwind mode, `design/tailwind.css` is the editable root entry: put tokens in `@theme`, theme overrides and shared rules here. Use utilities and complete variant maps in component TSX; do not create paired component CSS files. Run `cdesign init` once to migrate legacy JSON tokens without overwriting an existing stylesheet. Token search/show reads the stylesheet; edit it directly. Plain CSS mode uses `design/styles.css` and generated `design/tokens.css`. Tailwind utilities (including exported semantic tokens) compile locally when enabled; no CDN or host Tailwind installation is required. Use complete utility names in source. With Tailwind disabled, author ordinary CSS. React component contracts use leading JSDoc and `NameProps` types; context maps direct local imports. JSX annotations are generated from original source locations. Build/runtime errors appear in the preview.

### Convert existing designs

Read `cdesign skills get cdesign-convert` to convert HTML → React TSX or React TSX → HTML. The agent preserves components, assets, tokens, supported behavior and previews, verifies matching screenshots and interactions, and reports unsupported adaptations. Partial conversion leaves the active mode unchanged; whole-project conversion switches it after verification. Original files are retained unless removal is authorized.

`open` scaffolds `design/` if it does not exist yet.

Comment flow: `draft` (in the viewer) → `sent` (Send in the chat, or `queued` → `sent` through `wait`/`review`) → `done` (`cdesign resolve`). The agent is never interrupted: it reads the batch when you tell it to.

## MCP (agents know cdesign without per-project setup)

Register the MCP server once, user-wide, and any agent that starts in any project knows what cdesign is and calls `open` when you mention it (the server's instructions are loaded into the agent). `open` scaffolds `design/` if needed, starts the viewer and returns compact retrieval directions.

`install.sh` does this for you; to redo it, run `cdesign install-mcp`. For other agents, use the command `bun <install dir>/src/cli.ts mcp` in their MCP config. Tools: `open`, `context` (list/find/get/for, with query and offset), `page`, `screenshot` (returns the image directly), `act` (clicks and types on a page, then returns the image), `review`, `resolve`, and `run` (any other command, such as `tokens search`; `run "shot …"` also returns the image). A command that fails is returned as a tool error. The server uses the working directory the agent was started in as the project.

## One viewer for all projects

Choose **Full page** in the viewer toolbar to open the current preview at its `/p/design/…` URL. Refresh the browser to pick up edits. Use the small bottom-left button to return to the same preview in cdesign.

A single background process serves every project (default port 4747, localhost only; its address is kept in `~/.cdesign/daemon.json`). Each project has its own address, `http://<project>.localhost:4747/`, and the header has a project switcher (add a folder, close a project). Agents address their own project from the folder they run in, so several agents on several projects do not mix. The process stops by itself after 2 minutes with no viewer tab open and no agent running `cdesign wait` (`CDESIGN_IDLE_SECONDS` changes this), so nothing is left behind; the next `cdesign open` starts it again.

## Project structure (HTML mode)

```
design/
  design-system.md        short entry point: identity, essentials, authority and links
  foundations/            optional focused guidance (color, typography, interaction)
  patterns/               optional guidance (forms, page shells, feedback)
  tailwind.css            Tailwind entry, editable tokens and themes (Tailwind mode)
  tokens.json             plain CSS token source (plain CSS mode)
  tokens.css              generated from tokens.json
  _head.html              injected into every page's <head> (tokens, fonts, Tailwind)
  pages/                  real app screens, one per .html file
  components/
    ui/                   primitives: button.html, input.html, ...
      previews/           button.preview.html, input.preview.html, ...
    shared/               cross-feature: data-table.html, search-bar.html, ...
    layout/               sidebar.html, header.html, page-shell.html, ...
                          (related files get their own folder: sidebar/sidebar.html, sidebar/sidebar-link.html)
  features/
    contracts/            feature-specific: contract-table.html, contract-form.html, ...
      previews/           contract-table.preview.html, ...
    customers/            customer-card.html, customer-filters.html, ...
  prototype/              work in progress; moved to components/ or pages/ once done
```

Group pages by feature or screen type under `design/pages/`, describe user flows in `design/flows/<id>.json`, give other experiments a folder under `design/prototype/`, and group components by family under `design/components/` or by feature under `design/features/`. Use short, descriptive names and reuse existing groups. The Files tab lists preview entries inside `design/`, including nested folders.

Every folder keeps its previews in its own `previews/` subfolder. Prototypes start in `prototype/`; when one is done, the agent asks whether to move it to `components/`, `features/` or `pages/`. Moved files stay editable.

Update canonical guidance when shared rules or contracts change; local copy and composition edits need no overview update. Short component contracts live in leading HTML comments (or JSDoc for React TSX). Add longer family guidance only when needed. `cdesign check` accepts documentation across maintained design Markdown and component headers, and checks relative guidance file links (not heading anchors). It checks structure, not semantic agreement or rendered quality.

## Targeted context

```bash
cdesign context                                  # document and component directory
cdesign context get 'design-system#overview'      # identity and essential constraints
cdesign context find form validation              # search maintained guidance and contracts
cdesign context get 'design-system#form-controls' # one section of an existing large file
cdesign context get component/button              # header, props/defaults, slots, source/preview paths
cdesign context for design/pages/home.html        # direct dependencies, without expanding source
```

The MCP `context` tool accepts the same operations as `action`, plus `query` and `offset`. IDs come from discovery results; heading IDs work with existing monolithic files without migration. Quoted IDs preserve `#` in shells. Lists return 20 entries at a time; reads return up to 6,000 characters. Follow the printed continuation command to retrieve more (offsets count entries for lists and characters for reads).

Keep identity, universal constraints and source authority before the first `##` in `design-system.md`; this is the `#overview` topic. Put substantial rules into focused Markdown files when useful and link them from the entry point. Keep related rules together. Component header comments describe the API; optional nearby Markdown explains longer family decisions. Token values remain in `tokens.json`, queried through `tokens` commands.

Discovery excludes imported `reference/`, `references/`, `exported-ds/`, vendor files and previews. Record preferred examples, supported alternatives, experiments and reference freshness in maintained guidance outside those folders. The target map lists direct dependencies and nearby documents, not inferred semantic relevance: search for task-specific patterns as needed.

`cdesign context --full` and `cdesign open --full` explicitly request the old large output. Neither compact startup nor ordinary retrieval dumps whole pages, all skills or token catalogs. Reopening prints the compact directions again; no hidden session cache suppresses necessary context.

## Tokens

For plain CSS and legacy projects, `design/tokens.json` holds the tokens in the Claude Design shape: color (light and dark), type, spacing, radius, size, shadow, fontSize, duration and easing, each with a `usage` note. Drop a file extracted from Claude Design in as is.

Agents query token names, values and usage as needed; `open` does not print the token catalog:

```bash
cdesign tokens search danger border      # names, values and usage of matching tokens
cdesign tokens show size size-row        # one section, optionally by name prefix
cdesign tokens set color/accent-hover --light "#1d4ed8" --dark "#60a5fa" --usage "Hovered primary button"
cdesign tokens rm color/accent-hover
cdesign tokens build                     # regenerate design/tokens.css (set/rm already do it)
```

`design/tokens.css` is generated: light values, dark values through `prefers-color-scheme` and `[data-theme="dark"]`, and `.type-<style>` classes. `cdesign check` flags tokens without a usage, a stale `tokens.css`, and hardcoded colors or px sizes in prototypes.

### Export for the real project

A build agent should never parse `tokens.json`. Export it once into the project:

```bash
cdesign tokens export tailwind -o src/styles/tokens.tailwind.css   # Tailwind v4 (CSS-first)
cdesign tokens export css -o src/styles/tokens.css                 # plain CSS variables
```

- **Tailwind v4** (tested with 4.3): import it after `@import "tailwindcss";`. It defines an `@theme static` block and a `dark:` variant based on `data-theme`, so these utilities work: `bg-background-primary`, `text-foreground-secondary`, `rounded-md`, `shadow-sm`, `ease-standard`, `font-sans`, `text-14`, `h-touch`, plus `type-page-title` for full text styles (`@utility`). The 4px grid is Tailwind's default spacing unit, so `space-16` is `p-4`. Durations are variables: `duration-(--duration-fast)`.
- **Plain CSS:** `:root` variables (`--color-*`, `--radius-md`, `--space-8`, `--duration-fast`, …), dark values via `prefers-color-scheme` and `[data-theme="dark"]`, and `.type-<style>` classes.

## Light and dark

**Ctrl+K** (**⌘K**), or **Search and commands** in the project menu, searches flows, frames (with their flow, path and `#state`), pages, React components, projects and commands; unavailable commands say why. **?** lists every keyboard shortcut. Right-click a flow tab (or press **Shift+F10** on it) to rename, pin, move or delete it, and use the arrow keys to move between tabs. Pins and tab order are saved in the browser, not in `design/flows`.

The viewer header has a Light/Dark button, and a button at the left end (or **Ctrl+B**) hides or shows the sidebar; the choice is remembered. It sets `data-theme` on the previewed page (remembered across reloads, and it starts from your system theme), so the dark values from `tokens.json` can be reviewed in place.

## Components (HTML mode)

Components are plain HTML fragments under `components/` or `features/`, resolved by filename (unique across folders) and used as `<c-name>` tags. Each has a `previews/<name>.preview.html` in a `previews/` folder beside it showing all variants, sizes and states; `cdesign check` warns when it is missing (`cdesign check --fix` moves old side-by-side previews into `previews/`).

```html
<!-- components/card.html -->
<div class="card"><h3>{{title}}</h3><slot></slot></div>

<!-- pages/home.html -->
<c-card title="Coffee">
  <c-button variant="primary">Buy</c-button>
</c-card>
```

- Props are `{{name}}` or `{{name|default}}`. `<slot>` receives the children, and `<slot name="x">` is filled by `<div slot="x">`. An extra `class` on the tag is appended to the component's root element.
- Editing a component updates every page that uses it. There is no state or logic.
- A comment on an element inside a component reports the component file and every page and line that uses it.
- A component's `<style>` block is hoisted into `<head>` once, however many instances are on the page.
- Pages with `<c-*>` tags only render through the viewer.

## Skills

`cdesign skills` lists bundled skills without loading their bodies:

- `cdesign skills get cdesign`: the working loop, screenshots, checks and comments. Its topics hold the detail: `cdesign/react`, `cdesign/html`, `cdesign/tailwind`, `cdesign/flows` and `cdesign/generation`.
- `cdesign skills get cdesign-system`: establish source authority and maintain focused guidance/contracts.
- `cdesign skills get cdesign-review`: review alignment, responsive behavior, accessibility and preview coverage.
- `cdesign skills get cdesign-convert`: convert between HTML and React.
- `cdesign skills get impeccable`: design craft, with topics such as `impeccable/polish`.

These teach workflows, not an app-specific visual style. Nothing is installed per project.

**Skills in every chat.** The cdesign checkout is also a Claude Code plugin (`.claude-plugin/plugin.json`), and every folder under `skills/` is loaded in every cdesign Chat, in any project, alongside the user's own skills and the project's skills. Claude gets `--plugin-dir <cdesign>`, so the skills appear as `cdesign:<name>` under `/`; Codex gets the folder through `skills/extraRoots/set` (older Codex versions without that call keep only the user's and the project's skills). To ship another skill, add `skills/<name>/SKILL.md` with `name` and `description` frontmatter. Review turns load no skills. Nothing is written to `~/.claude`, `~/.codex` or the project. A packaged app whose files are not on disk as-is (for example inside an Electron `app.asar`) sets `CDESIGN_RESOURCES` to an absolute folder holding unpacked `skills/` and `.claude-plugin/`; `cdesign skills` and Chat then read from there.

## Chat with a local agent

On a standalone page the desktop left sidebar shows **Chat**; the file tree button next to the project selector (standalone pages only) swaps it for the filterable file tree while it is on. Drag the sidebar's right edge to resize it, and use the header button or **Ctrl+B** to collapse it. The chat panel starts with the conversation menu, **New** and the resume-command button. In Chat, pick an installed agent, type a message and press Enter: the reply streams in, and **Stop** ends the turn while keeping what the agent already said. The agent runs in the exact project folder, so its edits reach the preview through the usual live reload.

- **Codex and Claude.** The selector lists both with their real state (ready, not installed, not logged in, update needed); discovery runs only `--version` and the login-status command, never a model turn. A conversation keeps its agent for good; choose **New** to start one with the other agent. A provider's session is never reused by another provider.
  - **Codex** runs `codex app-server` over stdio JSON-RPC with your existing `codex login`. Tested with codex-cli 0.169.0, which is also the minimum (`thread/start`, `turn/start` with per-turn `approvalPolicy`/`sandboxPolicy`, `turn/interrupt`, command and file-change approval requests).
  - **Claude** runs your installed `claude` CLI in bidirectional stream-json mode (`claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio --allow-dangerously-skip-permissions`) with your existing Claude login; no SDK and no API key are used. Tested with Claude Code 2.1.326, also the minimum. `--permission-prompt-tool stdio` is required: without it the CLI silently denies anything that needs approval. If the process dies, the next turn restarts it with `--resume <session id>` to keep the context (Codex continues with `thread/resume`).
  - Verified live against both CLIs in a throwaway project: streamed replies, a follow-up that remembered the earlier turn, and Stop.
- **Model and reasoning effort.** Two selectors under the agent choose what the *next* turn uses; each saved chat keeps its own choice (reopening restores it; a new chat starts with Claude on `opus` at `medium` effort, or on the first ready agent's defaults when Claude is not ready or does not list them). They are disabled while a turn runs, and the server rejects a change then, or an unsupported value, with the reason instead of ignoring it. Lists come from the installed agent and are never invented:
  - **Codex**: the models and per-model reasoning efforts that `codex app-server` reports (`model/list`), sent as `model`/`effort` on `turn/start`. Hidden models are left out. If the list cannot be read, only "Default" is offered and the reason is shown.
  - **Claude**: Claude Code has no model-listing command, so the supported set is what `claude --help` documents (model aliases such as `opus`/`sonnet`, effort levels `low`…`max`); the pane says so. They are passed as `--model`/`--effort`, so changing them resumes the same saved session in a new process. Claude itself reports an alias/effort pairing it does not accept when the turn starts. If the help text cannot be read, only "Default" is offered.
  - Checked live (codex-cli 0.169.0, Claude Code 2.1.326): Codex listed its real models and efforts, and a turn with a non-default model and effort (`gpt-5.6-luna`, `low`) completed; Claude completed a turn with `--model sonnet --effort low`. Not checked live: switching a Codex chat back to "Default" after a non-default model resumes its thread, and Codex may keep the thread's last model.
- **Access mode.** Chats always run in **Full access**; there is no selector. Codex runs with `approvalPolicy: never` and the `dangerFullAccess` sandbox, Claude with `bypassPermissions`. The agent can read, write and run commands in the project without asking; provider or managed restrictions still apply, and if Claude refuses the switch the turn fails with that reason. Every turn is sent as Full access, so a chat saved earlier in Normal mode switches on its next turn. Questions the agent asks the user (for example Claude's AskUserQuestion, Codex's request_user_input) cannot be answered in the pane: they are declined, shown as an "Unsupported agent request" row, and the turn continues or can be stopped. Nothing is ever approved implicitly.
- **History.** Conversations are saved per project in `.cdesign/chats/` (one JSON file each, gitignored, written atomically). Use the conversation menu above the messages to reopen a chat, **New** for another, **Rename**, or **Delete** (click twice). A saved chat keeps its provider session id, the messages you sent and the tool activity, and continues **its own** provider session when you send a follow-up, not the most recent CLI session. If the provider can no longer resume it (session expired or removed), the chat shows "could not be resumed… start a new chat"; nothing is resubmitted. Delete removes only cdesign's saved copy: the agent's own history and your project files are untouched.
- **Continue in the agent's terminal.** The same conversation also lives in the agent's own history: Claude keeps it at `~/.claude/projects/<project path with / replaced by ->/<session id>.jsonl`, Codex under `~/.codex/sessions/`. The terminal button next to **New** copies the command that reopens it (`cd '<project>' && claude --resume <session id>`, or `codex resume <session id>`); `claude --resume` without an id also lists it in its picker. Claude must be started from the project folder to find it.
- **Slash commands and skills.** Typing `/` at the start of a message lists what the agent accepts (for Claude: its commands plus every user, project and plugin skill, read from `initialize`, which costs no model call); arrows move, Tab or Enter completes, Esc closes. Built-in commands that Claude runs itself (`/compact`, `/clear`, `/context`, `/usage`, `/rename`, `/recap`, `/reload-skills`) are sent exactly as typed, with no design context, and leave attached comments undelivered; their output appears in the chat, with a notice for compaction and for a cleared context. A skill (`/ui-design make it calmer`) is an ordinary message: the command stays first and the design context follows it. `/model`, `/effort`, `/fast` and `/config` are not offered, since the model picker owns those. After `/clear` the chat keeps its history on screen while the agent starts from an empty context.
- **Background operation.** The daemon owns the turn, so closing every viewer tab does not stop it, and it counts as activity: the daemon does not idle out while a turn runs. Reopening the viewer shows the saved snapshot and then only newer updates. One turn runs per project at a time across all chats and tabs; a second submit gets a message naming the working chat (click it to open), while other projects are unaffected. An idle agent process between turns does not keep the daemon alive.
- **Stop and interruption recovery.** **Stop** ends the turn and keeps the partial output; an agent that ignores it is killed. A running chat cannot be deleted until Stop completes. If the daemon exits while a turn is unfinished (crash, `kill`, reboot, or the automatic restart after you edit cdesign's own source), the chat reopens as **Interrupted** with the partial output kept; stale approvals are discarded. Use **Retry run** to explicitly submit the original message again, or send a follow-up to continue the saved session. **Retry opening** only reloads chat history. Unfinished designs stay in their isolated folders. See the generation notice for recovery paths. Stop waits for the provider to exit and terminates tools in its process group on Linux and macOS. On Windows it waits for the provider’s Windows Job Object to have no remaining processes, even after the provider exits. Programs that detach themselves or work running on external services can outlive a provider. Other edits made by the agent in the project remain on disk. If the daemon exits before confirming cancellation, unfinished five-takes output stays staged and Retry is disabled for that run. A graceful daemon shutdown stops the managed agent processes first. Chat is not available on small screens.
- **Messages.** Your messages are plain text. Agent replies render paragraphs, bullet and numbered lists, `inline code`, **bold**, fenced code blocks (scrollable) and links. Rendering builds DOM text nodes (never HTML), so markup in a reply or prompt is shown literally and cannot run, including while a reply is still streaming; only `http(s)` and `mailto` links are clickable (they open in a new tab with `noopener`), and `javascript:`/`data:` links stay plain text. The transcript shows user messages and agent replies.
- **Status.** A line under the selectors says where the chat stands: *New chat*, *Starting the agent*, *Working*, *Waiting for your approval*, *Done*, *Stopped* (you pressed Stop), *Interrupted* (the daemon restarted), *Failed* (the note below carries the error), or *Working in another chat* (the conversation menu marks the busy chat with ●, and clicking the note opens it). Send is disabled for blank prompts. The view follows new output only while you are at the bottom; if you scrolled up to read, it stays put and a **↓ Latest** button appears. Controls are labeled and keyboard-reachable.
- **Design context.** Inside the composer, above the input (which grows from one to three lines, then scrolls), **chips** show what the next message carries: the **selected element** (blue, e.g. `button · Nova venda`; file plus its stable `data-cd-id` are sent) and the **draft comments** (purple, "N comments"). They show only when there is a selection or a draft comment. The page open in this tab is sent too, without a chip. All of it follows the current viewer tab and project, so another tab's selection is never sent. **×** on the element chip clears the selection. A selection whose element no longer exists turns red and is not sent until you pick something current. Sending snapshots the chips: the agent gets your text plus a compact block with the file, element id and the element's source snippet (not whole files; `cdesign context for <file>` is named for guidance), the saved message records what was attached, and later navigation does not change it. The server re-validates every reference against the project (paths outside it, missing files and stale ids are refused with the reason and start no turn).
- **Comments in chat.** Saving a comment does not start a turn. Every undelivered comment (including ones from the shared viewer) is counted in the composer's comments chip. **Apply** in a comment box saves that comment and sends it alone as a new turn ("Apply this comment: …", with the same file, element id, selector and snippet context); if the agent is busy or not ready, the comment stays saved and the pane says so. **Send** delivers all of them, with or without a typed message, along with each comment's file, element id and source snippet and a guide: apply every comment, then run `cdesign resolve <ids>` to mark them done. Delivered comments are marked `sent`, and `cdesign resolve` marks them done.
- Checked live in a throwaway project with page and element context (codex-cli 0.169.0, Claude Code 2.1.326): each agent was asked to change the selected heading, edited only that element, and a follow-up in the same saved conversation answered from the earlier turn.
- **Images.** Paste an image into the composer, drop it on the composer, or use the paperclip button: up to 8 PNG, JPEG, GIF or WebP images per message (5 MB each, 20 MB together, within Claude's image limits), sendable with or without text. Each is uploaded when attached, checked by its bytes (not its file name or type header) and stored in `.cdesign/chat-images/`; Codex receives it as a local image input and Claude as an image content block. Sent images show as thumbnails in the message. Deleting a chat deletes its images, and uploads no message uses are pruned after a day. Images cannot be attached to a command the agent runs itself (`/compact`).

- Chat also works through the tunnel (e.g. from a phone). The tunnel has no login, so anyone with the link can use the chat and run the agent on your machine (Full access) while it runs. Design review (Review this flow, Duplicate and improve, 5 takes) works there too; publishing and sharing stay local-only. `cdesign wait` / `review` for external agents are unchanged.

## Data

Comments are stored in `<project>/.cdesign/comments.json`. `.cdesign/` holds only local state (comments, screenshots, agent status); cdesign puts a `.gitignore` containing `*` inside it automatically, so nothing there is committed and you don't need to edit your own `.gitignore`.

Tailwind tokens retain their meaning as CSS comments immediately preceding declarations; typography utilities use a preceding comment on `@utility type-*`. For example, `/* Raised surfaces: inputs and sidebar. Pair with foreground-primary. */ --color-background-secondary: #fff;`. `cdesign tokens search|show` includes these notes and searches their text. Theme overrides inherit the base note. `cdesign check` warns about undocumented color tokens and typography utilities. JSON migration preserves usage notes; verify values, themes, descriptions and typography before removing old files. Existing stylesheets are preserved and need manual reconciliation if migrated with an older cdesign version.

## Share a flow

**Share flow** in the project menu opens a small dialog for the flow (canvas tab) that is open: **Create link for this flow** publishes every `design/pages/` page placed in that flow (each frame's page without its `#state`, starting at the first frame) to the shared Vercel project at an unguessable, unindexed address (`/s-<random>/`) and shows a spinner until the link is ready, then selects and copies it. **Update** on a listed flow link republishes the flow's latest title and pages to the same address (single-screen links made by older versions have no **Update**). Links between the flow's pages work; links to pages outside the flow do nothing. Every link you made for the project is listed there with **Copy**, **Open** and **Delete** (click twice to confirm). Deleting redeploys without that flow, so it goes offline.

A shared flow is restricted to itself: links between the flow's pages and in-page `#anchors` work, while links to other pages, external links, form submits and `window.open` are blocked. It is marked `noindex` (the origin also serves `robots.txt` disallowing all). Anyone with the link can still view it until you delete it. It uses the same one-time Vercel setup as publishing and is only available in the local viewer.

## Export and publish a website

Use **Export website** in the viewer toolbar to choose a website name, the pages to include, and a starting page. **Export & preview** builds a standalone website and opens a local preview link. **Publish website** uploads it to the configured shared Vercel project; subsequent updates retain the same address.

```bash
cdesign export --name mapvendas --start design/pages/vendas.tsx --preview
cdesign publish --name mapvendas
# From another directory:
cdesign export /path/to/project --name example --start design/pages/home.html
```

Before you confirm, the dialog states how many pages are included and which one opens first, and lists what would stop the export or publication (missing assets, unlisted pages, a taken name, incomplete Vercel setup) with a fix for each. Flow layouts and repeated states are not exported: each page appears once. For a published website it shows the address, the last update and whether local pages have changed since. Updating replaces the site at the same address, and pages you leave out go offline; a failed update keeps the previous publication. cdesign cannot delete a published website.

HTML pages are expanded into standalone HTML. React pages are bundled with their browser interactions, shared components, CSS and assets. Pages are discovered under `design/pages/`; `--pages file,file` selects a subset. `design/prototype/`, previews, the viewer and comment tooling are excluded. A dependency on an excluded folder fails the export. Exports are written to `.cdesign/export/`; `--out` accepts another directory outside the source tree. `--preview --port 5000` serves the generated files locally. Website choices persist in `design/cdesign.json`.

The starting page is served at `/<name>/`; other pages retain their path below `pages/`, without the source extension, e.g. `/mapvendas/vendas-lista/`. Existing `location.href`, `location.assign`, `location.replace` and `/p/design/pages/...` navigation are adapted during compilation. Root-relative asset URLs, HTML page links and static JSX asset attributes are rewritten. Dynamic asset URLs and framework-specific routers may need to be made aware of the website prefix. Exports support browser code; backend endpoints are not deployed.

### One-time Vercel setup

Install the Vercel CLI, then link a **dedicated shared project** in a local publisher directory:

```bash
mkdir -p ~/.cdesign/publisher
cd ~/.cdesign/publisher
vercel login
vercel link
cdesign publish setup --project-dir ~/.cdesign/publisher --origin https://cdesign-ds.vercel.app
```

Choose or create the shared project during `vercel link`, and use its actual assigned production domain in `--origin` (`cdesign-ds.vercel.app` is subject to availability). The CLI's existing login is used; cdesign does not store Vercel tokens in project files. Publishing runs locally and is unavailable through viewer tunnels.

Publishing assembles all saved website artifacts and sends only prebuilt static output to Vercel. The publisher folder keeps the last successful artifacts and deployment URLs, serializes publication across processes, and rejects names already used by another local project. Failed builds or deployments keep the previous saved artifacts. Back up this folder: every publication needs the previous websites to preserve them. This workflow supports one publishing computer; it does not synchronize a registry across machines. To roll back a deployment, use Vercel's deployment dashboard.

The public website contains no cdesign sidebar or comments, requires no running local server, and is viewable by anyone with the link when the Vercel production project is public. All websites share an origin; export runtime `getItem`, `setItem`, and `removeItem` storage calls are namespaced per website. Browser mock data remains local to each recipient; this does not add a shared database.
