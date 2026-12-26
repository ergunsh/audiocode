# Rendering benchmarks

Does a complete Blood implementation make AudioCode faster? Run paired
release builds on a quiet machine. Compare the time users wait for a finished
render, the cost of each pipeline stage and the latency of individual live
operations. See [measurements](results.md) and the [engine guide](../../engine/blood/README.md).

## Run a comparison

Install both toolchains and fetch the locked dependencies. At the repository
root, start with the correctness gate and the CLI benchmark.

```sh
npm run test:parity -- --full
npm run bench:blood
```

The default is 20 measured pairs at 48 kHz, plus two warm-up pairs for each
case. Choose an even number of pairs from 6 to 200. Lower counts are useful
for a trial. Both browser suites need `agent-browser` and Chromium.
The Web studio also needs the `wasm32-unknown-unknown` Rust target and
`wasm-ld`. Run `npm run test:parity:web` before measuring the studio.

```sh
npm run bench:blood -- --case double-take --rate 96000 --pairs 6
npm run bench:blood -- --suite live
npm run bench:blood -- --suite e2e --audit
npm run bench:blood -- --suite web
npm run bench:blood -- --suite companion
npm run bench:blood -- --suite pipeline
npm run bench:blood -- --suite routing
```

The `e2e` and `live` suites default to production wall timing with execution
counters disabled. Add `--audit` for instrumented timings. The native
`pipeline` and `routing` suites include the audit by default. Use `--no-audit`
to time them without counters. The browser suites run without execution counters.

The standard matrix runs the six suites above sequentially. This takes hours.
The native runs cover 48, 44.1 and 96 kHz. Each rate has production CLI
and live runs, separate profiled CLI and live runs, the native pipeline
and the routing cases. The Web studio and Companion each run at 48 kHz. Use `--rate 48000`
to select a single native rate or `--no-web` to omit both browser runs.

```sh
npm run bench:blood:matrix -- --pairs 30
```

The runner prints the new matrix directory before starting. Resume an
interrupted run with the same build and host settings. Verify a finished
directory with just Node.js. The verifier checks the per-run file digests,
recomputes summaries from paired samples, checks the order balance and
compares inputs and audio between production and instrumented runs.
A job appears in the matrix only once its JSON, HTML and Markdown files
are complete. Resume skips complete jobs and restarts an interrupted job
from its warm-up. It checks the CLI and the built SDK and Companion runtime
digests, including scripts, JSON, HTML, styles and fonts. Keep the same
source checkout, CPU affinity, compiler settings and browser for the run.

```sh
node benchmarks/blood/matrix.mjs --resume .audio/benchmarks/blood/matrix-EXAMPLE
node benchmarks/blood/matrix.mjs --verify .audio/benchmarks/blood/matrix-EXAMPLE
```

A complete matrix has combined `report.html` and `report.md` files,
a machine-readable `overview.json`, the requested `plan.json`, a digest
list in `matrix.json` and one subdirectory per run. Keep these files together.
The offline dashboard opens on one pass through each group. Select a group
to see individual workloads. Select a profiled run to inspect its stages.
Live and Companion reports include tables of packet overruns and gaps.

An individual run prints the path to a new
`.audio/benchmarks/blood/run-*/` directory containing `results.json`, a
Markdown report and a self-contained HTML report. The JSON retains each
observation, which backend ran first, input and binary hashes,
executable or module sizes in bytes, settings, versions, revision and host
information. Combine saved results offline.
The command accepts results files, individual run directories and full matrix
directories. It verifies each matrix, keeps its statistics independent and
adds an experiment selector when comparing multiple matrices or a package.
The HTML contains summary statistics. Keep the JSON files for later checks.

```sh
node benchmarks/blood/combine.mjs path/to/48k/results.json path/to/96k/results.json > comparison.html
node benchmarks/blood/combine.mjs path/to/matrix path/to/single-cpu path/to/package > experiments.html
```

To control for parallelism on Linux, also try a native matrix pinned
to one available CPU. Pinning the launcher constrains both child engines.
Choose a CPU from `Cpus_allowed_list` in `/proc/self/status`.

```sh
BLOOD_THREADS=1 taskset -c 0 npm run bench:blood:matrix -- --rate 48000 --no-web --pairs 20
```

## Test a release archive

