---
name: cdesign-convert
description: Rebuild HTML pages and components as React TSX for cdesign, preserving appearance, behavior, tokens and component contracts.
---
# Rebuild HTML as React

cdesign renders React TSX only. Use this for `.html` pages and `<c-name>` components from earlier cdesign versions, and for HTML from other tools. `cdesign check` lists the HTML files left in a project.

## Before converting

- Take the page, component family or whole project the user asked for. Include the components, assets, shared CSS and scripts it depends on.
- cdesign cannot show the original. A complete HTML document opens in a browser: capture it at 390, 768 and 1280 px, light and dark, and try its interactions. A page with `<c-name>` tags or `_head.html` styles does not render by itself, so work from its source and say in your report that you could not compare it.
- Keep the original until the new page is verified. Put `Home.tsx` beside `Home.html`; never overwrite an existing `.tsx` file.

## Converting

- Each fragment becomes a PascalCase component with typed `NameProps`. Keep the defaults from `{{prop|default}}`, the allowed values, and the leading comment as JSDoc. Pages have a default export.
- `<c-name>` becomes an import and a component. The default `<slot>` becomes `children`; named slots become `ReactNode` props. Keep fallback content.
- Translate attributes (`className`, `htmlFor`, booleans, SVG) and inline styles. Scripts become state, callbacks, refs and effects with cleanup; do not change React-managed content through the DOM.
- Styles and fonts from `_head.html` go in `design/tailwind.css` with Tailwind on, otherwise `design/styles.css`.
- Add a `Preview` export to each component, with the variants from its old `previews/name.preview.html`.
- Keep semantic token variables; do not write in their current values. Never copy `data-cd-*` attributes.
- Ask before dropping behavior you cannot reproduce.

With Tailwind on, read `cdesign skills get cdesign/tailwind` before changing tokens or styles.

## Finishing

1. `cdesign check --render <page>`, then compare `cdesign shot --responsive` with the captures of the original and repeat its interactions with `cdesign act`.
2. `cdesign flows mv <old.html> <new.tsx>` points every board at the new page.
3. Delete the HTML files only when the user asked for the conversion to replace them. Otherwise list them.

Report what was converted, any adaptation, and what you could not compare.
