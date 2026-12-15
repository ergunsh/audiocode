# Custom Canvas panels

**Experimental.** Add a custom gesture or visualization to a
[Listening Canvas](foundations.md#listening-canvas) in the local Companion.
Start with standard controls. They define the values the score can play.
A panel uses HTML, CSS and JavaScript to show and edit those same values.
It works with built-in effects, instruments, patterns and arrangement choices.

## Try the echo panel

Copy [Afterimage](../recipes/echo-panel.ts) into your project as
`echo-panel.ts`. Run `npx --no-install audiocode docs panels --json`
to find the installed file. Open it with the following command.

```sh
npx --no-install audiocode dev echo-panel.ts --reuse
```

Press **Play**. Choose the shortest shape, then the longest. Listen for
the snare repeats between beats. Turn **Feedback** with the arrow keys
and watch the selected shape follow the knob. Both edit `snareFeedback`,
which the score maps to the built-in `delayFx`. Try **Undo** and **Original**.

## Bind a panel

Choose how much of the score the view needs.

- For a reusable view, add a `type: "Panel"` to `controls`. Give it a unique
  `id`, short `label`, `title`, `height`, `html` and `bind`. Mount its ID once
  in your `Row` or `Stack`. Each instance uses one of the 16 control slots
  and adds no keys to `initial`.
- For a single view above the layout, set `auditionCanvas.panel` to
  `{ title, height, html }`. This view sees all standard controls under
  their original score keys. It has no `bind` or layout ID.

A bound panel maps 1–32 local names to distinct keys owned by standard
controls. In Afterimage, `bind: { feedback: "snareFeedback" }` gives
the frame just one value, called `feedback`. To reuse the same HTML on a
second delay, add a knob for `vocalFeedback`, then give the second panel
its own ID and `bind: { feedback: "vocalFeedback" }`.

## Read and change values

Each frame gets its own `window.audiocode` object.

- `audiocode.controls` describes the visible standard controls and their
  allowed steps using the names available in this frame.
- `audiocode.watch(fn)` calls `fn(values)` immediately and on updates.
  Use it to draw the current state, including changes made outside the
  frame. It returns an unsubscribe function.
- `audiocode.set({ feedback: 45 })` asks Companion to apply an edit.
  An unknown key or a value outside the declared steps rejects the whole
  edit. For `INVALID_CANVAS`, check bindings, initial values and layout IDs.

All views share the same draft, undo history and comparisons.
**Save variation** records the original score keys. In this example,
check `receipt.kept.snareFeedback` in `audiocode canvas echo-panel.ts --json`.
Follow the [Canvas workflow](foundations.md#listening-canvas) to apply a
requested change to the score.

## Design for the local Companion

Use a title of up to 64 characters, an integer height of 80–720 pixels
and up to 64,000 characters of self-contained HTML. Each panel runs in a
sandboxed frame. Inline scripts and CSS work offline. The bridge exposes
no audio buffers, files, network access, transport or save action.

- Use `--paper` or `--soft` for a neutral surface, `--line` or `--edge`
  for dividers, `--ink` for labels and `--dim` for secondary text.
- Reserve `--signal` for a handle, focus ring or selected point. Use
  `--active` for active text and `--wash` for a subtle selection background.
  Show state with shape or position as well as color.
- Inherit the 13 px system font and use `<output>` for 12 px monospaced
  values. Keep labels short and leave space around the gesture.
- Use the CSS variables directly so the frame follows light and dark mode.
  Check both themes, a narrow window and keyboard access. Keep the standard
  controls available for listeners who prefer them.
