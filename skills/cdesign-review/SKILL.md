---
name: cdesign-review
description: Review cdesign prototypes for design-system alignment, responsive behavior, accessibility and component preview coverage.
---
# Review a cdesign surface

Review only what was asked. Use `cdesign page` for a vague location, `context for <path>` for its components and guidance, and `context find|get` for the rules. `design/` holds prototypes: edit nothing outside it, and do not run the app's tests, linters, typecheckers, builds or dev servers. If asked only to review, do not edit.

## Gather evidence

1. `cdesign check --render <page>`: undefined tokens and components, missing previews, crashes, sideways scroll, ignored `#state`s.
2. `cdesign shot <page> --responsive`, plus dark theme when the project has one. For a page in a flow, `cdesign shot --flow <id>` shows it among the screens around it with every state.
3. `cdesign shot <page> --inspect --width 390 --height 844` for layout findings with their source element. They are heuristics: confirm each in the screenshot.
4. `cdesign act <page> …` for the main task and for the keyboard (`press Tab`, `press Escape`, `expect …`). Screenshots cannot show whether either works.
5. The source, for labels, roles and focus handling. Screen-reader behaviour stays unproven; say so.

Take the evidence once, fix everything it shows, then look again.

## Judge against the project's own rules

- Hierarchy, legible text, semantic colour roles, spacing and typography.
- Reuse of components, tokens and preferred patterns, and consistent navigation and titles across the flow.
- Focus, keyboard use, labels, contrast and touch targets.
- Loading, empty, error, disabled, long-content and success states that matter to the task.
- Contracts and previews that match what the component supports.

## Report

Give each finding a file and element, its effect on the user and the suggested fix, most important first. When fixing is authorized, fix the shared component so it applies everywhere, use existing tokens, update affected previews, and update guidance only when a rule changed. Keep the product's identity and scope.

With Tailwind on, read `cdesign skills get cdesign/tailwind` before changing tokens or styles.
