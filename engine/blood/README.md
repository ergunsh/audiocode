# Blood graph DSP

The optional Cargo feature `blood` links [Blood 0.0.23](https://github.com/anomalyco/blood/releases/tag/v0.0.23)
into the native engine. The CLI, SDK, IR and checkpoint formats stay the same.
This is the first stage of a migration. The default engine and release builds
still use Rust. Blood is pre-alpha and the feature is for local evaluation.

## Try it

Follow the [source build instructions](../../README.md#build-from-source).
Use a native Linux x86-64 or arm64 host with glibc and Clang 16+, or Apple
silicon with macOS 15+ and Xcode Command Line Tools. The initial verification
platform is Linux x86-64. Cross-compilation and Wasm builds use the default engine.

Install the [Blood toolchain](https://github.com/anomalyco/blood#get-started)
with the installer's `--version 0.0.23` option. Make sure `blood` is on PATH
before building. From the repository root run

```sh
npm run build:engine:blood
npm run test:engine:blood
npm run test:smoke -- --blood
```

The build produces the usual `engine/target/release/audio-engine` executable
with Blood linked statically. To select it explicitly for an existing project,
export `AUDIOCODE_ENGINE="$PWD/engine/target/release/audio-engine"` from the
repository root. Run `npm run build:engine` to replace it with the Rust build.
Ordinary `npm run build` and `npm run test:smoke` also rebuild the Rust engine.

The engine test command runs the Blood unit tests, compares Rust and Blood
graph processors directly, then runs the full engine suite with the feature.
The comparison hashes raw f32 bytes and serialized checkpoints across empty,
partial and full blocks, including resumes. It bypasses the render cache.
When manually comparing CLI results, use separate fresh artifact roots to
avoid a cache hit masking differences.

## Port boundary

| Graph nodes | Blood implementation |
| --- | --- |
| gain, pan, mix, multiply, multiply-scalar, multiply-control | [routing.blood](routing.blood) |
| oscillator, including band-limited saw, square and triangle | [oscillator.blood](oscillator.blood) |
| white, pink, brown and blue noise | [noise.blood](noise.blood) |
| svf12, all four modes | [filter.blood](filter.blood) |
| delay, including fractional reads, and direct FIR convolve | [history.blood](history.blood) |

Rust validates parameters, resolves controls in frame order, prepares static
harmonic weights, seeds noise, owns the buffers and serializes state. Blood
processes borrowed planar slices synchronously. Output length sets the active
frame count. Kernels retain no pointers, allocate no sample buffers, and use
the host math library for the same trigonometric and power operations as Rust.
A zero status indicates refusal or a trap. The host checks it immediately
and propagates an engine error. Status 1 means success and 2 reports
non-finite convolution output.

[build.rs](../build.rs) builds a static archive in Cargo's output directory
and generates Rust slice wrappers from the matching header. To port another
node, add a typed `ac_` export, select it in the processor with the feature,
and add a case to [kernel_tests.rs](../src/dsp/kernel_tests.rs). Keep the
reference path until PCM, checkpoint, failure and performance tests pass on
each supported host.

Remaining work includes the other graph nodes (sample playback, DC, impulse,
saturation and clipping), instrument voices, effects, analysis, scheduling,
render planning, assets and the process boundary. The C++ stretch adapter and
custom Wasm processor host are unchanged. Before enabling Blood for distribution,
verify the target CPU baseline, runtime notices, and real-time performance on
each release platform.
