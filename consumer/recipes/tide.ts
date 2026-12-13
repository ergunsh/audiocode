// Neap Tide · import once with
// audiocode samples add dust keys/warm keys/high bass/sub tone/harp tone/marimba air/tide air/bow air/haze hands/cabasa
import {
  type AuditionCanvas,
  arrange, bars, beats, bipolar, bpm, bus, dB, dbtp, env, limiter, master, ms, norm, note, notes, NotePattern,
  pitch, player, project, projectContext, reverb, s, sample, section, seq, silence as _,
} from "audiocode";

const warm = player(sample("keys/warm"), { rootNote: pitch("C3") }).voices(16);
const chord = (...n: string[]) => notes(n, { velocity: norm(.69) });
const theme = NotePattern.from(seq(
  chord("F#2", "C#3", "A3", "E4"), _, _, note("G#3"),
  chord("D3", "F#3", "C#4"), _, note("E4"), _,
  chord("A2", "E3", "C#4", "B3"), _, _, note("E4"),
  chord("E3", "B3", "F#4"), _, note("G#3"), _,
)).cycle(bars(4)).sound(warm).gain(dB(-3)).id("piano");
const glints = NotePattern.from(seq(
  _, _, _, note("C#5"), _, note("E5"), _, _, _, _, _, _, note("A4"), _, _, _,
  _, _, _, note("B4"), _, note("C#5"), _, note("G#4"), _, _, _, _, _, _, note("G#4"), _,
)).cycle(bars(4)).sound(player(sample("keys/high"), { rootNote: pitch("C5") }).voices(6))
  .nudge(ms(19)).gain(dB(-6)).id("treble");
export const songTitle = "Neap Tide";

const initial = { variation: 0 };
export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial, loopBars: [5, 8],
  controls: [{
    type: "Choice", id: "phrase", label: "Harp", title: "Harp", key: "variation",
    options: ["Sparse", "Cascades", "Low octave"],
    solo: [{kind: "bus", id: "right"}],
  }],
  preview({ variation }) {
    const harpLine = variation === 1 ? NotePattern.from(seq(
      _, note("A4"), note("C#5"), note("E5"), _, note("C#5"), _, note("A4"),
      note("F#4"), _, note("A4"), note("C#5"), _, note("F#5"), note("E5"), _,
      _, note("B4"), note("C#5"), note("E5"), _, note("A5"), note("E5"), _,
      note("B4"), _, note("G#4"), _, note("E4"), _, _, _,
    )) : variation === 2 ? NotePattern.from(seq(
      _, note("F#3"), _, note("C#4"), note("D3"), _, _, note("A3"),
      _, note("E3"), note("C#4"), _, note("B3"), _, note("G#3"), _,
    )) : NotePattern.from(seq(
      _, _, _, _, _, _, note("A3"), _, _, _, note("C#4"), _, _, _, note("A3"), note("E4"),
      _, _, _, _, _, _, _, _, _, note("G#3"), _, _, note("B3"), _, _, _,
    ));
    const answer = harpLine.cycle(bars(4)).sound(player(sample("tone/harp"), { rootNote: pitch("D4") }).voices(5))
      .gain(dB(-7)).id("harp");
    const glass = NotePattern.from(seq(note("C#5"), _, _, _, note("E5"), _, _, _))
      .cycle(bars(4)).sound(player(sample("air/bow"), { rootNote: pitch("A5") }).voices(3)).gain(dB(-17)).id("bow");
    const sky = NotePattern.from(seq(chord("A3", "C#4"), chord("D4", "F#4"), chord("C#4", "E4"), chord("B3", "G#4")))
      .cycle(bars(4)).sound(player(sample("air/haze"), { rootNote: pitch("C4") }).voices(6)).gain(dB(-8)).id("strings");
    const water = s(player(sample("air/tide")).voices(2)).pattern("x").gain(dB(-9)).id("tide");
    const kick = s(player(sample("dust/kick"))).pattern("x ~ ~ ~  ~ ~ x ~  ~ ~ ~ <~ x>  ~ ~ <x ~> ~").id("thud");
    const ghost = s(player(sample("dust/ghost"))).pattern("~ ~ ~ x  ~ ~ ~ ~  ~ ~ x ~  ~ ~ ~ <~ x>").nudge(ms(17)).gain(dB(-7)).id("ghost");
    const brush = s(player(sample("hands/cabasa"))).pattern("~ ~ ~ ~  ~ ~ ~ ~  x ~ ~ ~  ~ ~ ~ ~").nudge(ms(13)).gain(dB(-7)).id("brush");
    const rim = s(player(sample("dust/stick"))).pattern("~ ~ x ~").nudge(ms(8)).gain(dB(-6)).id("click");
    const bass = NotePattern.from(seq(note("F#1"), _, _, note("C#2"), note("D2"), _, _, _,
       note("A1"), _, note("E2"), _, note("E1"), _, note("B1"), _))
      .cycle(bars(4)).sound(player(sample("bass/sub"), { rootNote: pitch("A1"), mode: "gated",
        ampEnvelope: env.adsr({ attack: ms(32), decay: ms(500), sustain: norm(.68), release: ms(210) }) }).voices(2)).gain(dB(-4)).id("bass");
    const log = NotePattern.from(seq(_, _, note("C#3"), _, _, note("F#3"), _, _, _, _, note("C#3"), _, _, _, _, note("E3")))
      .sound(player(sample("tone/marimba"), { rootNote: pitch("C3") })).gain(dB(-9)).id("log");
    const opening = [theme, glints, water, sky, glass];
    const song = arrange(section("shore", { length: bars(4), layers: opening }),
      section("undertow", { length: bars(4), layers: [...opening, answer, kick, ghost, rim, brush, bass, log] }),
      section("ebb", { length: bars(1), layers: [theme, sky, water] }));
    const space = (amount: number) => reverb({ size: norm(.86), decay: ms(2300), predelay: ms(24), damping: norm(.53), mix: norm(amount), maxTail: ms(2600) });
    const piano = bus({ id: "felt", input: [theme, glints], chain: [space(.24)] });
    const bloom = bus({ id: "air", input: [glass, sky, water], chain: [space(.34)] });
    const right = bus({ id: "right", input: [answer, log], pan: bipolar(.28), chain: [space(.23)] });
    const beat = bus({ id: "beat", input: [kick, ghost, rim, brush] });
    return project({ tempo: bpm(86), arrangement: song, executionContext: projectContext(import.meta.url),
      master: master({ input: bus({ id: "mix", input: [piano, bloom, right, bass, beat], gain: dB(1.5) }),
        chain: [limiter({ ceiling: dbtp(-1.6), lookahead: ms(3), release: ms(150) })] }) });
  },
};
export default auditionCanvas.preview(initial);
