# Build, export, measurements and cache

For music authoring, build and open the visible companion first. Final export and
its measurements are a separate action when the human requests an audio file.

Use `audiocode check [tsconfig.json] --json` for TypeScript diagnostics using the
bundled toolchain without evaluating music code. Then use
`audiocode build [project] --json` before rendering and check its ok value.
`audiocode render master [project] --intent export --quality final --json`
produces native audio and full measurements. Export explicitly: default render
intent/quality is preview, not a final export. Encoding defaults wav-f32;
--encoding wav-pcm24 chooses 24-bit. Rates: 44100/48000/96000. Default seed 0.
Current CLI render flags: --range all|seconds:start..end, --sample-rate,
--quality, --intent, --seed, --encoding, --tail auto|truncate|ms:duration, --summary, --json.
Use each flag once. Unknown flags (including --stem, --state-accuracy and
--preroll), duplicate flags and invalid option values fail before the project
loads. Use a safe integer seed, nonnegative second bounds in ascending order,
and a tail of at most 3600000 ms. For a bus render, supply its name as the
target in place of master. There are no measure/estimate/explain/sweep/daemon
CLI commands. Discover SDK options via `audiocode docs RenderOptions`.

Direct SDK: await build(project), compile(project), render(project,"master",opts).
CompiledProject has render and estimate; inspect its current declaration.
Exact is default. The current SDK does not expose a stateAccuracy/preroll option; all requests
are exact. Partial exact
requests restore admitted checkpoints or replay origin; limiter finalization
may require the complete project. Explicit subranges default truncate, all
ranges default automatic finite tail. These costs are not a latency promise.

Results give path, manifestPath, renderHash, nativePcmHash, encodedFileHash,
measurements, cache hits/misses, cached, diagnostics and temporalAccuracy.
Use immutable render manifests for provenance, never latest links. Warm exact
requests reuse verified objects; a local audible edit must change PCM. Filesystem
roots/source formatting do not enter audio identity. No quota/GC or arbitrary
subgraph reuse is promised. freeze establishes a deliberate lazy cache boundary.

Preview has basic peak/true peak/crest/clipping. Analysis/inspection/export add
loudness, spectrum, stereo, RMS and transient facts. Read metric status/reason;
null means unavailable (silence/short material), never replace it with a floor.
No public measure() export exists. Read render(...).measurements.

SDK-only estimate is read-only planning, not a time promise. contributors,
spectralOverlap, occupancy, transients, dynamics, phaseCorrelation read immutable
analysis/inspection captures, never render implicitly. Current coverage is
routed direct inputs and named bus/master boundaries, not every instrument's
post-output tap. Pass explicit project, renderHash and contained range. Duplicate
appearances can be ambiguous; missing/short/silent data stays typed unavailable.
These are factual measurements, not causal blame or perceptual judgment.
recipes/analyze.mjs demonstrates export and analysis against groove.ts.

For a requested export handoff, use `npm run export -- --summary` or append `--summary`
to the explicit render command. It returns paths, hashes, diagnostics, cache
status, peak/clipping and available loudness/stereo/transient summaries without
large time series. `manifestPath` retains the complete measurements; this flag
changes output presentation only, never rendering or measurement computation.
Unavailable metrics retain their status/reason/null values.
