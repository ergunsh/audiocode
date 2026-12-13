# Rhythm, bass and harmony

recipes/groove.ts creates kick, hats and bass using ordinary named patterns.
s(instrument).pattern("x*4") gives four triggers per default one-bar cycle.
`~` is a rest: use `"x ~ ~ ~ x ~ ~ ~"`, not `"x...x..."`; dots are not rests.
Brackets subdivide; <...> alternates per cycle; x(3,8) is Euclidean;
x? is seeded probability; x:name selects a declared variant or named bank entry.
Positional banks use x:0; named banks use x:name, never interchangeable.
Named banks sort names canonically. Query spans use rational cycles.

note("D2",{duration:beats(.5),velocity:norm(.8)}) produces a note pattern;
notes([...]) is simultaneous, not sequential. Bind with .sound(instrument).
degrees("0 ~ 3 5",{key:key("D","minor"),octave:2,duration:beats(.5)})
uses zero-based scale degrees. Default note duration one beat, velocity .8,
gate one; gate multiplies duration. Key modes: major/minor/dorian/mixolydian/
phrygian/lydian and explicit scales. pitch resolves note names to frequency.
chord and voicing produce pitches; use notes(chord(...).pitches), then
NotePattern.from(cat(...)).sound(pad) to bind a chord progression to one pool.

seq divides one cycle; cat chooses one child per cycle; stack overlays.
fast/slow/rev/every/sometimes/iter/off/degrade/euclid preserve subtype.
Default sometimes/degrade .5; .seed pins the local seed. .cycle sets musical
cycle length; .cycles sets finite playable extent. .swing defaults subdivision
2, amount 2/3 approximates triplets. Humanization defaults zero and is seeded;
.nudge accepts signed Ms/Beats. Source code itself must avoid Math.random/time.

## Set velocity on notes and pan on a bus

The second bar plays an octave higher at a lower velocity. The instrument
decides how velocity affects the sound. The bus places both notes slightly left.

```ts
import { arrange, bars, bipolar, bus, cat, dB, master, norm, note, NotePattern,
  project, projectContext, section, subBass } from "audiocode";

const phrase = NotePattern.from(cat(
  note("D2", { velocity: norm(.8) }),
  note("D3", { velocity: norm(.5) }),
)).sound(subBass()).gain(dB(-6)).id("line");
const song = arrange(section("answer", { length: bars(2), layers: [phrase] }));
const left = bus({ id: "left", input: phrase, pan: bipolar(-.2) });
export default project({ arrangement: song, master: master({ input: left }),
  executionContext: projectContext(import.meta.url) });
```

A PlayablePattern has no `.velocity()` or `.pan()`. You can also pan the
signal inside an instrument. Use `.set(name, value)` for a declared instrument
parameter. Unknown names raise UNKNOWN_PARAM. A value pattern is sampled at
each event onset. A rest leaves the parameter at its default.

Transformed variants are distinct routing taps; keep and name each authored
variant if using separate buses. The same base object can recur in sections.

## Shape the phrase

Note duration controls sustain. The pattern sets the onset spacing. Sections evaluate
`cat`, alternating `<...>`, `every`, and seeded probability across their complete
finite extent. Each section instance restarts at local cycle zero, including
repeats. For four two-bar chords in an eight-bar section, use
`NotePattern.from(cat(chord1, chord2, chord3, chord4)).cycle(bars(2)).sound(pad)`
with explicit note duration/gate. `.cycles(...)` sets standalone playable extent;
inside a section, section length determines the queried extent. Onsets at the
section end are excluded; earlier notes can sustain/release beyond it unless
cut by the section transition. Empty finite sections render silence. Finite
queries are bounded to 100,000 authored cycles and the existing event/work budget.
A complete `seq(...).cycle(bars(8))` is also valid, as demonstrated by the executed
[progression recipe](../recipes/progression.ts). See [authoring](authoring.md).

Chord symbols support major/minor/dim/aug/sus2/sus4, 6/7/maj7/9/11/13,
b5/#5/b9/#9/#11/b13 alterations and slash bass. Examples: `Dm7`, `Bbmaj7`,
`F9`, `C/E`. `add9` is not supported grammar. Do not silently replace Fadd9
with F9: F9 adds an E-flat seventh. Preserve the intended harmony with explicit
notes, e.g. `notes(["F3", "A3", "C4", "G4"], { duration: beats(8) })`.
Use `NotePattern.from(cat(...))` before `.sound(...)`; generic cat returns a
Pattern, not a NotePattern.
