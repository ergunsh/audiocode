// Side Street · import once with:
// audiocode samples add club keys/grand hands/shaker hands/lift hands/conga bass/pick tone/tenor tone/vibes air/haze
import {
  type AuditionCanvas,
  arrange, bank, bars, beats, bipolar, bpm, bus, dB, env, master, ms, norm,
  note, notes, NotePattern, pitch, player, project, projectContext, reverb,
  s, sample, section, send, seq, silence,
} from "audiocode";

const kick = s(player(sample("club/kick"))).pattern("x*4").id("kick");
const clap = s(player(sample("club/clap"))).pattern("~ x ~ x").nudge(ms(7)).gain(dB(-7)).id("clap");
const hats = s(player(bank({ open: sample("club/open"), tick: sample("club/hat") })))
  .pattern("~ ~ x:open ~  ~ x:tick x:open ~  ~ ~ x:open x:tick  ~ ~ x:open ~")
  .gain(dB(-9)).id("hats");
const shaker = s(player(bank({ up: sample("hands/lift"), down: sample("hands/shaker") })))
  .pattern("~ x:up x:down x:up  ~ x:up x:down ~  ~ x:up x:down ~  x:down ~ x:down x:up")
  .swing(norm(.5625), { subdivision: 4 }).gain(dB(-6)).id("shaker");
const drum = s(player(sample("hands/conga"))).pattern("~ ~ ~ x  ~ ~ ~ ~  ~ x ~ ~  ~ ~ x <~ x>")
  .nudge(ms(11)).gain(dB(-6)).id("conga");

const short = env.adsr({ attack: ms(2), decay: ms(190), sustain: norm(.65), release: ms(85) });
const piano = player(sample("keys/grand"), { rootNote: pitch("C4"), mode: "gated", ampEnvelope: short }).voices(12);
const stab = (...chord: string[]) => notes(chord, { duration: beats(.62) });
const a = stab("C4", "E4", "G4", "B4"), b = stab("C4", "D4", "F#4", "B4");
const c = stab("B3", "D4", "F#4", "A4"), d = stab("B3", "D4", "F4", "G#4");
const _ = silence;
const chords = NotePattern.from(seq(
  a, _, _, a, _, _, _, b,  _, b, _, _, b, _, b, _,
  c, _, _, c, _, _, c, _,  _, d, _, _, d, _, _, _,
)).cycle(bars(4)).sound(piano).nudge(ms(10)).gain(dB(-4)).id("piano");
const bass = player(sample("bass/pick"), { rootNote: pitch("A1"), mode: "gated", ampEnvelope: short }).voices(2);
const low = (n: string) => note(n, { duration: beats(.43) });
const line = NotePattern.from(seq(
  _, low("A1"), _, low("E2"), _, low("A2"), _, low("C2"),
  _, low("D2"), _, _, low("A1"), low("D2"), _, low("F#1"),
  _, low("G1"), _, low("D2"), _, low("G2"), _, low("B1"),
  _, low("E2"), _, low("B1"), _, _, low("G#1"), _,
)).cycle(bars(4)).sound(bass).gain(dB(1)).id("bass");
export const songTitle = "Side Street";

const initial = { variation: 0 };
export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial, loopBars: [5, 8],
  controls: [{
    type: "Choice", id: "phrase", label: "Horns", title: "Horns", key: "variation",
    options: ["Original", "Offbeat", "Long notes"],
    solo: [{kind: "bus", id: "horn-and-bells"}],
  }],
  preview({ variation }) {
    const hornLine = variation === 1 ? NotePattern.from(seq(
      _, note("C4"), _, note("E4"), _, _, note("G4"), _,
      _, _, note("F#4"), _, _, note("A4"), note("C5"), _,
      _, note("B4"), _, _, note("G4"), _, _, note("D4"),
      _, _, note("F4"), _, note("E4"), _, _, _,
    )) : variation === 2 ? NotePattern.from(seq(
      note("A3"), _, _, _, note("D4"), _, _, _, note("G3"), _, _, _, note("B3"), _, _, _,
    )) : NotePattern.from(seq(
      _, _, _, _, _, note("E4"), _, note("G4"), _, _, note("A4"), _, _, _, _, _,
      _, _, _, _, _, note("F#4"), _, _, note("E4"), _, _, note("D4"), _, _, _, _,
    ));
    const sax = hornLine.cycle(bars(4)).sound(player(sample("tone/tenor"), { rootNote: pitch("D4") })).gain(dB(-6)).id("sax");
    const reply = NotePattern.from(seq(
      _, _, _, _, _, _, _, _, _, _, _, _, note("D5"), _, note("B4"), _,
    )).cycle(bars(2)).sound(player(sample("tone/vibes"), { rootNote: pitch("D5") })).gain(dB(-10)).id("vibes");

    const wash = NotePattern.from(seq(
      notes(["A3", "E4", "B4"]), notes(["D4", "A4", "C5"]),
      notes(["G3", "B3", "F#4"]), notes(["G#3", "B3", "D4"]),
    )).cycle(bars(4)).sound(player(sample("air/haze"), { rootNote: pitch("C4") }).voices(10))
      .gain(dB(-9)).id("wash");
    const core = [kick, clap, shaker, line, chords];
    const song = arrange(
      section("corner", { length: bars(4), layers: [...core, drum, reply] }),
      section("crossing", { length: bars(4), layers: [...core, drum, hats, sax, reply, wash] }),
    );
    const rhythm = bus({ id: "drums", input: [kick, clap, hats] });
    const hand = bus({ id: "percussion", input: [shaker, drum], pan: bipolar(-.24) });
    const keys = bus({ id: "keys", input: [chords, wash], pan: bipolar(.12), chain: [
      reverb({ size: norm(.41), decay: ms(620), damping: norm(.43), mix: norm(.17), maxTail: ms(960) }),
    ] });
    const melody = bus({ id: "horn-and-bells", input: [sax, reply] });
    const room = send({ id: "room", source: melody, level: dB(-9), chain: [
      reverb({ size: norm(.58), decay: ms(1250), damping: norm(.55), mix: norm(1), maxTail: ms(1800) }),
    ] });
    return project({
      tempo: bpm(124), arrangement: song, executionContext: projectContext(import.meta.url),
      master: master({ input: bus({ id: "mix", input: [rhythm, hand, line, keys, melody, room], gain: dB(-3.5) }) }),
    });
  },
};
export default auditionCanvas.preview(initial);