Run the additional [package workflow](package.mjs) with a trusted npm
archive containing both engines for the local host. The benchmark installs
it offline in a private directory. It clears `AUDIOCODE_ENGINE`, switches
`AUDIOCODE_BACKEND` and verifies the selected executable's digest against
every output manifest. It uses the SDK and CLI from the install. This command needs
Node.js 24+, npm, Git and the source checkout. It works before building the
SDK or installing either engine toolchain.

```sh
node benchmarks/blood/run.mjs --suite package --archive /path/to/audiocode.tgz --pairs 30
```

This separate comparison uses the [Stillwater preparation script](../../scripts/prepare-stillwater-example.mjs)
and the [30-second project](../../examples/stillwater.ts) at 48 kHz. The
first step renders three sources through the SDK and imports the resulting
PCM24 files. The second runs the documented CLI export. Each pair uses
fresh project copies with empty registries. The timer includes both steps
and their process lifetimes. Installation, copying and verification are
excluded. The runner compares all four native sample buffers, WAVs,
measurements, project hashes and the three registry entries. The archive
digest identifies the tested build. The recorded Git revision describes
the benchmark code.

## What the timer includes

| Suite | Start and stop | Workloads |
| --- | --- | --- |
| [`e2e`](projects.mjs) | Launch `node dist/cli.js render` through CLI exit, including project evaluation, compilation, native engine startup, rendering, publication, cache maintenance and JSON output | Short tone, Tune in full and as a range, routing export and analysis, effect automation, nonlinear oversampling, stretch and pitch, Glasshouse and Double Take. Four repeat requests use the preceding render's cache. |
| [`live`](live.mjs) | Launch a Node SDK client through a verified 75 ms packet, then time 20 consecutive 100 ms requests, a save and the first edited packet, and a seek to 550 ms and the following packet | Tune, Routing, Glasshouse and Double Take. Each session applies a real source edit. |
| [`companion`](player.mjs) | Trusted Play click in the loaded Chromium player through signal onset on the Web Audio clock, including native rendering, HTTP, decoding and scheduling | Tune, Routing, Glasshouse and Double Take. The observer follows two seconds of playback and measures gaps between scheduled sources. |
| [`web`](web.mjs) | The studio's `renderScore` call through returned master, stems, WAV and editor data, including sandbox, worker, TypeScript compilation, Wasm initialization and rendering | Tone, Beat, Tune and Routing in one Chromium session at 48 kHz. Runtime assets are warm. Each render starts a new worker. |
| [`pipeline`](cases.mjs) | Spawn `audio-engine render` with canonical IR on disk through process exit | Tone, 24-branch routing, seeded noise, band-limited oscillators, automation, 12 filters, stereo convolution, preview, range with preroll, final export and chord voices. Preview and export also measure a cache hit. |
| [`routing`](cases.mjs) | The same native boundary, isolating graph operations | The routing workload and chains of 24 nodes for summation, three multiply modes, gain and two pan laws. |

The native matrix builds both release executables once per invocation,
copies them to a private directory and checks their digests before each run.
Resuming builds a new pair and requires the same digests as the completed runs.
The Blood build uses `BLOOD_CPU=generic` by default. Linux releases request
full LTO. Install matching Clang and LLD versions and check that `ld.lld`
is on PATH. The compiler can omit LTO when the linker is unavailable.
The raw settings record the requested mode. Keep `RUSTFLAGS` and
`BLOOD_CPU` unset for portable builds. To study thread scaling, set
`BLOOD_THREADS` explicitly and record the machine's CPU limits. The benchmark
selects each binary by absolute path. Before timing, the runner renders a
short tone in a private directory with each executable. It verifies the
build digest in the resulting manifest and records the engine profile hash.
Each timed render, SDK session and observed Companion excerpt must match
the selected profile. The probes never populate a timed project's cache.

Every cold request gets its own project and empty render cache. A hit repeats
the whole request in that same project. Cold refers to the application cache.
Filesystem cache, CPU frequency and other machine state can persist. Preparing
test inputs, importing the two synthetic clip sources, compiling the SDK and
checking output after each timer are excluded. Live timings include the SDK's
usual packet verification. The worker and SDK benchmarks stop before device
buffers, speakers, browser painting or network delivery. The Companion
benchmark includes the local server and Chromium. It stops at Web Audio
and runs in a fresh browser session with the default playback policy.

## Which results count

* The runner rotates case order and balances Rust-first and Blood-first
  within each workload. It discards two warm-up pairs. The release
  executables and Wasm modules must have distinct hashes.
