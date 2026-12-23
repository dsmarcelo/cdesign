---
name: cdesign
description: Prototype React TSX or HTML interfaces with cdesign components, flows, viewer selections, screenshots, interaction checks and element comments.
---
# Working with cdesign

`design/` holds prototypes, not the real application. Edit only files inside `design/`. Do not run the app's tests, linters, typecheckers, builds or dev servers: cdesign compiles and live-reloads `design/` itself, and `cdesign check` is the check for it.

## The loop

1. **Find the target.** `cdesign open` starts or reuses the viewer and scaffolds a missing `design/`. For "this", "here" or "this page", run `cdesign page` before asking: it returns the open page and the selected element or components. Never ask for a localhost link.
2. **Read only what applies.** `cdesign context get "design-system#overview"` once, then `context find <words>`, `context for <file>` (its components and guidance) and `context get component/<name>` (contract, props, preview). Never read `design/tokens.json`; use `cdesign tokens search <words>`.
3. **Edit.** Fix the shared component so the change applies everywhere it is used. Edit one call site only to remove something from that instance. Use existing tokens and type classes; when something outside the design system is really needed, suggest adding it.
4. **Place new pages.** `cdesign flows add <flow> <page>`, or `flows stack <flow> <frame> <page>` for a variation. A page on no board is easy to lose.
5. **Look at it.** See below. Fix what you see, then check again once.
6. **Close comments** with `cdesign resolve <ids>`.

## Looking and checking

| To see | Run | MCP |
|---|---|---|
| One page at phone, tablet and desktop size | `cdesign shot <page> --responsive` | `screenshot` `responsive` |
| One element | `cdesign shot <page> --selected` or `--selector <css>` | `screenshot` |
| A state such as an open dialog | `cdesign shot "<page>#state"` | `screenshot` |
| Every frame and state of a flow | `cdesign shot --flow <id>` | `screenshot` `flow` |
| Layout findings with their source element | `cdesign shot <page> --inspect --width 390 --height 844` | `validate_frame` |
| Two to eight pages side by side | `cdesign shot --compare <page> <page>` | `compare_frames` |
| Whether an interaction works | `cdesign act <page> click "Buy" fill "E-mail" "a@b.co" expect "Thank you"` | `act` |

`shot` also takes `--theme dark`, and `--full` or `--y <n>` for a page taller than the image.

Finish with `cdesign check --render <page>` for each page you changed, or `cdesign check --render` after changing a shared component. It reports broken sources, crashes, empty pages, sideways scroll and `#state`s the page ignores. Fix `ERROR` and `WARN` lines that your change caused; `INFO` is optional. It does not judge visual quality, so look at the screenshots too.

## Where files go

- `design/pages/<feature>/`: screens. `design/prototype/<name>/`: experiments; ask before promoting one unless the user already said so.
- `design/components/{ui,shared,layout}/`: reusable components. `design/features/<feature>/`: components of one feature.
- `design/flows/<id>.json`: one canvas tab each. Use the `flows` commands instead of editing it.
- `design/cdesign.json`: the mode (`react` or `html`) and whether Tailwind is on. Do not change it to convert files.

Reuse existing folders and components before adding new ones.

## Comments

Comments from the chat arrive in the prompt. An agent outside the viewer runs `cdesign review` when the user says they sent comments, or `cdesign wait` in a background shell to be woken by the next batch; never block on `wait`. Each comment names the source file, `data-cd-id` (line:column) and component chain. Read the source again before editing, because lines shift. Never write `data-cd-*` attributes yourself.

## Read when it applies

- `cdesign skills get cdesign/react`: writing TSX pages, components and previews.
- `cdesign skills get cdesign/html`: projects in HTML mode.
- `cdesign skills get cdesign/tailwind`: tokens, themes and styling with Tailwind on.
- `cdesign skills get cdesign/flows`: boards, stacks, and page states in the URL hash.
- `cdesign skills get cdesign/generation`: only when a prompt assigns you variant folders.
- `cdesign skills get cdesign-system`, `cdesign-review`, `cdesign-convert`: building a design system, reviewing a screen, converting between HTML and React.
- `cdesign skills get impeccable`: design craft for a new screen, a redesign or a polish pass. Its references are topics too, such as `impeccable/polish`.
