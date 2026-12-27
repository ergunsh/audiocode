# AudioCode in Blood

AudioCode has two independent engine implementations. **Rust remains the default.**
Select Blood at build time and at runtime with `AUDIOCODE_BACKEND=blood`.
The SDK, score syntax, project files and native process protocols are shared.
A missing Blood executable produces an error. An explicit `AUDIOCODE_ENGINE`
path overrides runtime selection, so unset it when comparing backends.
Both SDK and native code are still under test. Blood is
[pre-alpha](https://github.com/anomalyco/blood#readme). Keep Rust available
for release qualification and rollback.

## Try it locally

Use Node.js 24+, npm, a C++14 compiler, `ar`, and the pinned
[Blood 0.0.23 toolchain](https://github.com/anomalyco/blood/releases/tag/v0.0.23).
Follow the [upstream installation instructions](https://github.com/anomalyco/blood#get-started)
with `--version 0.0.23`. Check `blood --version` from this directory. The native
build defaults to `BLOOD_CPU=generic` for portable binaries. To choose a
specific Clang, set `BLOOD_CC` to its path. Linux native releases request full
link-time optimization. Install matching Clang and LLD versions (e.g. 19)
and put their bin directory on PATH. The compiler can skip LTO without
`ld.lld`. For faster local builds, set `BLOOD_LTO=off`. Run these commands at
the repo root.

```sh
npm ci
unset AUDIOCODE_ENGINE
export AUDIOCODE_BACKEND=blood
npm run build
node dist/cli.js render master examples/v0.2-tune.ts --json
npm run test:smoke
```

A fresh Blood build needs no Rust toolchain. When packaging both executables,
the notices step also needs Cargo's offline dependency metadata for Rust.
A separate author operation, `audiocode dsp effect.rs`, uses `rustc` with
`wasm32-unknown-unknown`. Both renderers run already compiled guest processors
directly. Loading a project never invokes the Rust compiler.

If the SDK is already built, `npm run build:engine:blood` builds the additional
native executable. Run `npm run build:sdk` before packing so the license notices
reflect everything included. To switch back, use `AUDIOCODE_BACKEND=rust` or
unset the variable and use the current default.

| Selection | Source checkout | Multi-host package under `native/<platform>-<arch>/` |
| --- | --- | --- |
| Rust | `engine/target/release/audio-engine` | `audio-engine` |
| Blood | `engine/target/blood/release/audio-engine` | `audio-engine-blood` |

The SDK selects one executable when starting a process. Restart a running
dev session after switching. Each executable has an isolated cache profile
that includes its build digest. Expect different render IDs and a cold first
render after switching. Project identity, PCM and encoded audio are compared
separately. No shared cache hit can establish equivalence.

Named graph outputs and buses now include their selector in the render
key on both engines. Previously, a request for a different target with an
identical root could invalidate the first target's manifest. Older objects
can be regenerated on the next request. The master key keeps its original
request format. Rust tail estimation also follows aliases into the frozen
source graph, matching the samples used during rendering.

## Builds and hosts

* Use Clang 16+ on Linux x64 or arm64 with glibc 2.35+, or Xcode Command Line Tools on
  macOS 15+ with Apple silicon. The compiler itself has [CPU requirements](https://github.com/anomalyco/blood#requirements)
  even when producing a generic executable. Linux builds set `BLOOD_NO_RELR=1`
  to support glibc 2.35 even on newer build machines. The package check
  rejects binaries that require glibc 2.36 or packed ELF relocations.
* Blood distributes no compiler for Intel Macs. On Apple silicon,
  `npm run build:engine:blood -- --target=macos-x64` cross-builds
  `engine/target/blood/macos-x64/release/audio-engine` with the macOS SDK.
  Keep full link-time optimization enabled for the Intel slice. Blood
  0.0.23 emits references to diagnostic names in other modules that the
  Intel Mac assembler cannot resolve independently. The build requests full
  LTO by default on this target. Build the two Mac slices sequentially
  because they share the host adapter archive. Test the Intel executable
  on its destination host.
* For the web studio, add LLVM's `wasm-ld` on PATH, or set
  `AUDIOCODE_WASM_LD` to its path. Run `AUDIOCODE_BACKEND=blood npm run build:web`.
  The selected Wasm module goes into the static build. Changing a server
  environment variable later does not change a deployed bundle.
* The manual [native host workflow](../../.github/workflows/native-hosts.yml)
  has an optional Blood input. It stages both binaries and retains
  host-specific reference checks. The [archive test](../../scripts/verify-host-archive.mjs)
  switches an installed starter project between the two engines in place.
  It requires separate cache entries, identical WAVs and measurements,
  and a verified hit from each original executable after switching back. The
  [verification workflow](../../.github/workflows/verification.yml) also
  accepts a Blood input for running both full suites on Linux and saving
  the native and WebAssembly references. Both workflows follow the SDK default. Neither publishes a package.
  Review the installed host results before release.

## What runs where

| Component | Implementation |
| --- | --- |
| SDK and project loader | [Backend selection](../../packages/sdk/src/engine-backend.ts) and [executable lookup](../../packages/sdk/src/native-engine.ts) |
| Requests, validation and scheduling | [CLI](native/cli.blood), [IR](native/ir.blood), [musical clock](native/clock.blood), [events](native/schedule.blood), [arrangements](native/arrangement.blood) |
| Native render | [Request and cache path](native/render.blood), [sources](native/source.blood), [stateful graph](native/graph.blood), [voices](native/voice.blood), [routes](native/mix.blood) |
| DSP | [Oscillators](oscillator.blood), [filters](filter.blood), [noise](noise.blood), [history](history.blood), [routing](routing.blood), [oversampling](native/nonlinear.blood), [inserts](native/effects.blood) |
| Samples | [WAV and PCM](native/pcm.blood), [assets](native/assets.blood), [frozen sources](native/materialize.blood), [resampling](native/resample.blood), [clip adaptation](native/clip.blood) |
| Analysis and artifacts | [Measurements](native/measure.blood), [taps](native/taps.blood), [queries](native/query.blood), [audition](native/audition.blood), [checkpoints](native/checkpoint.blood), [storage](native/storage.blood) |
| Companion and live playback | [Metadata](native/metadata.blood), [waveforms](native/waveform.blood), [protocol](native/protocol.blood), [session](native/live_session.blood), [background preparation](native/preparation.blood), [revisions](native/revision.blood) |
| User-defined Wasm effects | [Module validation](guest/module.blood), [bounded interpreter](guest/execute.blood), [register lowering](guest/registers.blood), [effect adapter](guest/processor.blood) |
| Web studio | [Wasm exports](browser.blood), [browser DSP math](web_math.blood), [worker platform](../../web/src/platform.ts), [build](../../web/runtime.mjs) |

The host links platform math, the shared [Signalsmith C++ adapter](../native/stretch/README.md)
and a small [process usage probe](host/usage.cpp). Blood owns the renderer,
including the interpreter for the restricted project DSP ABI. The interpreter
charges the original instructions in a lowered block and retains the stack
interpreter for control flow and longer functions. Fuel accounting, resource
limits, floating-point edge cases and diagnostics can differ between runtimes.
Test custom processors on both engines before switching production projects.

## Qualification

Run the following checks after installing both toolchains and fetching the
locked Rust dependencies. The web and custom processor tests use
`agent-browser` and Chromium. Rebuilding the Rust browser or custom DSP
examples also requires `rustup target add wasm32-unknown-unknown`.

```sh
cargo fetch --locked --manifest-path engine/Cargo.toml
npm run check
npm run check -- --blood
npm run test:full
npm run test:full -- --blood
npm run test:parity -- --full
npm run test:parity:web
AUDIOCODE_BACKEND=blood npm run test:package
AUDIOCODE_BACKEND=blood npm run test:dsp
AUDIOCODE_BACKEND=blood npm run test:web
```

`npm run test:engine:blood` runs the Blood unit tests. `npm run test:parity`
compares valid and invalid builds, estimates, uncached native samples, WAV
files, measurements, cache repair and live packets. The `--full` gate adds
44.1 kHz rendering, a 96 kHz range, final export and analyses with both
truncated and automatic tails. The gate hashes each analysis tap independently
and checks the inputs and stored report for all six
[analysis queries](../../scripts/verify-analysis-queries.mjs). It also
tests buses, aliases and individual source nodes, including invalid
arrangement outputs. Separate checks cover editor pages, seeks and full
playback through the last effect tail. Live tests verify every packet at
all three sample rates and vary packet sizes across DSP block boundaries.
The [wire tests](../../scripts/verify-blood-errors.mjs)
vary required and optional fields, types, nulls and unknown keys in actual
project records. They check the result or error code, including legal
omissions. Some IR fixtures intentionally omit sample assets. The gate
requires matching refusals for these. It then
[imports test WAVs](../../scripts/verify-native-projects.mjs) in four
encodings, recompiles all eight scores with their real sample identities
and runs them again. Two additional projects exercise the compiled
Glasshouse and Double Take effects with time-varying parameters. A
percussion score checks decay on gated instruments and metallic noise
inside a filtered, multi-source voice graph. Two more scores cover overlapping
choke ramps, the last frame of a sample release and the gate and envelope
controls inside a voice graph. A sparse arrangement repeats a pitch with
different lengths across a section overlap and fade. This exercises the
[shared oscillator prefixes](native/band_cache.blood) and checks that
[placement buffers](native/voice.blood) preserve absolute frame positions.
A grouped drum bank checks the order of addition in live playback. Each
authored input is summed before it reaches its bus. Offline rendering
keeps the original order of individual taps. [Arrangement tracks](native/tracks.blood)
keep only the spans they contribute and switch to a dense buffer if
overlapping placements would exceed the space for a full track.
After slot allocation, the engine can skip a one-shot graph's remaining
tail if every output path has reached exact floating-point zero.
It never infers silence from a filter input.
A standalone graph that multiplies a sine wave by zero checks the sign
bit of silent samples. Playback passes graph output straight through.
The waveform query adds that output to a buffer of positive zeros.
The reference hashes cover both behaviors.

The [Wasm gate](../../scripts/verify-blood-web.mjs) builds both engines
and loads them through the studio adapter in Node. It compares raw f32
master and stem digests, PCM24 WAVs, measurements, diagnostics and editor
metadata for the same projects. A sample-dependent score must return the
same unsupported-source code on both sides. The separate Chromium test
exercises the isolated worker, UI and comparison to native output.

Use the SDK's named tags for EQ bands and ducking sources. Both engines
also decode integer variant indices for these two nested record types.
The wire tests check them separately from strings containing digits.

See [performance tests](../../benchmarks/blood/README.md)
for full CLI, playback, native and browser timings.

## Switch the default, then retire Rust

1. **Keep a reference per host.** While both executables are available, run
   `npm run test:parity -- --record reference.json`. This runs the full gate
   and writes a new file only after comparison succeeds. Also run
   `npm run test:parity:web -- --record web-reference.json`. Archive both with
   the source revision, compiler versions, host information and benchmark
   reports. Replay on a matching system library and CPU platform.
2. **Rehearse without Rust.** Run
   `npm run test:standalone -- --full --web-replay web-reference.json --replay reference.json`. The
   script builds a disposable checkout without Rust engine sources or
   prebuilt binaries. It blocks Cargo, rustc and rustup, builds and installs
   the opt-in package offline, changes only the disposable default, and
   repeats with no backend environment override. With `--full --web` it runs
   the Chromium studio and Companion panel tests. `--web-replay` implies `--web`.
   Omit both web options in native-only environments. Omit the replay
   options if you have no saved references.
3. **Flip one setting.** Change `defaultBackend` in
   [engine-backend.ts](../../packages/sdk/src/engine-backend.ts) to `"blood"`.
   Rebuild the SDK, both native binaries and the web studio. The
   [release plan](../../scripts/engine-ci.mjs) stages both backends while
   `engine/Cargo.toml` exists. Keep `AUDIOCODE_BACKEND=rust` available for
   rollback while checking real projects and device playback.
4. **Remove the reference implementation after acceptance.** Keep
   `engine/blood`, `engine/native`, `engine/tests/fixtures` and the Blood
   notices. Remove `engine/src`, `engine/crates`, Cargo files, Rust-only
   tests, build branches, Rust package entries and the legacy web ABI.
   Package from a clean checkout so no stale `audio-engine` is included.
   With Blood as the default and no Cargo manifest, CI skips the Rust toolchain.
   The Apple silicon runner builds both Mac slices and both are tested on
   their respective hosts.
   Retire the paired benchmark and comparison modes when a live reference is
   no longer required. Keep `npm run test:parity -- --replay reference.json`
   and its web counterpart alongside the regular suites. Retain the
   separate Rust guest authoring step if users still build `.rs` effects.
