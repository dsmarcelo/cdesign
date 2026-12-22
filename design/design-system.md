# Design system

The cdesign viewer redesigned as a cdesign project (React + Tailwind). These prototypes are a design reference for `ui/`; they are not imported by the app.

Identity: a quiet, dark-first tool UI (light theme via `data-theme="light"`) so the user's pages are the brightest thing on screen. Neutral greys, a high-contrast neutral primary action, and colour reserved for meaning: pick blue = element selection, frame green = frame selection, violet = draft comment, amber = working / Full access, green = connected / done, red = error. Every coloured state also carries a text label.

Tokens and type utilities live in `design/tailwind.css` (semantic names only: `bg-surface`, `text-muted`, `type-label`…); query with `cdesign tokens search`. Sizes: 40px top bar, 44px section headers, 320px sidebar, 28px controls (32px in the canvas toolbar), 6px control radius, 10px card radius.

## Components
- `components/ui`: Icon, Button, Segmented, Badge/StatusDot.
- `components/layout`: TopBar (project, flow tabs, agent pill, Share), Sidebar (Chat / Files / Comments).
- `features/chat` ChatPanel, `features/comments` CommentsPanel, `features/files` FileTree, `features/canvas` CanvasBoard, MockScreen, ShareDialog.
- `features/stack` MobileDock, StackSheet, StackTakeMock (phone stack switcher).
Contracts are in each file's leading JSDoc, with an inline `Preview`.

## Pages
- `pages/viewer/current/`: the shipped viewer copied from `ui/` as a baseline (`features/current/CurrentViewer.tsx`). It deliberately keeps the shipped CSS literals, so `cdesign check` warns about hardcoded colours there; don't restyle it, update it when `ui/` changes. `canvas.tsx` (selected, chat, comments, pick, preview, empty), `full-page.tsx` (phone, files, comments).
- `pages/viewer/proposed/`: the redesign. `canvas.tsx` (files, comments, pick, preview, empty, collapsed, share, light), `full-page.tsx` (comments, split), `project-picker.tsx`, `mobile-stack.tsx` (stack, stack/iterate, stack/original, single).
The `viewer` flow puts current (top row) above proposed (bottom row). Hash format: `components/shared/useHashState.ts`.

## Proposed vs current
- Agent status is a labelled pill, not an unlabeled dot; Share is a visible button.
- The composer shows what Send will attach (page, selected element, draft comments) as chips.
- Comments are grouped by lifecycle with one "Send N to agent" action; the Comments tab shows the draft count.
- The canvas toolbar groups tools | zoom (with %) | frame size + add; the selected frame shows Open / Reload / Remove.
- Empty flow offers "Add a page" and "Ask the agent"; empty comments explain the C shortcut.
- A real light theme for the chrome, and a backdrop for the sidebar on mobile.
