# Keep more songs playable interactively

**Implemented · 17 December 2026**

The [compressor regression](../../tests/dev.test.ts) now stays live. At
48 kHz, the kick adds 800 frames and 60 ms of lookahead adds 2,880 frames.
The [engine](../../engine/src/dev_session.rs) primes all 3,680 frames, aligns
the meters with the output and preserves the authored settings. The previous
2,400-frame limit rejected this song before playback could start.

## Listening checks

- [x] Measure time to first audio, generated audio per second, interruptions
  and edit latency under Responsive and Stable. Include seeks, short loops,
  live fader changes and saves during playback.
- [x] Prepare the required lead and account for downstream processing when
  measuring when a change becomes audible. Verify sample alignment at
  44.1, 48 and 96 kHz.
- [x] Keep the 2 → 60 → 2 ms save sequence live in the
  [browser test](../../scripts/verify-project-panel.mjs). Verify nonzero PCM
  scheduled on each revision, active mix controls and no export. Exercise
  rendered recovery with two 45-second delays under a 32 MiB budget.

One instrumented Chromium run recorded the following times in milliseconds.
These include browser automation and end at the Web Audio clock. Device and
speaker latency are outside the measurement.

| Policy | First audio | Save to 60 ms | Trim at 60 ms | Seek | Save to 2 ms | Gaps |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Responsive | 212 | 368 | 319 | 40 | 379 | 0 |
| Stable | 151 | 448 | 431 | 41 | 442 | 0 |

Responsive generated 3.70 seconds in 3.80 seconds of elapsed time. Stable
generated 3.25 seconds in 3.95 seconds. Both runs reused audio in a 100 ms
loop. During excerpt requests alone, the engine and server delivered 22.4
and 27.1 seconds of audio per second respectively. These observations are
a local baseline. Across repeats, all three Responsive runs and seven of eight Stable
runs showed continuous scheduled coverage. One Stable run had a 2 ms gap.
Run `npm run test:dsp` to repeat the checks.

## Memory and overload

- [x] Budget live state separately from offline checkpoints. Exercise one
  long delay, twelve shorter effects, concurrent listeners, prepared assets
  shared between revisions and an edit that fits only after the old take
  is released.
- [x] Preserve the last playable take on refusal. Simulate sustained slow
  delivery, explain the extra delay and offer rendered listening. Surface
  unrelated project and server errors independently.

The [SDK](../../packages/sdk/src/dev/playback-memory.ts) shares up to one
eighth of host or container memory across native workers in a server process,
capped at 2 GiB. Each new worker can reserve up to a third of that pool,
subject to remaining capacity and available memory. Workers retain their
allowance until close. The engine charges the active plan, pending revision,
mutable state, delivery workspace and shared assets against that allowance.
Independent bounds on prepared plans, packet storage and offline checkpoints
still apply.

The [scheduler](../../packages/companion/src/transport/scheduler.js) uses
the larger of 150 ms and the processing lead plus one packet, up to 350 ms.
Repeated late packets raise the Responsive target. Stable targets 350 ms.
After four successive late packets the player offers rendered listening
without switching modes. Healthy packets clear the warning and reduce the
extra buffering. The [scheduler tests](../../tests/dev-player.test.ts)
exercise overload and recovery with a controlled audio clock.
