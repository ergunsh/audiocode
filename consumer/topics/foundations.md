# Foundations

Use the installed package, not a future v1 reference. `audiocode docs` lists
families; `audiocode docs --search bass` searches current symbols/topics;
`audiocode docs RenderOptions` shows the actual installed declaration.
Each symbol also gives its declaration file for nested supporting types.
Type visibility is not proof that every option works: consult this release's
limitations before authoring. No project code or native renderer runs in lookup.

Use finite typed units: hz/khz, ms/sec, beats/bars/cycles, dB (gain), dbfs
(measured level), dbtp (true peak), cents/semitones/octaves, norm [0,1],
bipolar [-1,1], positive ratio/q/bpm. No lufs/lu constructors are exported.
Ranges are half-open, positions zero-based; bars follow the meter map.
Builders are immutable. Transforms drop explicit IDs: call .id after transforms.
IDs match [A-Za-z][A-Za-z0-9._-]{0,127}; every public ID is unique per project.
Seeded content can pin .randomStream to survive ID/structural refactors.

Default-export an AudioProject. Direct SDK execution supplies
executionContext: projectContext(import.meta.url); never depend on process.cwd.
The CLI binds a missing context to the entry module's directory. Default entry
is audiocode.project.ts in the current directory; no parent search occurs.
Package scripts should name local files and the local audiocode executable.
Default tempo is 120 BPM, meter 4/4, root seed 0, rendering 48 kHz stereo.

Use ordinary npm projects with type: module. Supported baseline host is macOS
with Node 24.12.0 and npm 11.6.2; Node's built-in erasable TypeScript loading is
required. Installed matching-host tarballs include the native executable and
built companion. The multi-host distribution targets macOS arm64/x64 and Linux
arm64/x64 (glibc >=2.35 and libstdc++6), with Node >=24. Windows and musl are
unsupported. Source-only developer packs may contain just the build host binary.
Use the selected release's installed documentation; a planned npm release is
not evidence that it is already published.
Contributors build the tarball with npm run build then npm pack; consumers need
no Cargo, frontend build, external sample, API key or framework checkout.

Commit authored music, package.json/package-lock.json and imported source assets.
Preserve .audio/manifest.lock and .audio/assets when using samples; ignore
regenerable cache, renders, build and dev products. Lockfile alone cannot restore
missing source bytes. Do not ignore every .audio file if using imported assets.

For a new track, follow [the first preview steps](authoring.md). Open the
first original sketch before exploring further topics.

## Listening Canvas

Make precise edits directly. For exploration, focus on one musical question.
Keep the approved score as Original. Offer two or three named starting
points on the same passage and let the listener combine the parts they like.
For “more rolling, with more echo behind it”, try the
[groove and echo example](../recipes/groove-and-echo.ts). Pick a hat pattern,
turn the swing and decay knobs while watching the hat waveform, then adjust
echo and repeats against the backbeat envelope. The kick and bass stay put.

Choose controls by ear. A Choice suits distinct sounds. Use knobs for
amounts, a pad when two parameters interact, or steps for a rhythm the
listener can tap in. Put a relevant view next to the controls. Show notes
for a melody or sections for a structural edit. Keep a simple comparison
small when the listener only wants to hear a few takes.

**Keep open decisions adjustable.** If the listener dislikes open hats and
a glassy background, remove those sounds. Try closed hats with muted keys
or percussion and keep swing and echo adjustable until they settle on them.
Retire unrelated controls and old presets. Keep the same file, server and
tab. Let them save before they open a new take. A save is a bookmark.
Apply it to the score only on the listener's request.

History lets the listener hear recent saves and earlier sounds while this
project stays open. Back to current returns to their draft. An earlier
round can have different controls. Never replay old keys blindly against
the new score. If a direction is still undecided, preserve it until the
listener chooses or moves on.

Use [Window Seat](../recipes/variations.ts) for a composed interface,
[the four knobs](../recipes/knobs.ts) for a single sound or
[the one-bar example](../recipes/canvas.ts) for drums and bass. Copy a recipe
into the project. Open it with `audiocode dev <file> --reuse`. Give the track
a `songTitle`. An optional `takeNote` can explain what to listen for.

Export `auditionCanvas: AuditionCanvas<typeof initial>` with `initial`,
`controls` and a synchronous deterministic `preview(values)` that builds an
ordinary AudioCode project. The default export is the score heard on
Original and used for rendering. Share a `score(values)` function between
`preview: score` and `export default score(initial)` to keep both in sync.
The score maps controls to musical behavior. One gesture can change several
instruments, harmonies and rhythms. Preserve IDs, routing, timing and anything
the listener wants fixed. Check combinations through native audio.

Use 1–16 controls and up to 32 distinct value keys. Each control needs a
unique `id`, short `label` and visible `title`. Only supply `kind` when its
ID names a real bus, pattern, graph or clip to label in Preview.
Give a control a **Solo** button by naming the sounds that make its effect
easy to hear, for example `solo: [{kind:"bus", id:"chords"}, {kind:"bus", id:"bass"}]`.
Use 1–16 distinct targets visible in Preview. A linked control defaults to
its own sound. Individual MultiSelect options can have their own `solo` lists.
**Hear full mix** returns to the listening mix with all musical edits intact.

