# Keep more songs playable interactively

**Proposed · 17 December 2026**

Keep the same Play button, Canvas controls and temporary mix when a project
needs more processing time. Start with the [compressor regression](../../tests/dev.test.ts).
At 48 kHz, the kick adds 800 frames and 60 ms of lookahead adds 2,880 frames.
The [engine](../../engine/src/dev_session.rs) refuses this 3,680-frame route
because it exceeds the current 2,400-frame limit. That check measures signal
delay. It does not measure whether the computer can process audio in time.

## First milestone

- [ ] Measure time to first audio, audio generated per second of wall time,
  interruptions and edit-to-audio delay under Responsive and Stable buffering.
  Include seeks, short loops, live fader changes and saves during playback.
- [ ] Prepare the required lead before starting playback. Account for it when
  scheduling edits and reporting when a control change becomes audible. Keep
  the authored effect settings and verify sample alignment at 44.1, 48 and 96 kHz.
- [ ] Make the 2 → 60 → 2 ms save sequence stay live in the
  [browser test](../../scripts/verify-project-panel.mjs). Verify audible output
  on each revision, active mix controls and no export. Keep the rendered
  recovery test with a score that genuinely exceeds the live state budget.

## Memory and overload

- [ ] Measure live allocations separately from serialized offline checkpoints.
  Include the active session, pending revision, shared assets and other
  listeners. Exercise one large delay and many smaller effects together.
- [ ] Keep allocations bounded and preserve the last playable take on failure.
  Test a machine that cannot sustain playback. Explain any added latency
  and keep rendered listening available if the live path cannot keep up.
  Verify that unrelated server and project errors still surface.
