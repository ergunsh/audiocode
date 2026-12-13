// Rivet · original, stock bass tail, editable synthesis, moving rasp, pitched riff.
// audiocode samples add club/drive club/hat club/open bass/slide ingredients/tick ingredients/punch ingredients/dive ingredients/rasp
import {
  arrange, bars, bpm, bus, dB, dbtp, distortion, env, eq, hz, limiter, master, mix,
  ms, norm, note, NotePattern, pitch, player, project, projectContext, q, s, sample,
  saturate, sec, section, seq, sine, svf12,
} from "audiocode";

const tempo = 180;
const beat = 60000 / tempo;
const dry = s(player(sample("club/drive"))).pattern("x*4").gain(dB(.85)).id("reference");
// The very front stays fixed. The low punch goes around both distortion stages.
const tick = s(player(sample("ingredients/tick"))).pattern("x*4").gain(dB(2)).id("tick");
const punch = s(player(sample("ingredients/punch"))).pattern("x*4").gain(dB(2)).id("punch");
const slide = s(player(sample("bass/slide").slice(sec(0, (beat - 21) / 1000))
  .fade({ out: ms(76) }))).pattern("x*4").id("slide");

// Build the pitch dive from scratch. Change the 20 ms bend or the decay in level.
const sweep = (points: [number, number][]) => env.curve(
  points.map(([t, f]) => ({ at: ms(t), value: hz(f) })), { scope: "project", interpolation: "exponential" });
const shape = (points: [number, number][]) => env.curve(
  points.map(([t, v]) => ({ at: ms(t), value: norm(v) })), { scope: "project" });
const core = sine(sweep([[0,910], [1.8,392], [8,184], [20,124], [48,70], [91,59], [beat,55]]));
const level = shape([[0,0], [.5,.87], [31,.57], [60,.19], [102,.42],
  [beat*.59,.32], [beat*.76,.095], [beat*.92,0]]);
const edge = svf12(saturate(core, norm(.42), { kind: "tube" }),
  { mode: "bandpass", cutoff: hz(865), q: q(3) });
const body = mix(core, edge.mul(2.4)).mul(level).freeze({ duration: ms(beat) });
const steady = s(player(body)).pattern("x*4").id("steady");

// The two recorded layers share a pitch curve. Move them together under the same tick.
const rootNote = pitch("A1");
const dive = player(sample("ingredients/dive"), { rootNote });
const rasp = player(sample("ingredients/rasp"), { rootNote });
const single = s(dive).pattern("x*4").gain(dB(2)).id("dive");
const grain = s(rasp).pattern("x*4").gain(dB(9.7)).id("rasp");
const riff = NotePattern.from(seq(...["A1","A1","A1","C2","A1","A1","D2","A#1"].map(n => note(n))))
  .cycle(bars(2));
const line = riff.sound(dive).gain(dB(2)).id("tuned-body");
const grit = riff.sound(rasp).gain(dB(9.7)).id("tuned-rasp");
const hats = s(player(sample("club/open"))).pattern("~ x ~ x ~ x ~ x").gain(dB(-11)).id("offbeat");
const top = s(player(sample("club/hat"))).pattern("x ~ ~ x ~ x ~ x x ~ ~ x ~ x x x")
  .gain(dB(-13)).id("hats");

// The midrange boost between the two stages determines which harmonics bark.
const drum = bus({ id: "kick", input: [tick, slide, steady, single, grain, line, grit], gain: dB(-13.6), chain: [
  eq([{ type: "peak", frequency: hz(435), gain: dB(11), q: q(1.7) },
      { type: "low-shelf", frequency: hz(110), gain: dB(-5) }]),
  distortion({ kind: "transistor", drive: norm(.79) }),
  eq([{ type: "peak", frequency: hz(1130), gain: dB(13.5), q: q(2.4) },
      { type: "peak", frequency: hz(248), gain: dB(-7), q: q(1.4) }]),
  distortion({ kind: "tape", drive: norm(.42) }),
  eq([{ type: "highpass", frequency: hz(32) }, { type: "low-shelf", frequency: hz(104), gain: dB(6) },
      { type: "peak", frequency: hz(680), gain: dB(-3), q: q(1.3) }, { type: "lowpass", frequency: hz(8200) }]),
] });
const attack = [punch, tick];
const arrangement = arrange(
  section("dry", { length: bars(1), layers: [dry] }),
  section("stock-tail", { length: bars(1), layers: [...attack, slide] }),
  section("fixed-band", { length: bars(1), layers: [...attack, steady] }),
  section("moving-band", { length: bars(1), layers: [...attack, single, grain] }),
  section("riff", { length: bars(2), layers: [...attack, line, grit, hats, top] }),
);
export default project({ tempo: bpm(tempo), arrangement, executionContext: projectContext(import.meta.url),
  master: master({ input: bus({ id: "mix", input: [dry, punch, drum, hats, top], gain: dB(-2) }),
    chain: [limiter({ ceiling: dbtp(-1.3), lookahead: ms(3), release: ms(73) })] }) });
