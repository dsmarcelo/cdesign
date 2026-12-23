# Tokens and Tailwind

`design/tailwind.css` is the Tailwind v4 entry and the only source of tokens: shared tokens in `@theme`, theme overrides below. Find tokens with `cdesign tokens search <words>` or `tokens show <section>`, and edit the stylesheet directly. Do not keep a parallel `tokens.json`. cdesign compiles it; no CDN or project Tailwind install is needed.

- Style with utilities in the TSX or HTML. Write every class name in full, also in variant and size maps: a name built from pieces is not generated.
- Do not create a CSS file per component, or CSS selectors that repeat utilities. Add custom CSS only for what utilities cannot express, and keep shared rules in the root stylesheet.
- Say what each token is for in a CSS comment directly above it (above `@utility type-*` for typography): surfaces, states, pairings, restrictions. `tokens search` returns these notes. Theme overrides inherit them.

**Tailwind off:** tokens are in `design/tokens.json`; change them with `cdesign tokens set|rm`. `design/tokens.css` is generated.

**Older project with `tokens.json` and Tailwind on:** run `cdesign init` once to migrate. It never overwrites an existing `tailwind.css`; move missing notes over by hand, and compare values, themes, notes and typography before deleting the old files.