- A `Slider`, `Knob` or `Decay` uses one `axis`. A `Pad` uses `x` and `y`.
  Each axis declares `key`, `unit`, `low`, `high` and 2–64 increasing numeric
  `values`. `Knobs` takes 2–6 such axes in `knobs`, each with a `label`.
  Double-click a knob to restore that axis's `initial` value. Double-click
  a mixer gain control to return to 0 dB relative to the authored mix.
- A `Choice` uses a `key` bound to a zero-based index into 2–12 named
  `options`. A `MultiSelect` has 1–12 `options` with a `key` and `label`
  each. Bind each option independently to 0 or 1.
- `Steps` uses one `key` for a 16-digit pattern of 0, 1 or 2 and a
  `presets` object with up to four named patterns.
- `PianoRoll` and `Curve` take 2–16 ordered `keys`, one per column, with
  zero-based indices into 2–16 named `levels`. Decide what each level means
  in the score. For an editable melody, include a level called `Rest` or
  `–` and emit no note for that index. Clicking a note again or pressing
  Delete on its column selects that rest. Curves keep every point.
- An experimental [`Panel`](dsp.md#reuse-a-panel) adds a custom view of existing
  controls. Its `bind` maps local names to score keys, such as
  `{wear: "pianoWear"}`. Reuse the same HTML with different bindings. Each
  instance takes one control slot and adds no keys to `initial`. Mount its
  ID alongside the standard controls in any `Row` or `Stack`.

The default layout places all controls together. Optionally set `layout` to
a tree of `Row` and `Stack` nodes with `children` and an optional `title`.
Mount each control once by its ID string. Add `{type:"Text", text:"…"}` or
`{type:"Button", label:"Night train", patch:{motion:100, pulse:1}}` for prose
and presets. Patches change only the supplied keys. Use at most 64 nodes
and six levels below the root. Layout nodes contain data only.

Place a view next to the choice it helps the listener make. For a change
to the song structure, use `{type:"Arrangement"}` so they can loop the
revised sections. For a phrase, use `{type:"PianoRoll", source:"sax"}`
with a pattern or visible bus ID. This shows the resulting notes across
the passage. The editable PianoRoll control above still needs its own keys.

For sound design, try `{type:"Waveform", source:"kick"}` for the transient,
`{type:"Envelope", source:"kick"}` for its level over time, or
`{type:"Spectrum", source:"bass"}` for tone. These inspect the opening
bar of the loop, up to three seconds, using the score's own mix. Use a
unique part ID or omit `source` for the master. The [drum and bass
recipe](../recipes/canvas.ts) pairs two views with their controls.
Waveform and Envelope include **Loop** to play the full plot in the current
mix. After selecting a smaller slice, press **Loop** to expand the selection
and press it again to restore the previous passage.
Every view can have a short `title`. Use at most eight views and four
distinct audio targets. Leave them out when listening alone is clearer.

Use `loopBars: [9, 12]` for an initial focus. Preview (C) lets the listener
select the whole song, a section, a bar range and any combination of sounds.
Arrangement provides detailed mixing. Preview selections never restrict
which controls the listener can edit.

Click the bottom player to seek. Drag in either direction and release to
play the selection on repeat. You can also drag across Arrangement lanes,
section strips, notes, waveforms and envelopes. The Arrangement ruler
snaps to bars. In editable Steps, PianoRoll and Curve controls, drag on
the strip above the cells to loop whole steps in the current bar. Use
**Exit loop** in the player to return to normal playback.

**Save variation** records the entire applied control combination locally
and leaves the draft open. Original and numbered saves can be heard without
losing Current. Editing a comparison starts from the sound on screen.
After a save, use Copy from to borrow one group's settings from Original
or a saved variation. Undo can reverse a whole drag or preset.

Read the latest save with `audiocode canvas <file> --json`. To wait actively
for the next save use `audiocode canvas <file> --wait 120 --json`. A wait
lasts 1–300 whole seconds. A save cannot wake an idle agent. Each save has
its own receipt UUID in `session`. Use `--session <uuid>` to read it again.
Follow `receipt.variation.previous` for earlier saves in the same live Canvas.
Check the variation number, project, sourceHash, initial values and passage
before applying any feedback. The listener may be exploring several directions.
Acknowledge the chosen receipt with
`audiocode canvas <file> --session <uuid> --ack --json`. Only update the
score when requested. Reconcile `kept` against the current score, preserve
unrelated edits and listen again. The temporary listening mix stays separate.

### Design a custom panel

Start with the standard controls. Add an [experimental custom panel](dsp.md#reuse-a-panel)
when a gesture or a picture helps the listener understand the sound. Match
the surrounding Canvas in both light and dark mode. The local companion
provides these CSS variables inside the panel.

- Use `--paper` or `--soft` for a neutral surface, `--line` or `--edge`
  for fine dividers, `--ink` for labels and `--dim` for secondary text.
- Reserve the companion blue (`--signal`) for a handle, focus ring or
  selected point. Use `--active` for active text and `--wash` for a subtle
  selection background. Show state with shape or position as well as color.
- Keep labels short. Inherit the 13 px system font and use `<output>`
  for 12 px monospaced values. Leave space around the gesture. Avoid colored
  backdrops, decorative gradients and competing accent colors.
- Use the variables directly in CSS or SVG so changing appearance updates
  the panel. Check both themes, a narrow window and keyboard access through
  the standard controls. Glasshouse pairs a blue handle with neutral strings.
