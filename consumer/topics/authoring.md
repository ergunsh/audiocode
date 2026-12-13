# Create a track from scratch

## Open the first sketch

1. Read the generated AGENTS.md. Adapt the [sample-free sketch](../recipes/sketch.ts)
   or starter into an original 2–4 bar idea in `audiocode.project.ts`.
   Set `export const songTitle` and give the listener a distinctive motif or
   rhythm. Preserve any existing song on resume.
2. Run `npm run check` and `npm run build`. Fix errors, then immediately
   open the [visible companion](dev.md). Confirm the song and enabled Play
   control. Tell the listener they can press Play and loop it.
3. Keep the same tab and server open. Continue composing without waiting
   for feedback. Save private auditions, custom sounds and the full
   arrangement for this stage.

## Develop the track

Use `npx --no-install audiocode` inside the project. For side-effect-free help
use `audiocode help init`. The command `init help` creates a folder named help.
Refine the [sound design](sound-design.md) and name the parts the listener can
point to. In constant 4/4, seconds equal bars × 240 / BPM, plus any release or
effect tails.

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

Check and build the developed score again. Verify the intended tempo and
form in the same visible companion.
If playback stalls after Play, check readiness and visible diagnostics before
retrying. A moving clock alone cannot tell you how it sounds.

For a requested export use `npm run export -- --summary` and inspect the WAV,
clipping, peak and available loudness. See [measurements](execution.md) for
unavailable metrics and full manifests.
