# Samples, clips and source queries

## Stock sounds

Use the installed CLI in the project. No network or account is required.

```sh
npx --no-install audiocode samples stock
npx --no-install audiocode samples stock piano C4
npx --no-install audiocode samples stock hard techno kick
npx --no-install audiocode samples stock ingredients A1
npx --no-install audiocode samples add club keys/grand
```

`stock` returns sounds, matching editable score paths in `recipes`, the WAV
directory and a local browser path. Search matches all words across names,
descriptions, root notes and tags. Search by role, such as `kick attack`,
or style, such as `gabber`. The browser plays the original WAVs, offers
the scores and copies sound selections into a music request. Previewing
leaves the project alone.

`add` accepts exact names or whole groups in one call. Choose from
`club` (house and techno), `dust` (breakbeats), `room` (acoustic drums),
`hands` (percussion), `bass`, `keys`, `tone` (mallets, harp and sax),
`air` (pads and transitions) and `ingredients` (isolated layers). Run it
once from the project directory
before writing the music. For another entry use `--project path/to/score.ts`.
Repeat imports are safe. Existing names with different contents are refused.
Keep the imported assets and lockfile alongside the score.

Use the returned player expressions. For example, `s(player(sample("club/kick"))).pattern("x*4")`
triggers a kick. Play a melody with
`note("E4").sound(player(sample("keys/grand"), { rootNote: pitch("C4") }))`.
Root notes describe recorded pitch. Pick the nearest recording for a natural
register. Longer notes will still end when a one-shot runs out of audio.

See [sound design](sound-design.md) for kick and percussion recipes that
use `ingredients`. Try [Side Street](../recipes/stock.ts) for piano house or
[Neap Tide](../recipes/tide.ts) for a quieter arrangement. Each score's
first two lines give its exact import command. Copy the score into your
own project before running it.

## Your own recordings

Only WAV import is supported. From the project directory:
`audiocode samples import path.wav --as drums/kick --json`.
Bind executionContext: projectContext(import.meta.url). The installed project
constructor has no assetRegistry option; sample lookup uses that context's
.audio/manifest.lock. Programmatic import uses registry(context.projectRoot).
Use sample("drums/kick"), never an absolute asset path in music source.
SampleRegistry.list/exists/entries are asynchronous. characterize is NOT
implemented; the import characterize option is currently ignored. Obtain
measurements through a normal render with intent: analysis or export instead.

Buffer trim defaults threshold -60 dBFS, head/tail true; reverse/slice/fade are
immutable. Buffer has no synchronous decoded hash/duration; await
bufferInfo(project, source). sliceToTransients(project, buffer) uses real native
energy flux, default sensitivity .5 and minGap 50 ms, at most 4096 slices.
Silence/no onsets returns []; queries do not write a mix WAV.

player(source) defaults one-shot/sinc. Pitched events require rootNote; unpitched
triggers retain source pitch. Gated mode honors NoteOff; one-shot ends naturally.
region is post-transform source seconds. Explicit forward loop requires gated
mode; crossfade defaults zero and may consume at most half the loop. An ADSR
release continues looping until its finite end. No implicit sample looping.

Clip operation order: source range, reverse, rate, stretch, independent transpose,
fades, gain. rate changes pitch and time together; transpose preserves duration.
.stretch requires duration or sourceTempo. Omitted duration follows verified
source geometry. Explicit duration truncates/pads without looping when not
stretching. Fades cannot exceed the timeline window. Source ranges must fit.
Prepared clip workspace cap 256 MiB; oversized requests fail RESOURCE_LIMIT.

Run recipes/prepare-sample.mjs in an owned project to synthesize/import a WAV
through the installed engine; then copy recipes/samples.ts beside it and build.
Keep the source and .audio/manifest.lock/.audio/assets for reproducibility.
