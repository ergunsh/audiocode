import {
  beats,
  bipolar,
  bpm,
  cents,
  control,
  dB,
  dbtp,
  degrees,
  env,
  hat,
  hz,
  instrument,
  key,
  kick808,
  lfo,
  ms,
  norm,
  octaves,
  projectContext,
  s,
  snare909,
  sine,
  standalone,
  subtractive,
} from "audiocode";

// "Nocturne" -- eight bars in F minor at 88 BPM.
//
// The progression is i - VI - III - VII, one chord per bar, written once as
// scale degrees and read by every voice: `<0 5 2 6>` alternates per cycle, so
// bass, pad and lead all turn the harmony on the same bar without any of them
// naming a chord. Everything below is either that progression or a rhythm.
const Fm = key("F", "minor");

// ---------------------------------------------------------------- instruments

// Weight under the bass: a bare sine on the root, no filter, nothing clever.
// The general `instrument()` constructor rather than `subBass()`, because this
// wants an amplitude envelope and the archetype does not take one yet -- a
// hard-gated sine clicks at both ends of every note.
//
// It doubles the bass at 87 Hz rather than an octave below, which would put it
// on top of the kick's own fundamental. The 808 owns everything under 60 Hz.
const sub = instrument((voice) => sine(voice.note), {
  ampEnvelope: env.adsr({ attack: ms(10), decay: ms(220), sustain: norm(0.8), release: ms(200) }),
}).voices(2).id("sub");

// Bass: two detuned saws through a resonant filter that opens on every note
// and shuts inside 160ms. The envelope is voice-scoped, so a note landing
// while the previous one still rings gets its own full sweep -- that
// per-note articulation is the whole difference between a bassline and a drone.
const bass = subtractive({
  oscillators: [{ wave: "saw" }, { wave: "saw", detune: cents(11) }],
  filter: { cutoff: hz(180), envAmount: octaves(4.2), resonance: norm(0.45) },
  filterEnvelope: env.adsr({ attack: ms(4), decay: ms(160), sustain: norm(0.08), release: ms(90) }),
  ampEnvelope: env.adsr({ attack: ms(4), decay: ms(260), sustain: norm(0.55), release: ms(160) }),
}).voices(4).id("bass");

// Pad: a slow triangle LFO drifting the cutoff between 300 Hz and 1.9 kHz over
// eight seconds. This one is project-scoped -- it belongs to the piece, not to
// any note -- so the chords do not restart the drift when they change. That is
// what makes it read as one instrument breathing rather than four chords each
// doing their own thing.
const breath = control.map(lfo.triangle(hz(0.125)), {
  input: [bipolar(-1), bipolar(1)],
  output: [hz(300), hz(1900)],
  curve: "exponential",
});

const pad = subtractive({
  oscillators: [{ wave: "saw" }, { wave: "saw", detune: cents(-7) }, { wave: "sub", level: dB(-4) }],
  filter: { cutoff: breath, resonance: norm(0.15) },
  ampEnvelope: env.adsr({ attack: ms(420), decay: ms(900), sustain: norm(0.75), release: ms(1400) }),
}).voices(8).id("pad");

// Lead: a short, bright, resonant pluck. Long release, so the tail of one note
// overlaps the attack of the next and the line joins up.
const lead = subtractive({
  oscillators: [{ wave: "triangle" }, { wave: "saw", detune: cents(6), level: dB(-9) }],
  filter: { cutoff: hz(700), envAmount: octaves(3.4), resonance: norm(0.5) },
  filterEnvelope: env.adsr({ attack: ms(2), decay: ms(240), sustain: norm(0.0), release: ms(120) }),
  ampEnvelope: env.adsr({ attack: ms(3), decay: ms(320), sustain: norm(0.25), release: ms(520) }),
}).voices(6).id("lead");

const kick = kick808({ tune: hz(44), decay: ms(340), pitchDrop: octaves(2.2), drive: norm(0.14) }).id("kick");
const snare = snare909({ tune: hz(190), decay: ms(180), noise: norm(0.62), tone: norm(0.45) }).id("snare");
const hats = hat({ decay: ms(42), tone: norm(0.45) }).chokeGroup("hats").id("hats");

