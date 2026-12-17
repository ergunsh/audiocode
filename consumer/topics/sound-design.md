# Design a sound for the track

For a new track, [open the original sketch](authoring.md) before exploring
sounds or running private auditions. While the sketch loops, choose the
part that gives the music its identity. Design its sound as part of the
first draft, even when the listener only described a mood or genre.

## Shape the defining part

Translate the brief into an audible detail. What starts the note, what
holds it together, and what changes as it fades? For a rhythm-led track
that might be how a kick gives way to the bass. For a sustained chord
it might be how the voices drift apart.

Build that detail into a [new instrument](#build-or-isolate-a-part) or
shape sampled layers with different envelopes, tuning or processing.
Use the recipes for techniques. Choose the sources and timing for this
particular phrase. Keep stock sounds that already fit the music and
honor any instruments or recordings the listener requested.

[Compare the same bars](#hear-the-same-bars-after-an-edit) with the
groove playing. Hold the notes and backing steady so you can judge the
sound. Adjust what gets lost or sticks out, then develop the arrangement.
Use the take note to point out the audible change.

If the listener wants to explore, let them try the sound in context.
Compose a [listening Canvas](foundations.md#listening-canvas) around the
musical question. The listener can combine changes across the score, save
several variations and compare them by ear. [Window Seat](../recipes/variations.ts)
uses a pad, texture switches, harmony options, a melody grid and a curve.

## Find ingredients

The starter sounds are placeholders. Search the [offline library](samples.md)
by style and role. For example, run
`npx --no-install audiocode samples stock kick tail`. Read the matching
score in `recipes` and choose the layers yourself. Run its line 2 import
command with the installed CLI if you copy the score into the project.
The first bar of each kick study is a reference. Use the rebuilt sound in
the track and leave the comparison bars out.

## Build a drum from ingredients

Start with one attack and one body. Listen with the bass playing. If the
attack disappears under distortion, route it around the distortion. If
the next hit loses weight, shorten the tail. Change one layer at a time.

- [Hammer](../recipes/hammer.ts) cuts `club/drive` short, adds
  `ingredients/skin` and moves `ingredients/pulse` behind the hit. Adjust
  `off` to place the swell and the `concrete` send to change the room.
- [Rivet](../recipes/rivet.ts) holds `tick` and `punch` fixed while
  the body changes. Edit the sine's pitch curve and `level` for a new
  drop and decay, or play `ingredients/dive` and `ingredients/rasp`
  together at the same pitch. Try less rasp before raising drive. The
  boost between distortion stages controls which harmonics come forward.
- [Metal and wood](../recipes/percussion.ts) builds a break from raw
  layers. Two different cuts of `hiss` make closed and open hats. Delay
  the snare wires a few milliseconds behind the wood knock.

Use the returned root notes. Play a pitched layer higher and it will
also finish sooner. Untuned attacks can stay at the original rate.

## Hear the same bars after an edit

Run `npm run audition -- 2 2` for two bars starting at bar 2. Listen to the
returned `wav` in stereo. For an edit, change one thing, run the returned
`compare` command and listen to `comparison.wav`. The earlier take plays
first, then a quarter-second gap, then the edit at `secondAt` seconds.
Constant gains match loudness with peak headroom. Short edge fades apply
only to the pair. The score and its levels stay untouched.

To get the same WAV and measurements without npm startup, invoke the
installed recipe directly from the song folder. An agent with audio input
can read the JSON and send the file at `wav` to its audio tool in one call.

```sh
node node_modules/audiocode/dist/agent-docs/recipes/passage.mjs audiocode.project.ts 1 2
```

For a local reference, choose a comparable section by ear, such as a busy
drop against a busy drop. This example compares four bars from bar 33 with
the same duration starting 53.824 seconds into a file.

```sh
npm run audition -- 33 4 --reference "/path/to/track.mp3" --at 53.824
```

The reference plays first at its original tempo. The offset defaults to
zero. Use a local WAV supported by AudioCode, or MP3 or FLAC with FFmpeg on
PATH. The reference stays outside the project's sample registry.

- `balance` and `comparison.firstBalance` describe the original audio.
  Check true peak, clipping, dynamics, stereo and band levels.
  `comparison.matchedDeltaDb` is the current mix minus the first take
  after loudness matching. A positive 60–120 Hz difference means more
  energy there. A missing measurement is `null`.
- Append `--inspect` for a problem that needs a closer listen. Keep the
  range short. Capturing mixer inputs can take time. Read `inspection.report`
  for each tap's address, transients, loudness and 50 ms RMS windows every
  10 ms from the passage start. `lowPass120Hz` shows the 10th and 90th
  percentiles of RMS levels after low-pass filtering. With a comparison,
  `matchedLowPass120HzDeltaDb` shows how those levels changed. A rise in
  the quieter windows can suggest bass lingering between kicks. Listen for
  it and check the timing before shortening a tail.
- To trace a band, pick a bus from `inspection.buses` and append
  `--bus main --band 20-120` in place of `--inspect`. Read
  `inspection.contributions` for the relative energy of direct inputs
  before summing. The shares do not predict the result of muting a part
  through processing. Avoid counting a bus and its own inputs twice.

For other entries or older scripts with this package, run
`node <path-to-passage.mjs> project.ts 2 2` using the installed
[passage recipe](../recipes/passage.mjs). Append the first `renderHash` to
compare revisions of the same range. Both takes need measurable loudness.
The engine can replay earlier audio to recover effect tails.

Use an available audio input to hear the result. If you only measured it, say
so. Choose a take and keep moving. When taste is the open question, give the
listener the short comparison and name the part. Keep the visible preview open.

## Build or isolate a part

- Use `instrument(ctx => ...)` for a new attack on each note. Try velocity on
  filter cutoff, changing pulse width or a quiet detuned layer.
- Use `player(signal.freeze({duration: ms(500)}), {mode: "one-shot"})` to bake
  delay or saturation. Set `rootNote` for pitched playback. Higher notes run faster.
- See [palette.ts](../recipes/palette.ts) for FM, ring modulation, formants
  and resonators. An LFO following note pitch can fail with UNBOUNDED_CONTROL.
  See [synthesis](synthesis.md) for voice limits.
- For a suspect attack, decay or level, run
  `node <path-to-audition.mjs> ./sounds.ts bass` with the installed
  [solo recipe](../recipes/audition.mjs). Omit the name for all exported
  instruments. Optional exports `auditionNotes = {bass: "F1"}` and
  `auditionDurations = {bass: 2}` set pitch and held beats. Check the WAV
  and measurements. Very short sounds can lack a loudness reading.
