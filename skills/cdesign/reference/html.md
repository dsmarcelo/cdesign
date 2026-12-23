# HTML mode

- `design/_head.html` supplies shared styles, tokens, fonts and responsive variables. Do not repeat them per page.
- A component is a fragment in `design/components/` or `design/features/`, used by its filename: `<c-name prop="value">children</c-name>`, always with a closing tag. Names are unique across folders.
- `{{prop}}` and `{{prop|default}}` insert props; `<slot></slot>` and named slots take children. There is no other template logic.
- A component's `<style>` is included once. Choose variants with classes such as `btn-{{variant|default}}`; never put `{{…}}` inside CSS.
- Keep a short contract in the leading HTML comment: purpose, props and defaults, slots, states.
- Each component has `previews/<name>.preview.html` beside it: a full page made of its `<c-name>` tags that covers the variants, sizes and states. Update it with the component.
