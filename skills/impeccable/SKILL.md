---
name: impeccable
description: "Design craft for cdesign prototypes: use when designing a new page or component, redesigning, critiquing, auditing, or polishing UI, or making it bolder, quieter, simpler, better typeset, better laid out, more colorful, more responsive, better worded, animated, or hardened for edge cases and empty states. Pair with the cdesign skill (viewer, comments, screenshots) and cdesign-review (system alignment)."
metadata:
  version: 4.13.1-cdesign
  source: "Adapted from Impeccable by Paul Bakaus (github.com/pbakaus/impeccable), Apache-2.0. Trimmed to web design and review inside cdesign; the Impeccable CLI, live mode, hooks and native platforms are removed."
---

Make design that earns the name craft. Work as a strong design director would: production-grade TSX, a clear point of view, a deep grasp of what the product and its users need.

- Finish the job: the deliverable is complete, except assets the user must provide.
- Scale ambition to the surface's mode (below).
- Verify by looking: `cdesign shot <page> --responsive` (390/768/1280px). Batch checks: fix everything one look shows before looking again.

## cdesign adapter (read first)

These references were written for the Impeccable CLI, which is not installed. Translate as you read:

| Reference says | In cdesign |
|---|---|
| `impeccable context`, PRODUCT.md, DESIGN.md, surface brief | `cdesign open` directions, `cdesign context get "design-system#overview"`, `cdesign context find <words>` / `context for <path>`, `tokens search`. Product/design truth lives in `design/`; do not create PRODUCT.md or DESIGN.md. Record durable visual decisions as cdesign-system guidance only when the user approves a system change. |
| `impeccable shot` | `cdesign shot <page> [--responsive] [--selected]` |
| `impeccable detect`, `component-review`, `comp-spec`, `motion-capture`, `surface-brief`, `live*`, `hooks`, `init`, `document`, `world` | Unavailable. Do the check by reading code and screenshots; skip steps that only exist to call them. |
| `.impeccable/` folders, mocks/comps as image files | Variants are cdesign pages or frames on a flow (`cdesign flows add`). |
| Links to `init`, `document`, `live`, `visualize`, `region-map`, `ios`, `android`, `*.native` | Removed on purpose (no CLI, no native targets); skip them. |
| Sub-agent prompts (`agents/*`) | Use `reference/degraded/*` and do the work in this context. |

cdesign rules win over this skill: React TSX, with Tailwind when `design/cdesign.json` has it on, complete Tailwind class strings, tokens via `design/tailwind.css`/`tokens`, component previews, `cdesign check`.

Without file access to this skill, read a reference with `cdesign skills get impeccable/<name>`, for example `impeccable/polish`.

## Setup

1. Load cdesign context as above (once per session).
2. Load the request's playbook from the Commands table, or [reference/new-work.md](reference/new-work.md) for a new surface or replacement visual world (with [new-work-world.md](reference/new-work-world.md) when a world is created or replaced, [new-work-comp.md](reference/new-work-comp.md) for a build from an approved comp). Inspect the current page in the viewer before editing.
3. Read [reference/craft-floor.md](reference/craft-floor.md) immediately before any UI edit, including small refinements. Not for planning-only work.

## How to design

- **The brief wins.** Honor pinned aesthetics, eras, materials, fonts and palettes even when they conflict with a saturated-pattern warning.
- **Refinement preserves; redesign replaces.** Refinement keeps the incumbent identity, behavior, copy and everything outside scope; ask before replacing factual copy. Redesign keeps product truth, content and function but treats the old look as anti-reference. Never split the difference.
- **Loaded symbols stay out of the decoration** (militarist, supremacist or hate-movement emblems); use the world's neutral forms.
- **Visual authority is evidence.** An established design system in `design/` is the world to inherit, not replace, unless redesign is asked.

## Modes

- **Persuade:** landing pages, marketing, pricing. Earn attention and action.
- **Operate:** app UI, dashboards, editors, settings, tools. Scanability, consistency and the real usage scene outrank expression ([operate.md](reference/operate.md), [mode-operate.md](reference/mode-operate.md)).
- **Read:** docs, articles, help. Structure for comprehension ([mode-read.md](reference/mode-read.md)).
- **Experience:** portfolios, galleries. The artifact leads.

Choose the mode from the surface, not the product.

## Commands

| Command | Description | Reference |
|---|---|---|
| `shape [feature]` | Plan UX/UI before writing code | [shape.md](reference/shape.md) |
| `critique [target]` | UX design review with heuristic scoring | [critique.md](reference/critique.md) + [critique-rubric.md](reference/critique-rubric.md) |
| `audit [target]` | Technical quality: a11y, responsive, theming, anti-patterns | [audit.md](reference/audit.md) |
| `polish [target]` | Final quality pass | [polish.md](reference/polish.md) |
| `bolder` / `quieter` | Amplify bland / calm loud designs | [bolder.md](reference/bolder.md), [quieter.md](reference/quieter.md) |
| `distill [target]` | Strip to essence | [distill.md](reference/distill.md) |
| `harden [target]` | Errors, long text, i18n, edge cases | [harden.md](reference/harden.md) |
| `onboard [target]` | First-run flows, empty states | [onboard.md](reference/onboard.md) |
| `animate [target]` | Purposeful motion | [animate.md](reference/animate.md) |
| `colorize` / `typeset` / `layout` | Color, typography, spacing and hierarchy | [colorize.md](reference/colorize.md), [typeset.md](reference/typeset.md), [layout.md](reference/layout.md) |
| `clarify [target]` | UX copy, labels, errors | [clarify.md](reference/clarify.md) |
| `adapt [target]` | Screen sizes and input modes | [adapt.md](reference/adapt.md) |

Routing: an explicit or clearly implied command loads its reference; ask once if two fit. Anything else is general design work: refine the existing page directly, or go through new-work for a new surface. For element comments from the viewer, apply the cdesign comment workflow and use the matching reference for the fix. A cdesign review combines `cdesign-review` (system alignment, previews) with `critique` and `audit` here.
