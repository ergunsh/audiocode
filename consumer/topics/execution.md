# Build, export, measurements and cache

Use the visible companion for listening while you write music. Run a final
export when the listener requests an audio file.

Run `audiocode check [tsconfig.json] --json` for TypeScript diagnostics without
evaluating the score. Then run `audiocode build [project] --json` and check
its `ok` value before rendering.

## Choose a render intent

Use `audiocode render master [project] --intent analysis --json` or
`await render(project, "master", { intent: "analysis" })`. The same intents
apply to `CompiledProject.render` and the SDK's read-only `estimate` planner.

| Intent | Measurements | Mixer captures | If the master exceeds its ceiling |
| --- | --- | --- | --- |
| `preview` (default) | Basic | None | Warn |
| `analysis` | Full | Inputs, bus and master taps | Warn |
| `export` | Full | None | Fail |

Basic measurements include peak, true peak, crest factor and clipping.
Full measurements add loudness, spectrum, stereo, RMS and transient data.
Read `result.measurements` and each metric's status and reason. A null value
means the metric is unavailable, for example on a silent or short passage.

For a requested 24-bit WAV, use `npm run export -- --summary` in a generated
project or `audiocode render master [project] --intent export --encoding wav-pcm24 --summary --json`.
The default encoding is `wav-f32` even for export. The summary keeps paths,
hashes, diagnostics, cache status and key measurements. The complete report
remains in `manifestPath`.

## Render a passage or a bus

Supply the bus name in place of `master`. For example, render a two-second
passage with `audiocode render drums --range seconds:2..4 --json` if the score
defines a `drums` bus. Exact partial renders restore a checkpoint or replay
from the start. Limiter finalization may need the complete project.

- `--range all` uses an automatic finite tail. Explicit ranges default to
  `truncate`. Override with `--tail auto`, `--tail truncate` or a duration
  such as `--tail ms:250` up to 3,600,000 ms.
- `--sample-rate` accepts 44100, 48000 (default) or 96000. The default
  `--seed` is 0. Supply a safe integer for a reproducible variation.
- Use each flag once. Unknown flags including `--stem`, `--state-accuracy`
  and `--preroll`, duplicates and malformed values fail before the score loads.
  Run `audiocode render --help` or `audiocode docs RenderOptions` for details.

## Compatibility and cached results

`inspection` is an alias for `analysis`. Equivalent new requests share the
same render hash, manifest and captures. Query existing inspection hashes
with the original project's matching engine build while the cache objects
are available.

Omit `--quality` for normal use. Export selects `final` and other intents
select `preview`. Explicit quality stays part of the render identity for
existing projects. Export rejects `--quality preview`. Clip time stretching
has its own audio setting, for example `clip.stretch({ quality: "final" })`.

Use the immutable `renderHash` and `manifestPath` for comparisons. Results
also include `path`, `nativePcmHash`, `encodedFileHash`, `cached`, cache
hits and misses, diagnostics and `temporalAccuracy`. Filesystem roots and
source formatting do not change audio identity.

The SDK queries `contributors`, `spectralOverlap`, `occupancy`, `transients`,
`dynamics` and `phaseCorrelation` read recorded analysis taps without
rendering. Pass the original project, render hash and a range inside the
capture. Taps cover routed direct inputs and named bus and master boundaries.
Duplicate inputs can be ambiguous. Missing, short and silent data return
typed unavailable results. See `recipes/analyze.mjs` for an example.
