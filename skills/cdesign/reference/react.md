# React mode

- Write **TSX only**, with imports, typed props and hooks. Pages in `design/pages/` and `design/prototype/` have a default export.
- Reusable components may use named or default exports. Name the props type `NameProps` and keep a short contract in the leading JSDoc: purpose, props and defaults, states.
- Add `export function Preview()` (or `export const Preview`) to each component file, showing its variants and states. Opening the file renders it; imports are unaffected. For a large showcase or preview-only dependencies, use a default export in `previews/Name.preview.tsx` instead. The inline one wins when both exist.
- cdesign supplies React and Tailwind. Other dependencies of the project work when they run in a browser; server features do not.
- Shared styles are in `design/tailwind.css` with Tailwind on, otherwise in `design/styles.css` and the generated `design/tokens.css`. CSS and asset imports work.
