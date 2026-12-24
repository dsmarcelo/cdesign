# Flows, stacks and page states

The viewer is a canvas with one tab per flow, `design/flows/<id>.json`. A flow places pages as live frames, in reading order from left to right; there are no arrows. The user drags and resizes frames, so never reset positions you did not mean to change.

## Commands

MCP `flows` has the same actions.

- `flows new <id> --title "Checkout"`: ids use lowercase letters, digits and dashes.
- `flows add <id> <page[#state]> [--title t]`: placed after the last frame, at its size.
- `flows stack <id> <frame-id> <page> [--title t] [--rationale r]`: a variation of that frame.
- `flows set <id> <frame-id> [--page p] [--title t] [--size phone|tablet|desktop|WxH] [--at x,y]`: a frame that grows pushes its neighbours.
- `flows states <id> <frame-id> "=Default" "error=Error"`, or `--clear`.
- `flows mv <old-page> <new-page>`: moves the file and updates every flow. For a folder you already moved, it updates the flows only.
- `flows rm <id> <frame-id>`, `flows show <id>`, `flows check`.

In a stack the user can **Iterate**, **Add to board** (keep the variation as its own frame), **Replace original** (copy it onto the original files and delete the rest) or **Discard stack**. Removing a variant from every board deletes its folder.

## Page states in the URL hash

Show a dialog, sheet, filter, loading, empty or error state on the page it belongs to, not as a separate page. The page renders it from `location.hash`; cdesign only loads the URL.

- Read the hash on load and on `hashchange` and `popstate`. Opening an overlay writes the hash with `history.pushState`, so Back closes it.
- Join nested states with `/`, innermost last, each `name` or `name=arg`: `#product=p3/stock` is the stock dialog over the product sheet. A nested state also shows its parent. A missing arg means the first item.
- A state opened by link must have content: fill sample data when it needs something the user would have entered. Never write to stored demo data from a link.
- Use the project's hash helper if it has one (search `location.hash` in `design/components/shared/`), or add one small shared hook and document its format.
- Name states in the product's language.

Then offer the states on the frame with `flows states`. The canvas and shared links show a selector, so do not build one into the page. Give at least two, including the frame's own hash. In `"estado=erro=Wrong code"` the last `=` separates the hash from its label. Use separate frames (`page.tsx#state`) when seeing the states side by side matters. A component without a host page yet can use its preview file as the frame's page.

## Before finishing

`cdesign shot --flow <id>` shows every frame and state. A state reported as "looks ignored" renders like the plain page: read the hash on load. Then run `cdesign flows check`.
