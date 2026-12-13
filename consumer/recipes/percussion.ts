// Metal and wood · a break made entirely from ingredients.
// audiocode samples add ingredients
import {
  arrange, bars, bpm, bus, dB, dbtp, distortion, limiter, master, ms, norm, note, NotePattern,
  pitch, player, project, projectContext, s, sample, sec, section, seq, silence as rest,
} from "audiocode";

// Slice the same noise into two hat lengths. Let every fourth offbeat ring.
const piece = (name: string, length: number, fade: number) =>
  player(sample("ingredients/" + name).slice(sec(0, length / 1000)).fade({ out: ms(fade) }));
const shut = s(piece("hiss", 52, 40)).pattern("x ~ x x  x ~ ~ x  x x x ~  x ~ ~ x")
  .gain(dB(-9)).id("short-hat");
const open = s(piece("hiss", 205, 140)).pattern("~ ~ ~ x ~ ~ ~ x").gain(dB(-8)).id("open-hat");
const ring = s(piece("steel", 310, 170)).pattern("~ ~ ~ x ~ ~ ~ ~").nudge(ms(4)).gain(dB(-8)).id("ring");

// A snare assembled from a knock and a slightly late wire decay.
const backbeat = "~ x ~ x";
const wood = s(piece("wood", 61, 11)).pattern(backbeat).gain(dB(3)).id("wood");
const wire = s(piece("wire", 195, 110)).pattern(backbeat).nudge(ms(6)).gain(dB(1)).id("wires");
const spring = s(piece("latch", 60, 9)).pattern("~ ~ ~ x  ~ ~ x ~  ~ x ~ ~  ~ ~ ~ x")
  .nudge(ms(9)).gain(dB(-7)).id("latch");

const kick = s(piece("dive", 169, 66)).pattern("x ~ ~ ~  ~ ~ x ~  ~ ~ x x  ~ ~ ~ ~").id("kick");
const bass = player(sample("ingredients/sub").slice(sec(0, .173)).fade({ out: ms(51) }),
  { rootNote: pitch("A1") });
const a = note("A1");
const line = NotePattern.from(seq(rest, rest, a, rest, rest, note("C2"), rest, rest,
  a, rest, rest, rest, rest, a, note("G1"), rest)).sound(bass).id("sub");
const pocket = [kick, wood, wire, shut];
const groove = [...pocket, spring, open, ring, line];
const arrangement = arrange(
  section("bare", { length: bars(1), layers: pocket }),
  section("spring", { length: bars(2), layers: groove }),
  section("break", { length: bars(1), layers: [kick, wood, wire, ring, spring, line] }),
);
const low = bus({ id: "low", input: [kick, line], gain: dB(-1),
  chain: [distortion({ kind: "tube", drive: norm(.25), mix: norm(.4) })] });
const snare = bus({ id: "snare", input: [wood, wire],
  chain: [distortion({ kind: "tape", drive: norm(.2), mix: norm(.48) })] });
const high = bus({ id: "top", input: [shut, open, ring, spring] });
export default project({ tempo: bpm(132), arrangement, executionContext: projectContext(import.meta.url),
  master: master({ input: bus({ id: "mix", input: [low, snare, high], gain: dB(-3) }),
    chain: [limiter({ ceiling: dbtp(-1.5), lookahead: ms(3), release: ms(80) })] }) });
