# Incremental live editing

**Open · 20 December 2026**

Implement **incremental edits in the running native playback session**.
For each Companion gesture, identify what changed since the playing
revision and send just those changes to the engine. Validate and apply
them together at a specific audio frame. For example, turning the bass
cutoff knob should update the filter on sounding and future bass notes
while the drums, other voices and reverb tail continue uninterrupted.

The current pattern cache speeds up compilation. Companion can still
build a complete replacement session for that same knob turn. Track
which edits require that fallback and why.

## Latency target

Get **p95 below 100 ms for every Companion edit type** during playback.
Measure from the browser input event to the first frame of the requested
native audio scheduled to play on the Web Audio clock. Report device output
latency separately. The target applies across projects without special
controls or changes to the score.

## Baseline

The changes in `057b3e3` reuse unchanged patterns and shorten the warmup
for Responsive Canvas edits. A single knob change can still run the score's
preview function, validate the entire project, prepare a replacement native
session and render its first packet. Even the eight-bar run missed the target.

| Afterhours arrangement | Edits | Median | p95 | Under 100 ms |
| --- | ---: | ---: | ---: | ---: |
| 144 bars | 65 | 225 ms | 490 ms | 0 |
| 8 bars | 65 | 113 ms | 166 ms | 18 |

Run `npm run build` and then `EDIT_DETAILS=1 node benchmarks/dev-loop/edits.mjs 10`
from the repository root with Chrome and `playwright-core` available. Set
`PLAYWRIGHT_CORE` to an absolute path to its `index.mjs` if installed elsewhere.
For the short run, copy the [score](../../benchmarks/dev-loop/afterhours/song.ts),
change the section count from 144 to 8 and pass the copy's path after `10`.
The [benchmark](../../benchmarks/dev-loop/edits.mjs) exercises four knobs,
the arpeggio selector, step edits, presets, Undo and Redo. These aggregate
results are a starting point. Each preset and history action ran only once.

## Work to investigate

1. Trace which parts of the score each edit changes. Start with a parameter
   change and a note edit, then cover routing, effects, timing and structural
   changes. Measure evaluation, native preparation, rendering and queue time.
2. Validate changes against the playing revision. Prepare only affected
   voices, events and processors, then apply them together at a known frame.
   Preserve unaffected voices, effect tails, mix settings and transport time.
3. Keep the existing replacement path for edits that require a rebuild.
   Include those edits in the latency results. Verify that superseded work
   cannot overwrite a newer edit and that saving reflects the audible state.

## Acceptance checks

- Report p95 and sample counts by edit type and project. Include mixer
  controls, pads, continuous gestures, preset changes, history and structural
  edits. Test ordinary projects as well as Afterhours. Record machine load,
  memory budget and playback policy for each run.
- Measure isolated edits and the final input in a burst. Track superseded
  inputs, failed edits, playback gaps and time spent showing “Updating audio…”
  separately. Check decoded audio against native output and verify the
  requested change takes effect.
- Repeat the [live playback handoff checks](canvas-live-playback-handoff.md)
  under both memory budgets. Check for dropped or repeated frames, clicks,
  lost effect tails and memory growth across repeated edits.
