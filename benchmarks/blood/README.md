# Rust and Blood render benchmarks

See the [measured baseline and optimized results](results.md) for all three sample rates.

Run `npm run bench:blood` from the repository root after [installing the toolchains](../../engine/blood/README.md).
Use a quiet machine on AC power. Budget a few minutes for two initial release
builds. To change the sample rate or number of pairs, run for example

```sh
npm run bench:blood -- --rate 96000 --pairs 30
```

The default command measures the toolchains' normal release settings.
On x86-64, [Blood defaults to x86-64-v3](https://github.com/anomalyco/blood/blob/v0.0.23/docs/blood-defaults.md#cpu)
and Rust normally targets baseline x86-64. To compare the implementations
without giving only Blood the newer instruction set, leave Rust target flags
unset and run

```sh
for rate in 48000 96000 44100; do
  BLOOD_CPU=generic npm run bench:blood -- --rate "$rate"
done
```

The runner compiles the SDK and builds the locked engine twice from one
checkout with the repository's release profile. It snapshots Cargo's outputs,
checks the feature sets and rejects identical binaries. Cargo's normal
release path ends up pointing to the Blood build. Run `npm run build:engine`
to switch it back. The benchmark uses disposable projects and retains
`report.html`, `report.md` and `results.json` in a new `.audio/benchmarks/blood/run-*` directory.
The JSON includes the revision, toolchains, executable hashes, IR hashes,
options, work counters, paired samples and interval estimates. To compare
reports offline, open the HTML file or combine several runs with

```sh
node benchmarks/blood/combine.mjs path/to/48k/results.json path/to/96k/results.json > comparison.html
```

## What is timed

The primary comparison is **CLI elapsed time**, from spawning the native engine
to receiving its complete output. It includes process startup and cache
maintenance. SDK compilation, project generation, asset import, reading back
the WAV for verification and cleanup are outside that timer.

The engine's opt-in `AUDIOCODE_EXECUTION_AUDIT` supplies stage durations and
peak process RSS. On Linux the audit reads `VmHWM` from `/proc/self/status` to
exclude the Node launcher's memory. The getrusage fallback may include
pre-exec memory. Process CPU is user plus system time up to publication
in the fresh engine process. DSP CPU covers that stage only. Both sum all
threads, so CPU can exceed elapsed time. DSP includes graph dispatch, Rust control evaluation,
cross-language calls and routing. Measurement and encoding includes hashing
and manifest preparation. Publication includes file writes. Throughput divides
emitted audio duration by the measured duration, including any preroll
in the denominator.
Cache hits do no DSP. A graph result measures the whole workload and cannot
attribute a difference to a single instruction, compiler or language.

| Case | Workload |
| --- | --- |
| tone | Half-second 440 Hz tone with gain |
| routing | 24 branches with signal and scalar multiplication, gain, equal-power pan and summation |
| noise | 16 seeded streams covering all four noise colors |
| oscillators | Band-limited saw, square and triangle at fixed frequencies |
| automation | Per-frame amplitude, pan and fractional delay modulation |
| filters | 12 state-variable low-pass filters in parallel |
| convolution | Direct stereo FIR with a 128-frame impulse recorded at 48 kHz |
| preview, export | Same three-second oscillator, noise, impulse, filter and feedback delay graph. Preview uses f32, export uses PCM24 and full analysis |
| range | 300 ms of that graph starting at 2.15 s |
| voices | Instrument chord running the existing Rust voice engine as a control |
| preview-hit, export-hit | Repeat the corresponding render on its own populated artifact root in a fresh process |

## Routing diagnostics

Run `BLOOD_CPU=generic npm run bench:blood -- --suite routing` for the
48 kHz follow-up. It repeats the parallel routing graph, then exercises
seven two-second chains. Each applies the same operation 24 times in series
to an attenuated sine. Serial nodes keep the compiler from collapsing
identical parallel branches. The mix adds a constant signal, the multipliers
use a signal, scalar or envelope, and the panners use a fixed position with
either linear or equal-power gains. The panning chains become very quiet
and use floating-point output to retain small values.

These are deliberately concentrated workloads. Use their DSP times to
prioritize profiling. Individual chain times cannot be added to predict
the parallel graph's performance.

## Reading the comparison

At each rate, both builds render the same canonical project and options with
seed zero. Each fresh run gets an empty artifact root except for any imported
asset. The OS file cache stays warm. Two warm-up pairs precede the measured
pairs (default 20, even counts from 6 to 200). Workload order rotates each
round. Execution order alternates within each workload. The benchmark fails
on unexpected cache state, mismatched work, PCM, measurements or WAV bytes.
Render identities include the executable hash and are expected to differ.

For each pair the change is `100 × (Blood / Rust − 1)`. The report gives the
median of those changes, which can differ from comparing the two standalone
medians. Negative time changes favor Blood. The central binomial interval
uses the sixth and fifteenth sorted changes at 20 pairs (95.86% coverage
under independent, continuous sampling). A result is labeled lower or higher
only when the entire interval lies below −5% or above +5%. Unclear does
not establish equivalence. Treat intervals as pointwise, especially when
exploring many stages. Repeat promising results on target hardware and watch
for movement in the Rust-only control before drawing conclusions.

Run `node verification/blood-bench.test.mjs` to test the statistics and cache checks.
