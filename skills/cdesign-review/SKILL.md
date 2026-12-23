---
name: cdesign-review
description: Review cdesign prototypes for design-system alignment, responsive behavior, accessibility and component preview coverage.
---
# Review a cdesign surface

Prototypes in `design/` are NOT the real application. Edit ONLY files inside `design/`, and do NOT run project test suites, linters, typecheckers, builds, or dev servers — cdesign compiles and live-reloads `design/` directly. Focus strictly on reviewing and designing.

Use `cdesign shot <page>#state --inspect --width 390 --height 844` for a fixed-size screenshot and layout findings, each with its source element (`--nodes` with `--json` lists every source tag, which is long). Compare two to eight screens at the same viewport with `cdesign shot --compare <page> <alternative> --width 390 --height 844`. Use `cdesign context component <name>` to locate contracts, previews and uses. MCP equivalents include `inspect_frame`, `compare_frames`, `validate_frame`, `preview_variant`, `inspect_component` and `design_context`.

For isolated generation tasks, work only in the assigned variant folders, including their local component copies. Keep original screens, shared sources outside the copies, flow files and ownership metadata unchanged. Do not run tests, typechecks, linters, builds, dev servers, or manual screenshot checks during generation — cdesign renders, visually compares, and automatically appends completed designs to the source frame's stack on the board as soon as your turn ends (and records warnings or recovery paths in chat). Users then open the stack to **Iterate**, **Add to board**, **Replace original**, or **Discard stack**, and removing a variant from all boards automatically deletes its folder so no unused files remain. Check the generation notice before reporting publication. Treat each direction as a distinct product hypothesis. Apply canonical component edits only during an authorized implementation or promotion.


Scope the review to the requested target. Use `cdesign page` for a vague location, `context for <path>` to map direct dependencies, and `context find`/`get` for relevant rules and contracts. Do not load the entire library or imported reference bundles by default.

Read `design/cdesign.json` to identify React TSX versus HTML mode and Tailwind versus plain CSS. React entries must use TSX; component contracts use JSDoc and typed props. Component previews preferably use a same-file named `Preview` export; separate default-export `previews/Name.preview.tsx` entries remain supported. Verify the effective preview (inline takes precedence when opening a component) and supported variants/states. HTML contracts/previews retain their existing conventions.

When a page belongs to a flow (`cdesign flows show <id>`), review it in the context of the screens around it (`cdesign shot --flow <id>` shows every frame and state on numbered sheets): consistent navigation, titles and states across the journey.

Run `cdesign check` for undefined tokens/components, missing previews, contract documentation and broken guidance file links. Add `--render` to open every page and flow state (or name one page) and find crashes, sideways scroll and ignored `#state`s. Success does not prove visual consistency or accessibility.

Inspect the rendered target with `cdesign shot` or MCP screenshot. Prefer an element capture for a component change. Check all viewport sizes at once with `cdesign shot --responsive` (MCP screenshot `responsive:true`: mobile 390px, tablet portrait 768px, desktop 1280px in one image), plus relevant themes and states; batch fixes revealed by one inspection before capturing again. Try the main task and keyboard use with `cdesign act` (`press Tab`, `press Escape`, `expect`). Screen-reader behavior still needs source checks; report limits.

Evaluate against the project's own rules:
- Hierarchy, text legibility, semantic color roles, spacing and typography.
- Component reuse, shared responsive variables and preferred patterns.
- Focus, keyboard semantics, labeling, contrast and touch targets.
- Loading, empty, error, disabled, long-content and success states relevant to the task.
- Header contracts and previews matching supported behavior; comparisons and experiments clearly distinguished from preferred examples.

Report concrete findings with file/element, impact and suggested correction. Apply review changes ONLY to the design prototype files inside `design/` — never edit the real app or website outside `design/`. Always propose and apply fixes in the shared component itself so they work everywhere the component is used; only target a single instance when specifically removing an item from that instance. Always use the design system and existing color/size tokens instead of hardcoded values; if a change genuinely needs something outside the design system, suggest adding it to the design system as well. If asked to review only, do not edit. If authorized to fix, update the affected component implementation in `design/`, canonical guidance when rules change, and previews; rerun relevant checks. Preserve the product's identity and scope.

## Tailwind source and component styling

When Tailwind is enabled, `design/tailwind.css` is the canonical, editable Tailwind v4 entry. Define shared tokens in `@theme` and theme overrides in this file. Query with `cdesign tokens search|show`; edit the stylesheet directly. Do not maintain a parallel tokens.json source. Run `cdesign init` to migrate a legacy JSON project once; an existing tailwind.css is preserved.

Style components with utilities in TSX (or HTML), keeping complete literal class strings in variant and size maps. Do not create a paired CSS file for each component or recreate utilities as semantic CSS selectors. Add custom CSS only for a specific need utilities cannot reasonably express; keep shared rules in the root stylesheet. No CDN runtime or host Tailwind installation is required. Plain CSS projects retain tokens.json and generated tokens.css.

Document each semantic token’s purpose in a CSS comment immediately before its declaration in `design/tailwind.css` (and typography purpose before `@utility type-*`). Include intended surfaces/states, pairings and restrictions. `tokens search|show` searches and returns these notes; theme overrides inherit the base description unless documented separately. Broader usage rules belong in linked foundations/patterns guidance. Before removing legacy token files, verify migration preserved values, light/dark themes, usage notes and typography contracts. Existing root stylesheets are never overwritten: reconcile missing notes manually against the legacy source.
