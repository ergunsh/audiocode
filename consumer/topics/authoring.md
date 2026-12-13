# Create a track from scratch

Initialize with the installed CLI, then read AGENTS.md and only the relevant
installed topics. The default result is a visible playable preview for human
feedback; export only when the human asks for a file. `audiocode --help`, `audiocode help init` and `audiocode render --help` show
usage without creating files. `init help` is a request to create a project called
help, not a help command. Use `npx --no-install audiocode` inside the project.

Choose a tempo, meter, tonal center and a short form. Start with the defining
passage in [sound design](sound-design.md). Name the parts so the listener can
point to them. Plan section lengths in bars. In constant 4/4, seconds equal
bars × 240 / BPM, plus any release or effect tails.

Read declarations for supporting option types when needed; the symbol lookup's
`declarationPath` points at the full installed .d.ts file. Types alone do not
establish supported options: the topic's limits still apply.

Use [patterns](patterns.md) for note timing, velocity and panning.
See [arrangement](arrangement.md) for section clocks and the
[progression recipe](../recipes/progression.ts) for two-bar chords with gain
automation and a send. Use lowercase hyphenated section IDs like `distant-light`.

Route every authored layer exactly once through the dry mix, including transformed
variants. Send returns are extra wet paths and must reach master. Start with
conservative gain and inspect export peaks; a master ceiling is a checked limit,
not an automatic limiter. Automation uses project time unless explicitly voice
scoped. Express constant-tempo beat-to-ms conversion from the same tempo value
instead of scattering hard-coded timing values. Tempo maps require their own
clock conversion, not a constant BPM formula.

For samples, copy and run [prepare-sample.mjs](../recipes/prepare-sample.mjs)
inside the consumer project to synthesize/import a local WAV using AudioCode,
then use the samples recipe as a reference. A clip duration without stretch
pads/truncates; it does not loop. Keep asset bytes and manifest.lock.

Run the project TypeScript check and native build. Open the
[visible companion](dev.md) promptly and verify the intended tempo and form.
If playback stalls after Play, check readiness and visible diagnostics before
retrying. A moving clock alone cannot tell you how it sounds.

For a requested export use `npm run export -- --summary` and inspect the WAV,
clipping, peak and available loudness. See [measurements](execution.md) for
unavailable metrics and full manifests.
