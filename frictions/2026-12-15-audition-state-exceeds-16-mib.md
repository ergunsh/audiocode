# AudioCode cannot update live playback when audition state exceeds 16 MiB

**Fixed in the local engine checkout · 15 December 2026**

Reported with AudioCode 0.1.3 on macOS and Node 24.12.0. The song’s pinned package still contains the original engine.

The listening preview stopped updating after the electronic arrangement was added to [Waltz for a Sleeping House](../../temp/waltz-for-a-sleeping-house/). The score passed type checking and native compilation. The listener could see the new controls but could not reliably audition the mix.

## What appeared

The preview showed **Could not update playback.** alongside **Retry**. Expanding **Technical details** showed the following message, confirmed in the browser.

> complete audition source and effect state exceeds 16 MiB

The error was visible with **Felt piano** and **Full beat** selected. The loop covered bars 17–24 of a 96-bar score in 3/4. Beat & bass was at 65%, Synth at 60%, Lead echo at 50%, and both balance trims at 0 dB. The error persisted on a screen showing the new score as Take 1 after the original session had shown Take 8. Use the project hash to identify this revision.

## Reproduce with the original engine

The [reproduction entry](../../temp/waltz-for-a-sleeping-house/playback-limit.project.ts) loads a [frozen copy of the score](../../temp/waltz-for-a-sleeping-house/takes/electronic-16mib/) with the original project's assets. It builds to the same hash as the affected revision. Keep the project's sample registry and pinned dependency in place.

From the AudioCode repository root on the original machine, run the [native session check](../../temp/waltz-for-a-sleeping-house/check-preview.mjs). The fixture uses the sibling music workspace and the project’s pinned npm package. It is local to this checkout.

```sh
cd ../temp/waltz-for-a-sleeping-house
npx --no-install audiocode build playback-limit.project.ts --json
env -u AUDIOCODE_ENGINE node check-preview.mjs playback-limit.project.ts
```

This reproduces `RESOURCE_LIMIT` at 48 kHz on both the felt piano and cello variants when `NativeDevSession.open` opens the interactive session. No button presses or live edits are required. The check exits with status 1 on failure. Both full-length offline auditions completed at 48 kHz in stereo, with 159.8 seconds of audio and no clipped samples.

To check the user-facing symptom, run `npx --no-install audiocode dev playback-limit.project.ts` from the song folder.

1. Open Canvas with the default felt piano lead, Full beat and bars 17–24.
2. Start playback. Switch between Cello and Felt piano, then change the beat and return to Full beat.
3. Check for the playback warning and expand Technical details. Record whether loading the score alone triggers it or whether a live change is required.

The default build reported no diagnostics, with 8 sections, 298 patterns, 58 instruments, 21 buses and 196 nodes.

```
sha256:942fd4bad9b1080480e5375a2a9c4912b5a74861c53d6e421ccd21a8d7494206
```

## Cause and fix

[Interactive playback](../engine/src/dev_session.rs) clears effect histories on seek and never writes a complete checkpoint. The [effect chain](../engine/src/dsp/audition_chain.rs) still budgeted up to 32 bytes per delay sample and 11 bytes per reverb sample for JSON. Each live sample occupies four bytes. Adding several short effects pushed the estimate past 16 MiB before playback started.

The engine now counts both channels of live delays, reverb lines, dynamics lookahead and [route compensation](../engine/src/dsp/audition_route.rs) at their in-memory sample width. It includes interpolation space and retains the processor and control allowances. Checkpoint playback still uses the serialized bounds. The 16 MiB session limit is unchanged.

## Measurements at 48 kHz

These are admission bounds in bytes. Both full mixes use the original score and every effect.

| Mix | Original total | Fixed total | Original effects | Fixed effects |
| --- | ---: | ---: | ---: | ---: |
| Felt piano | 20,404,157 | 9,175,347 | 16,556,019 | 5,327,209 |
| Cello | 20,442,588 | 9,213,778 | 16,550,249 | 5,321,439 |

The temporary lighter mix had removed individual delays on reverse piano, glass and rim, plus reverbs on the two percussion voices, the synth sequence and the lead echo. Its original totals were 16,119,195 bytes for felt piano and 16,157,626 bytes for cello.

## Verify the fix

From the repository root, build the local engine and run the [self-contained playback regression](../tests/dev.test.ts). It checks that a four-second stereo delay and five-second reverb predelay fit in Interactive but exceed the serialized Fast budget. Two 23-second buffers still exceed the live limit.

```sh
npm run build:engine
npm run test:compile
node --test --test-name-pattern="Interactive counts live delay" dist-tests/tests/dev.test.js
```

To test the original song with the rebuilt engine, start from the repository root. This check runs independently of the open preview.

```sh
engine="$PWD/engine/target/release/audio-engine"
cd ../temp/waltz-for-a-sleeping-house
AUDIOCODE_ENGINE="$engine" node check-preview.mjs playback-limit.project.ts
```

Both leads opened, sought to 28 seconds and returned 4,800 stereo frames. A separate native session played all 607,880 frames of bars 17–24 for each lead with Bare, Soft pulse and Full beat. The six combinations produced distinct, finite audio. Seeking back reproduced each opening block exactly. Returning to Felt piano with Full beat after six live changes reproduced the complete first loop byte for byte.

An oversized live edit returned `RESOURCE_LIMIT` and left the playing take intact. The next 4,800 frames continued from the original cursor. For the lighter mix, both engines produced identical audio for each lead at 28, 76 and 108 seconds.

To listen with the local engine, use the same song directory and `engine` variable from the preceding commands. Start this preview when the workspace has no running server. An existing server keeps its original engine.

```sh
AUDIOCODE_ENGINE="$engine" npx --no-install audiocode dev playback-limit.project.ts
```