// The same ordinary pattern also accepts an impulse voice for timing probes.
export function nocturneHatPart(source = hats) {
  return s(source).pattern("x*16")
    .swing(norm(0.58), { subdivision: 4 })
    .humanize({ timing: ms(6), seed: 7 })
    .every(4, (p) => p.fast(1.5))
    .gain(dB(-30)).cycles(8).id("hat-part");
}

// ------------------------------------------------------------------- the take

export default standalone([
  // 3+3+2 across the bar. The kick carries the groove; the snare answers it
  // once, on beat 3, which at 88 BPM reads as half-time and leaves room.
  s(kick).pattern("x ~ ~ x ~ ~ x ~").gain(dB(-10)).cycles(8).id("kick-part"),
  s(snare).pattern("~ ~ x ~").gain(dB(-18)).cycles(8).id("snare-part"),

  // Swung sixteenths with bounded timing variation. Every fourth bar adds
  // a faster fill; compiler 0.1.1 composes the groove at the authored tempo.
  nocturneHatPart(),

  // The roots, as negative degrees where the scale would otherwise climb: `5`
  // is the Db above F, `-2` is the same Db below it. Written this way the line
  // moves to the nearest root instead of leaping up a fourth every bar, which
  // is the difference between a bass part and an arpeggio of chord roots.
  degrees("<0 -2 2 -1> ~ ~ <0 -2 2 -1> ~ ~ <7 5 9 6> ~", { key: Fm, octave: 2 })
    .sound(bass).gain(dB(-19)).cycles(8).id("bass-part"),

  degrees("<0 -2 2 -1> ~ ~ ~", { key: Fm, octave: 2, duration: beats(1.6) })
    .sound(sub).gain(dB(-22)).cycles(8).id("sub-part"),

  // Three voices spelling the same four chords, but inverted so each voice
  // moves by a step or holds: F-F-Ab-G, Ab-Ab-C-Bb, C-Db-Eb-Eb. Stacking plain
  // thirds (0/2/4 on every root) spells the chords too, and lurches a fourth
  // up and back every bar. The chords are identical; only the voicing differs,
  // and it is most of what makes a pad sound like one instrument.
  degrees("<0 0 2 1>", { key: Fm, octave: 3 }).sound(pad).gain(dB(-28)).cycles(8).id("pad-low"),
  degrees("<2 2 4 3>", { key: Fm, octave: 3 }).sound(pad).gain(dB(-29)).cycles(8).id("pad-mid"),
  degrees("<4 5 6 6>", { key: Fm, octave: 3 }).sound(pad).gain(dB(-30)).cycles(8).id("pad-top"),

  // The tune. The rhythm is fixed and every note is an eight-long alternation,
  // so the harmony turns over every four bars while the melody takes all eight
  // to say its piece: it stays low through the first half and answers itself
  // an octave up through the second. Each degree is a chord tone of the bar it
  // lands in, which is the part the notation cannot check for you.
  degrees("~ <4 5 6 1 4 5 6 3> ~ <2 0 4 6 7 9 11 8> <7 9 9 3 11 12 13 10> ~ ~ <4 2 6 1 9 7 9 6>",
    { key: Fm, octave: 4 })
    .sound(lead).gain(dB(-26)).cycles(8).id("lead-part"),

  // The same line an octave up, a sixteenth late and much quieter: not a delay
  // line, just the melody shadowing itself.
  degrees("~ <4 5 6 1 4 5 6 3> ~ <2 0 4 6 7 9 11 8> <7 9 9 3 11 12 13 10> ~ ~ <4 2 6 1 9 7 9 6>",
    { key: Fm, octave: 5 })
    .nudge(beats(0.25))
    .sound(lead).gain(dB(-37)).cycles(8).id("lead-shadow"),
], {
  tempo: bpm(88),
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