* Native requests must match on native PCM, WAV, measurements, diagnostics,
  project hash and frame extents. The runner reads the actual WAV and
  unquantized cached stereo samples and hashes both. It checks the backend
  identity and the requested cache state. In instrumented runs, the engine
  must return fresh execution counters and the work counts must be stable
  within each engine. Scheduling and
  the number of skipped silent voices can differ.
* Every live session must agree on all 23 audio hashes and their frame
  boundaries, the original and revised project hashes, and the edit
  classification. The raw report includes every steady packet time. The p95
  is nearest rank within each session. A service time above 100 ms signals
  queue pressure. It does not by itself establish an audible dropout.
* Companion uses the [production observer](../../scripts/production-browser-observer.js)
  to check the native WAV against the browser decode. Request lengths can
  adapt to queue conditions. The first 96,000 contiguous stereo frames and
  the first sample at or above −80 dBFS must match across engines. Each
  source must run to completion. The reported onset uses its scheduled
  start and the offset of that sample. If a scheduled start is already
  in the past, the interval begins at the observed audio clock. Uncovered
  intervals longer than one sample are reported separately. These measurements include observation
  overhead and exclude physical output latency.
* Each Web render must return matching project identity, editor data,
  measurements, diagnostics, raw f32 master, stems and WAV bytes. The
  harness checks the reported master digest against the returned samples
  and records a SHA-256 digest for every stereo buffer on both sides.
  These comparisons run after the timers stop.

## Read the numbers

The primary result is the time to run the ten cold production CLI jobs
once each at 48 kHz. A win here can coexist with a regression on one job.
The matrix also [compares](overview.mjs) all individual production elapsed
times as a family. The standard matrix has 62 such comparisons across
three native rates and the two browser suites. CLI cache hits count as
separate jobs. For the SDK, elapsed time covers the whole client lifetime.
For Companion, elapsed time ends at signal onset.

For this family, the report divides the 5% error budget by the number of
comparisons using Bonferroni's method. At 30 pairs and 62 comparisons the
interval runs from the 6th to the 25th ordered change. This gives at least
95% simultaneous coverage assuming independent repeated pairs within each
workload. Different workloads may be correlated. Too few observations for
a finite interval give no verdict.

A separate comparison covers the five native stages of the same ten cold
48 kHz CLI jobs, with instrumentation on. Each round adds the jobs within
a stage. These five intervals use a separate Bonferroni adjustment for at
least 95% simultaneous coverage. They describe the profiled runs. The
primary comparison, other totals and individual run reports use pointwise
intervals. Other stage and resource measurements are exploratory.

Each engine's time is a median. The paired change is the median of
`100 × (Blood / Rust − 1)` computed **within each pair**. A negative change
means less time or memory. A ratio of displayed medians can differ. The
[statistics code](stats.mjs) uses a central binomial order-statistic interval
with at least 95% coverage for the population median under independent pairs.
At 20 pairs the interval spans the 6th through 15th ordered changes. A
result is lower or higher only when that entire interval clears a 5% margin.
Small or noisy results remain unclear. Zero denominators produce no percentage.

For one pass, the runner adds each backend's elapsed times within a round,
then computes the paired comparison of those totals. These results describe
running each included job once. Longer jobs contribute more time. Cold
requests and verified cache hits have separate totals. The report sums
individual stages, startup, the twenty steady packets, edits and seeks
the same way. It leaves out non-additive metrics such as peak memory
and packet percentiles.

The audit starts after native argument parsing. Command setup reads and
validates the inputs, hashes the project and reads the cache limit. Planning
resolves the target, prepares dependencies and verifies cache data. DSP
runs on a miss. Measurement and encoding include tap reports, output
hashes and the manifest. Publication writes or restores artifacts. A
hit includes validation and reconstruction under planning. The two
engines can distribute work differently within these boundaries.

CPU time sums user and system time across native threads. Peak RSS covers
the engine process. On Linux the probe uses `VmHWM`. The `getrusage` fallback may include pre-exec
memory. These metrics exclude the SDK launcher. The wall timer includes
process creation and shutdown. Individual stage medians need not sum to
the elapsed median. Throughput divides the emitted audio duration by the
measured duration, with any preroll still in the denominator.

Differences include the engine algorithms, work scheduling, runtime and
compiler. Repeat on the intended host with representative projects before
making a default change.
