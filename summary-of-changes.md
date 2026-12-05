Here's the summary to copy:

---

**Task: bring the viewer UI in line with the updated "current" mockups**

**Reference (the mockups only, not app code):** `design/features/current/CurrentViewer.tsx`, used by `design/pages/viewer/current/canvas.tsx` and `full-page.tsx`. The frames are in the "cdesign viewer" flow (`design/flows/viewer.json`). Open these states to compare: `canvas.tsx`, `#selected`, `#chat`, `#pick`, `#empty`, and `full-page.tsx#phone` / `#files`. Commits: `c265dfa`, `31f5b73`, `3e4fdff`.

**What to change in the app:** `ui/Canvas.tsx` + `ui/canvas.css` (canvas), `ui/Chat.tsx` (chat panel), `ui/overlay.js` (comment box), `ui/index.html` (top bar / shell). Follow [AGENTS.md](http://AGENTS.md) and update [`README.md`](http://README.md) / `skills/*/[SKILL.md](http://SKILL.md)` if any documented behavior changes.

**1. Canvas, top**

- **Design/Preview switch:** it floats centered at the top with no full-width bar behind it. Canvas content can pass underneath, the same as the bottom toolbar. Style: `#111` background, `1px #2e2e2e` border, 12px radius, shadow.
- **Hamburger menu:** a new menu button at the top right of the canvas (36px, same floating style). It opens a dropdown, 240px wide, with:
- **Add page**
- a divider
- **More options** (the old "···" actions)
- **Empty tab:** neither the menu nor the toolbar shows.

**2. Canvas bottom toolbar (keep it floating and centered)**

- **Remove:** the frame size dropdown, the zoom −/+ buttons, the zoom % label, "Add page" and "···".
- **Order:** tools (Select, Hand, Comment) | frame size toggle | Fit.
- **Frame size toggle:** three icon buttons (phone, tablet, desktop) with the selected one highlighted.
- **Sizes:** phone = iPhone 18 · 402×874, tablet = Tablet · 768×1024, desktop = Desktop · 1440×900 (confirmed; these match `FRAME_PRESETS` in `ui/lib.ts`). The Laptop 1280×800 preset is dropped from the toolbar, so remove it from `FRAME_PRESETS` if nothing else uses it.
- The size still applies to every frame in the tab, and each button's tooltip shows its size.
- **Fit:** it's enabled only when a frame is selected and fits the selected frame into the available canvas space. Otherwise it's disabled, greyed out (`#525252`), with the tooltip "Select a frame to fit it to the screen".
- **Zoom:** it stays available through scroll or pinch but isn't shown anywhere.

**3. Chat panel (**`ui/Chat.tsx`**)**

- **Chat only:** remove the Chat / Files / Comments tabs from the panel.
- **Remove:** the top review strip (scope label + "Review this flow" etc.) and the status row ("New chat: nothing sent yet" + "Full access ▾"). Access mode is removed from the UI: chats always run in Full access (decided). Drop the selector (`aria-label="Access mode"` in `ui/Chat.tsx`) and the Normal-mode approval UI, send Full access for every turn, and update the README "Access mode" section to match.
- **Header:** the panel starts with the row "New chat ▾ | + | copy resume command".
- **Suggestions:** they appear as a vertical, left-aligned list of 28px pill buttons after the last message, inside the scrolling message list, so they scroll with the chat. Items: "Review this flow" ("Review this page" on the full-page view), "Duplicate and improve", "More…". When the tab has no pages, show the hint "Add a page to a flow to start reviewing." instead.
- **Composer input:** one line when empty, growing to at most 3 lines, then it scrolls (`field-sizing: content; max-height: 3lh`). The placeholder is shortened to "Ask for a change… (/ for commands)" so it fits on one line.
- **Composer buttons:** Attach, the "Agent Default" label and Send are all 28px tall (Send was 30px).
- **Context chips:** a row above the composer input, shown only when there's a selection or draft comments:
- **Selected element** (blue `#0d99ff` on 15% blue): e.g. `button · Nova venda`, with an × to clear the selection.
- **Draft comments** (purple `#a78bfa` on 15% purple): "N comments".
- **No file name chip.**

**4. Files**

- **Button:** a file tree button (folder icon) just right of the project selector in the top bar, **in the full-page view only**, not on the canvas. It's highlighted while open.
- **Panel:** it opens the file tree (filter input + folder tree) in the left sidebar, replacing the chat while open.

**5. Element comment box (**`ui/overlay.js` `.__cd-pop`**)**

- **Layout:** it keeps the current layout: the `file:line:col · selector` line, then the input, then the buttons. It stays anchored under the picked element.
- **Input:** one line when empty, growing to at most 3 lines, then scrolling, the same as the chat composer.
- **Buttons:**


| **Button**      | **What it does**                                                                   | **Style**                |
| :--------------- | :---------------------------------------------------------------------------------- | :------------------------ |
| Cancel          | closes the box                                                                     | plain text, on the left  |
| Add             | saves the comment to the queue, as now                                             | grey `#404040`           |
| **Apply** (new) | sends this comment to the chat right away with a request for the agent to apply it | white `#fafafa`, primary |


Apply needs real wiring from the overlay to the chat: post the comment and start an agent turn. There's no backend for it yet.

**Apply behavior (decided):** it sends that one comment to the chat as a message, with a prompt asking the agent to solve it (the same context the review flow gives: file, `data-cd-id`, selector, element snippet and the comment text), and starts an agent turn. One message per comment. The comment is also saved (confirmed), so the agent can `cdesign resolve` it as in the normal lifecycle.

**Open questions**

None.

**Verify**

- **Checks:** `bun run typecheck` and `bun test`. The browser tests run only if Chrome is installed.
- **Screenshots:** for each state, compare against the mockup state: `bun src/cli.ts shot 'design/pages/viewer/current/canvas.tsx#<state>'`.