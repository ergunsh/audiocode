# Canvas live playback handoff

**20 December 2026 · Hold the release.** The playback changes are on
`main` in `e68bece`. The outstanding check is uninterrupted Chrome playback
through repeated Canvas edits, including startup, at both memory budgets.

## What changed

Midnight Signal takes about 41.8 MB for one revision and 83.6 MB for two.
Under a 45 MiB budget, Canvas could show the new settings while the old
take kept playing. The server now checks that the failure comes from
overlapping revisions and confirms the requested generation. It can then
close the old worker, transfer its reservation and open the replacement
at the agreed frame. A fresh seek can change long effect tails.

If the replacement itself exceeds the budget, playback pauses. A Chrome
check with a 45-second delay held the playhead at 2.933 s, marked the change
**Not applied** and disabled saving. Retry stayed paused while the song was
too large. Undo restored the previous settings at the same position. Playback
resumed, the next edit succeeded and closing the listener released its lease.

## The 461 ms gap

In the original trace, revision 60 took 605 ms to open, seek and deliver
audio for 85.441–85.541 s. The player had already scheduled the previous
take through 85.641 s. It discarded the replacement packet and requested
85.641 s, forcing a second seek that took 410 ms.

The [scheduler](../../packages/companion/src/transport/scheduler.js) now
uses recent delivery times to choose a cut within contiguous decoded audio.
It keeps the first replacement packet and reads the next one sequentially.
The [regression](../../tests/dev-player.test.ts) reproduces the delayed
open and checks the next requested frame.

The [engine](../../engine/src/render/chase.rs) also skips spent one-shot
voices on seek when every graph path has decayed to exact zero and the
layer has no future events. At 117 s this reduced peak playable voices
from 103 to 17. All seven sampled 100 ms excerpts retained identical PCM.

## Browser checks

Each run starts with a fresh copy of the 64-bar score at 125 BPM. It applies
60 bursts of four key presses across Bite, Glint, Trail and Lift. Count gaps
over 1 ms in the Web Audio schedule, including scheduled silent buffers.
A wrap from the end of bar 64 to frame zero is expected. These measurements
exclude the audio device and speakers.

| Run | Gaps before edits | Gaps during edits | Longest gap | Median edit latency | 95th percentile |
| --- | ---: | ---: | ---: | ---: | ---: |
| 45 MiB during regression tests | 0 | 16 | 476 ms | 815 ms | 2,254 ms |
| Default during another build | 0 | 18 | 243 ms | 426 ms | 1,530 ms |
| 45 MiB repeat 1 | 1 | 0 | 50 ms | 709 ms | 1,466 ms |
| Default repeat 1 | 0 | 0 | 0 ms | 441 ms | 1,207 ms |
| 45 MiB repeat 2 | 0 | 50 | 515 ms | 755 ms | 2,673 ms |
| Default repeat 2 | 0 | 0 | 0 ms | 411 ms | 920 ms |

Latency runs from the first input in a burst to scheduling the requested
revision on the audio clock. The repeats used a pinned engine binary.
All requested values took effect. Decoded PCM matched the native packets
and project time stayed continuous without falling back to offline rendering.

All 50 gaps in the second 45 MiB repeat fell within revisions 13–29.
Sixteen occurred on replacement, seven on the next packet and 27 during
ordinary playback. The worst gap started with 114 ms of audio queued and
a replacement that took 626 ms. Even adjacent requests for 100 ms of
audio sometimes took over 300 ms. Profile native throughput under load
before increasing the buffer. Separately, the first 45 MiB repeat lost
coverage on the fourth packet, before any edits. Check the slow-start
prefetch, which currently excludes Canvas.

The integration passed `npm run check`, package verification, seven agent
evaluations and `npm run test:full` (1,096 passed, two ignored).

## How to resume

1. Run `npm run test:scheduler` for the deterministic handoff checks.
   For Chrome, build the SDK, Companion and engine with `npm run build`.
   Use the [production observer](../../scripts/production-browser-observer.js)
   to match each scheduled source to its native request and decoded PCM.
2. On the review machine, the original handoff, patch, score, WAV, Chrome
   harness and traces are preserved locally under `.audio/canvas-review/`.
   From the repository root, use `bash .audio/canvas-review/sweep.sh capped5 default5`
   with unused run names. Names starting with `default` use the default
   budget. The local harness pins the reviewed binary to reproduce these
   results. For newer code, set `AUDIOCODE_ENGINE` to the new binary.
3. Run `node .audio/canvas-review/check.cjs capped5 default5`. Use
   `node .audio/canvas-review/deadlines.cjs capped5 default5` to compare each
   run’s longest requests that missed the deadline with the audio left
   when those requests started.
4. Before release, repeat both budgets without gaps or project frame jumps,
   verify the latest values, exercise exhaustion and recovery, then rerun
   `npm run test:full`. Keep the memory caps and leave rendering optional.

See also [Keep more songs playable interactively](adaptive-interactive-playback.md).
