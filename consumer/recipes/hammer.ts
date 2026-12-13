// Hammer · four original kicks, four rebuilt kicks, then the groove.
// audiocode samples add club/drive club/open club/hat ingredients/skin ingredients/pulse
import {
  arrange, bars, bpm, bus, dB, dbtp, distortion, eq, hz, limiter, master, ms,
  norm, note, NotePattern, pitch, player, project, projectContext, q, reverb,
  s, sample, sec, section, send, seq,
} from "audiocode";

const tempo = 155;
const beat = 60000 / tempo;
const source = sample("club/drive");
const dry = s(player(source)).pattern("x*4").gain(dB(1.7)).id("reference");

// Keep the leading punch. The short acoustic layer marks the front of the hit.
const punch = s(player(source.slice(sec(0, .182)).fade({ out: ms(57) })))
  .pattern("x*4").id("punch");
const knock = s(player(sample("ingredients/skin"))).pattern("x*4").id("knock");

// Set the low swell back from the transient and leave a gap before the next hit.
const off = .39 * beat;
const tail = sample("ingredients/pulse")
  .slice(sec(0, Math.min(.233, (beat - off - 11) / 1000))).fade({ out: ms(14) });
const pulse = NotePattern.from(seq(note("F1"), note("F1"), note("F1"), note("F1")))
  .sound(player(tail, { rootNote: pitch("F1") })).nudge(ms(off)).id("offbeat");
const hat = s(player(sample("club/open"))).pattern("~ x ~ x ~ x ~ x").gain(dB(-11)).id("open");
const tick = s(player(sample("club/hat"))).pattern("~ ~ ~ x ~ x ~ x ~ ~ ~ x ~ x ~ x")
  .nudge(ms(7)).gain(dB(-14)).id("tick");

// Shape what each distortion stage hears. Move 512 Hz for a different knock.
const hit = bus({ id: "hit", input: [punch, knock], gain: dB(-7.3), chain: [
  eq([{ type: "peak", frequency: hz(1350), q: q(1.4), gain: dB(13) },
      { type: "peak", frequency: hz(330), q: q(1), gain: dB(-4) }]),
  distortion({ kind: "transistor", drive: norm(.48), mix: norm(.83) }),
  eq([{ type: "peak", frequency: hz(1860), q: q(1.7), gain: dB(11) },
      { type: "peak", frequency: hz(512), q: q(1.8), gain: dB(10) }]),
  distortion({ kind: "tape", drive: norm(.36), mix: norm(.56) }),
  eq([{ type: "highpass", frequency: hz(28) }, { type: "low-shelf", frequency: hz(102), gain: dB(2.5) }]),
] });
const bass = bus({ id: "bass", input: pulse, gain: dB(-9.8), chain: [
  distortion({ kind: "tube", drive: norm(.44) }),
  eq([{ type: "highpass", frequency: hz(28) }, { type: "lowpass", frequency: hz(630) }]),
] });
// The hit is already distorted. Keep the return clean for interactive playback.
const room = send({ id: "concrete", source: hit, level: dB(-3), chain: [
  reverb({ predelay: ms(62), size: norm(.45), decay: ms(670), damping: norm(.73),
    mix: norm(1), maxTail: ms(920) }),
  eq([{ type: "highpass", frequency: hz(65) }, { type: "lowpass", frequency: hz(490) }]),
] });

const hard = [punch, knock, pulse];
const arrangement = arrange(
  section("original", { length: bars(1), layers: [dry] }),
  section("remade", { length: bars(1), layers: hard }),
  section("with-hats", { length: bars(2), layers: [...hard, hat, tick] }),
);
export default project({ tempo: bpm(tempo), arrangement, executionContext: projectContext(import.meta.url),
  master: master({ input: bus({ id: "mix", input: [dry, hit, bass, room, hat, tick], gain: dB(-2) }),
    chain: [limiter({ ceiling: dbtp(-1.3), lookahead: ms(3), release: ms(80) })] }) });
