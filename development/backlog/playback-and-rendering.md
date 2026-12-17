# Simplify playback and rendering to two paths

**Progress · 17 December 2026**

Give listeners one Play button in Companion. Use the offline renderer for the finished track and for accurate comparisons. Keep custom Rust effects available in both paths.

| Path | What it provides |
|---|---|
| Interactive | Responsive playback, seeking, loops, live revisions, Canvas controls and temporary mix changes in Companion |
| Offline | Deterministic full-track renders, passage and bus comparisons, measurements, effect tails and explicit WAV export |

## Why this matters

Companion starts Interactive playback with **Play**. **Listen to rendered audio** requests the authored master in offline excerpts of up to two seconds. The [product debt audit](product-debt-audit.md) identified a 60 ms compressor that now plays on both paths. Live limiter output can also differ from the finished render.

The [custom DSP experiment](../../consumer/topics/dsp.md) merged in `5bdfec7`. Its WebAssembly processors run inside the native engine. The standalone browser studio at `/play/` compiles the entire engine to WebAssembly. These uses can evolve independently.

## Implementation plan

Land each step separately. Verify that every supported score has a listening path before retiring Fast or Exact.

### 1. Establish coverage for both paths

- [x] Reproduce the 2 ms and 60 ms compressor cases at 48 kHz in the [playback tests](../../tests/dev.test.ts). Cover a genuine state-limit rejection and the false rejection of standalone layers documented in the audit.
- [x] Extend the [DSP checks](../../scripts/verify-project-dsp.mjs) to exercise uneven Interactive blocks at 44.1, 48 and 96 kHz. Verify seek resets, state preservation across parameter edits, independent effect instances and offline range and tail accuracy.

### 2. Make Interactive reliable and provide offline listening

- [x] Charge standalone layers for live memory while preserving real resource limits. Keep Responsive and Stable as buffering preferences.
- [x] When a valid revision exceeds a known live limit, offer **Listen to rendered audio**. Use the offline master or selected passage, identify the revision and explain that live controls and temporary mix changes are unavailable.
- [x] Preserve the last playable take after a failed save. Surface unrelated errors, allow retry after an edit and keep export an explicit action.

Run `npm run test:focus -- dev -t "compressor lookahead"` to check the 2 → 60 → 2 ms transition, PCM equality and absence of an export. The [Chromium test](../../scripts/verify-project-panel.mjs) in `npm run test:dsp` verifies that the same tab plays all three revisions.

### 3. Retire Fast and native Exact sessions

- [x] Move audio assertions to Interactive or offline tests. Remove legacy mode switching, redundant scheduling and session-only checkpoint and reuse code.
- [x] Keep live effect state, revision migration, offline range checkpoints and cleanup of old cache entries. Update the [scheduler](../../packages/companion/src/transport/scheduler.js), [server](../../packages/sdk/src/dev/server.ts), [native session](../../engine/src/dev_session.rs), protocol versions and [playback guide](../../consumer/topics/dev.md) together.

The browser and server use `excerpt-player-v23` with [shared playback profiles](../../packages/sdk/src/dev/playback.ts). Only Interactive uses `native-dev-session-v21`. Older clients must reload with a matching server and engine. The [playback tests](../../tests/support/playback.ts) compare continuous live audio and offline passages to the full render, and compare live seeks to a fresh session with the same warmup.

[Adaptive Interactive playback](adaptive-interactive-playback.md) covers lookahead, memory and delivery under load.

### 4. Simplify the offline API

- [x] Use `preview`, `analysis` or `export` for [offline rendering](../../consumer/topics/execution.md). The SDK and CLI accept `inspection` as an alias for `analysis`. Keep measurement detail, output encoding, clip stretch quality and export ceiling enforcement explicit.
- [x] Verify existing projects, generated scripts, manifests and cache identities. The [render parser](../../packages/sdk/src/cli-render.ts) rejects invalid CLI options before loading the score.

Run `npm run test:focus -- e2e -t "inspection aliases"` to check named passages, estimates and queries against existing inspection hashes with the matching engine build. The [installed project checks](../../scripts/verify-agent-init.mjs) compare explicit final quality in generated scripts with the export default.

### 5. Make the browser studio an optional website build

- [ ] Separate `/play/` from the [launch build](../../web/launch/build.mjs). Verify homepage tracks, stems and documentation without building the browser engine. Keep the existing demo URL and native parity tests when the studio is enabled.
- [ ] Run [website playback checks](../../web/test.mjs) and `npm run test:dsp` independently. Verify both [Glasshouse](../../examples/glasshouse/song.ts) and [Double Take](../../examples/double-take/song.ts) still play, accept panel edits and export through the native engine.
