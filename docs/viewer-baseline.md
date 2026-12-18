# Viewer baseline

Opt-in screenshots, overflow findings and timings for the viewer. Not part of `bun test`: timings depend on the machine, so they are recorded and never asserted.

## Run

```bash
bun scripts/viewer-baseline.ts                       # captures + timings at 5/25/75 frames, 3 runs each
bun scripts/viewer-baseline.ts --stress              # adds 150 frames
bun scripts/viewer-baseline.ts --sizes 5 --runs 1    # quick check
```

Options: `--out DIR`, `--sizes 5,25,75`, `--runs N`, `--no-shots`, `--no-captures`.

Needs Chromium: `google-chrome` or `chromium` on `PATH`, or `CDESIGN_CHROME=/path`. Without it the runner prints why and exits 2.

Every capture pass and timing run uses a temporary project, its own `CDESIGN_HOME`, a daemon on port 0, a fresh Chrome profile and fake `claude`/`codex` agents (`tests/viewer-harness.ts`). Animations, transitions and caret blink are disabled, motion is reduced, the color scheme is light and fonts are awaited before capture.

## Output

Default: `build/viewer-baseline/<timestamp>/` (git-ignored). `report.json` is rewritten as samples complete.

- `shots/<mode>-<checkpoint>-<width>.png`: widths 390, 768, 998, 1280.
- `report.json`: machine, Bun and browser versions, per-capture overflow findings, console errors, and timing medians with every run (`failures` lists any metric that did not complete, with page state; the other metrics still run and the process exits 1; cold open, warm switch, selection, source reload, pan of 60 wheel frames, five page/canvas round trips).

## Review an intentional change

1. Run on the base commit with `--out build/viewer-baseline/before`.
2. Run on the change with `--out build/viewer-baseline/after`.
3. Compare same-named shots by eye: PNG bytes can differ between identical runs (rendering noise), so hashes are not a pass criterion. Look at them side by side; explain every new `overflow` entry. Compare timing medians only between runs on the same machine.

## Known behaviour

Recorded as observed at the baseline commit; the runner works around it rather than asserting it.

- At 700px and below, the canvas route `#flow:<id>` moves to the flow's first screen (by design). Canvas checkpoints therefore capture the page view at 390px.
- After leaving a page with Back, the hidden page iframe is restored to its earlier history entry. Reopening the same page by hash alone (not through the UI's Open controls) then shows that earlier preview.
- After several page/Back round trips, Back can land on an earlier route (observed: `#flow:empty`) instead of the canvas the page was opened from.
- With several samples sharing one tab (before runs were isolated), a canvas frame was once seen to stay on the previous source revision for minutes after an edit. Not reproduced with one edit per run.
- React prototypes log `Each child in a list should have a unique "key" prop` from the generated `Host`; these appear in `consoleErrors`.
- At 768px the flow tabs extend past the viewport; the Components space overflows at 390px and 768px. See `captures[].overflow`.

## Work counts

`bun scripts/viewer-profile.ts [--sizes 5,25,75] [--modes react,html] [--out FILE]` counts what the canvas does, in React and HTML: navigations, requests and React builds after a leaf-page edit and a shared-component edit, requests during 12 s idle (visible and hidden tab), and listeners, documents, DOM nodes and heap after 2 and 8 flow switches. Counts barely depend on machine load, unlike the timings above.
