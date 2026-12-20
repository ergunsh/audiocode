# Skip silent one-shot voices during offline rendering

**To evaluate · 20 December 2026**

An offline prototype cut median export time by **22%** on a dense 24-bar
version of *Midnight Signal*. Two smaller arrangements showed no meaningful
speedup. Recheck the gain and peak memory on current `main` before deciding
whether to extend the Interactive optimization to offline exports.

## What the experiment measured

The baseline was `e68bece`. The prototype retired one-shot voices at block
boundaries once their output had decayed to exact zero and the layer had
no future events. It also checked both stereo alignment buffers before
skipping work. Each run exported the full master from an empty cache at
48 kHz, final quality, float32 WAV, seed 0, with automatic effect tails.

| Arrangement | Runs per build | Baseline median | Prototype median |
| --- | ---: | ---: | ---: |
| Midnight Signal, first 24 bars as a standalone arrangement | 3 | 12.651 s | 9.818 s |
| [Sections](../../examples/v0.3-sections.ts) | 2 | 1.012 s | 1.020 s |
| [Section form](../../examples/v0.8-section-form.ts) | 2 | 0.229 s | 0.232 s |

Across all 14 exports, each score produced identical native PCM hashes,
byte-for-byte identical WAVs and matching measurements, latency and temporal
accuracy. The engine build hash changes the render identity between builds.

Midnight Signal had 160 patterns and exported 55.02 seconds including tails.
Peak active voices fell from 57 to 31 and median DSP time fell from 12.139 s
to 9.309 s. Median peak resident memory **rose from 2,157 to 2,523 MiB**.
The sample is too small to establish whether that increase is repeatable.
The full 64-bar score remains untested offline with this optimization.

## Where to resume

Commit `88b1aac` added block-by-block retirement to Interactive playback
and stereo buffer checks to the shared engine. The follow-up benchmark
against that commit stopped before it produced a comparison. The timings
above therefore include changes that have since landed.

1. In [`render_playable_layers_range`](../../engine/src/render/engine.rs),
   try extending the `SourceTapSelection::Interactive` retirement check to
   `Selected(_)`, which offline arrangements use. Keep full-length offline
   tap buffers. Reuse [`retire_silent_graph_tail`](../../engine/src/instrument/voice_graph.rs)
   after the last event and let both alignment channels drain. Preserve
   quiet residuals, filter history, effect tails and voice allocation.
2. Compare release builds in alternating order with fresh artifact directories
   and `AUDIOCODE_EXECUTION_AUDIT=1`. Repeat the three cases above and add
   the full 64-bar arrangement. Record wall time, DSP time, active voice
   frames and peak resident memory. Investigate any repeatable regression.
3. Check exact PCM and WAV parity at 44.1, 48 and 96 kHz. Cover right-only
   delayed audio, a still-audible parallel path, later note events, ducking
   detectors and range renders restored from checkpoints. Run
   `npm run test:full` before integration.

On the review machine, `.audio/canvas-offline-probe/` holds the local
inputs, `measure.mjs`, `comparison.txt` and `88b1aac-probe.patch`.
The original score is in `.audio/canvas-review/midnight-signal.ts`.
See the [Canvas playback handoff](canvas-live-playback-handoff.md) for
the separate live scheduling issue.
