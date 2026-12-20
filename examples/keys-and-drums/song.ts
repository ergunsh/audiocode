// Run audiocode dev examples/keys-and-drums/song.ts and edit the two-bar phrase in Canvas.
import {
  arrange, bars, beats, bpm, bus, dB, delayFx, env, hat, hz, instrument, kick808, master, mix, ms,
  norm, note, NotePattern, project, projectContext, s, distortion, section, seq, silence, sine, snare909,
  stack, tri, type AuditionCanvas, type NoteSpec,
} from "audiocode";

export const songTitle = "Blue Hour";
export const takeNote = "Move a piano note, or expand the roll to change its length and velocity.";

// Each tuple gives the start and length in sixteenths, MIDI key and velocity.
type PianoRollNote = [start: number, length: number, midi: number, velocity: number];
const events: PianoRollNote[] = [
  [0,3,66,106],[0,7,59,86],[0,7,62,62],[3,1,69,76],[4,2,71,98],[6,2,69,87],
  [8,3,66,101],[8,7,55,80],[8,7,59,60],[8,7,62,39],[11,1,64,69],[12,4,69,112],
  [16,2,71,104],[16,7,57,84],[16,7,62,60],[16,7,66,42],[18,2,73,93],[20,3,74,119],[23,1,73,74],
  [24,3,71,108],[24,7,57,88],[24,7,61,65],[24,7,64,44],[27,1,69,79],[28,4,66,96],
];
const initial = { notes: JSON.stringify(events), hats: "1021102110211121", mix: 35, echo: 60, drive: 20, width: 80 };
const percent = Array.from({ length: 21 }, (_, i) => i * 5);
const fall = (time: number) => env.exp({ from: norm(1), to: norm(.001), time: ms(time) });

function phrase(value: string) {
  const notes: PianoRollNote[] = JSON.parse(value);
  const slots = Array.from({ length: 32 }, (_, i) => {
    const chord = notes.filter(([start]) => start === i).map(([, length, midi, velocity]) =>
      note({ midi, frequency: hz(440 * 2 ** ((midi - 69) / 12)) },
        { duration: beats(length / 4), velocity: norm(velocity / 127) }));
    return chord.length ? stack(...chord) : silence;
  });
  return NotePattern.from(seq<NoteSpec>(...slots)).cycle(bars(2));
}

const bass = instrument(v => sine(v.note).mul(.78).add(tri(v.note).mul(.18)), {
  ampEnvelope: env.adsr({ attack: ms(8), decay: ms(100), sustain: norm(.65), release: ms(85) }),
}).voices(2).id("round");
const low = NotePattern.from(seq<NoteSpec>(...[
  "B2",null,null,"F#2","G2",null,"G2",null,"D2",null,"F#2",null,"A2",null,null,"A2",
  "B2",null,"B2",null,"G2",null,null,"A2","D2",null,null,"E2","A2",null,"C#3","A2",
].map(key => key ? note(key, { duration: beats(.45) }) : silence)))
  .cycle(bars(4)).sound(bass).gain(dB(-12)).id("bass");
const kick = s(kick808({ tune: hz(49), decay: ms(155) }).id("kick"))
  .pattern("x ~ ~ ~ ~ ~ x ~ x ~ ~ x ~ ~ ~ ~").gain(dB(-7)).id("pulse");
const snare = s(snare909({ decay: ms(95), tone: norm(.28) }).id("snare"))
  .pattern("~ x ~ x").gain(dB(-13)).id("backbeat");

export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial,
  layout: { type: "Stack", children: ["keys", { type: "Row", children: ["hats", "delay"] }] },
  controls: [
    { type: "PianoRoll", id: "keys", kind: "bus", title: "Electric piano", label: "Electric piano", key: "notes", bars: 2 },
    { type: "Steps", id: "hats", kind: "bus", title: "Hi-hat pattern", label: "Hats", key: "hats",
      presets: { Sparse: "0020000000200000", Offbeat: "0020002000200020", Rolling: initial.hats } },
    { type: "Knobs", id: "delay", title: "Tape delay", label: "Delay", knobs: [
      { key: "mix", label: "Mix", low: "Dry", high: "Wet", unit: "%", values: percent },
      { key: "echo", label: "Feedback", low: "Low", high: "High", unit: "%", values: percent },
      { key: "drive", label: "Drive", low: "Clean", high: "Hot", unit: "%", values: percent },
      { key: "width", label: "Width", low: "Mono", high: "Wide", unit: "%", values: percent },
    ] },
  ],
  preview(v) {
    const piano = instrument(n => mix(
      sine(n.note).mul(.7).mul(fall(3400)),
      sine(n.note.times(2.003)).mul(.18).mul(fall(1280)),
      sine(n.note.times(3.99)).mul(.11).mul(fall(230)),
    ), {
      ampEnvelope: env.adsr({ attack: ms(5), decay: ms(65), sustain: norm(.84), release: ms(190) }),
    }).voices(12).id("tines");
    const music = phrase(v.notes).sound(piano).gain(dB(-11)).id("phrase");
    const keys = bus({ id: "keys", input: music, chain: [
      distortion({ kind: "tape", drive: norm(v.drive / 100), mix: norm(.3) }),
      delayFx({ time: beats(.75), stereo: "ping-pong", mix: norm(v.mix / 100),
        feedback: norm(v.echo / 150), damping: norm(.55), maxTail: ms(3400) }),
    ] }).width(norm(v.width / 100));
    const hats = ["closed", "open"].map((id, i) =>
      s(hat({ decay: ms(i ? 120 : 26) }).id(id))
        .pattern([...v.hats].map(hit => Number(hit) === i + 1 ? "x" : "~").join(" "))
        .gain(dB(i ? -18 : -21)).id(id + "-part"));
    return project({
      tempo: bpm(112), executionContext: projectContext(import.meta.url),
      arrangement: arrange(section("groove", { length: bars(8), layers: [music, low, kick, snare, ...hats] })),
      master: master({ input: bus({ id: "main", gain: dB(-4), input: [
        keys, bus({ id: "hats", input: hats }), bus({ id: "rhythm", input: [low, kick, snare] }),
      ] }) }),
    });
  },
};
export default auditionCanvas.preview(initial);
