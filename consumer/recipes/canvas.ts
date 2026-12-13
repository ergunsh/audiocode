// Run audiocode dev with this file. Listen as the bass spectrum and kick shape change.
// A variation saves the full combination without changing this score.
import {
  arrange, bank, bars, beats, bpm, bus, cents, control, dB, degrees, env, hat, hz,
  instrument, key, kick808, master, mix, ms, norm, project, projectContext,
  q, s, saw, section, sine, square, svf12, type AuditionCanvas,
} from "audiocode";

export const songTitle = "Night Shift";

const initial = { bassHz: 800, bassDecayMs: 72, kickDecayMs: 108, hats: "0020021000112010" };

export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial,
  layout: { type: "Stack", children: [
    { type: "Row", children: [
      { type: "Stack", children: ["bass", { type: "Spectrum", source: "bass", title: "Bass spectrum" }] },
      { type: "Stack", children: ["kick", { type: "Waveform", source: "kick", title: "Kick waveform" }] },
    ] },
    "hats",
  ] },
  controls: [
    { type: "Pad", kind: "bus", id: "bass", label: "Bass", title: "Shape the bass",
      x: { key: "bassHz", low: "Dark", high: "Bright", unit: "Hz", values: [200, 400, 800, 1600, 3200] },
      y: { key: "bassDecayMs", low: "Short", high: "Long", unit: "ms", values: [38, 72, 125, 185, 250] } },
    { type: "Decay", kind: "bus", id: "kick", label: "Kick", title: "Set the kick length",
      axis: { key: "kickDecayMs", low: "Tight", high: "Long", unit: "ms", values: [40, 70, 108, 165, 245] } },
    { type: "Steps", kind: "bus", id: "hats", label: "Hats", title: "Place the hi-hats", key: "hats",
      presets: { Sparse: "0020000000200000", Offbeat: "0020002000200020", Rolling: "1021102110211121" } },
  ],
  preview({ bassHz, bassDecayMs, kickDecayMs, hats }) {
    const tone = instrument(ctx => {
      const cutoff = control.map(env.exp({ from: norm(1), to: norm(0), time: ms(155) }), {
        input: [norm(0), norm(1)], output: [hz(115), hz(bassHz)],
      });
      const raw = mix(saw(ctx.note).mul(.46), square(ctx.note.transpose(cents(1204)), { width: norm(.32) }).mul(.21));
      return mix(svf12(raw, { mode: "lowpass", cutoff, q: q(1.65) }), sine(ctx.note).mul(.26));
    }, { ampEnvelope: env.adsr({ attack: ms(2), decay: ms(bassDecayMs), sustain: norm(.04), release: ms(30) }) })
      .voices(2).id("ink");
    const bass = degrees("~ ~ 0 7 ~ 0 2 ~ ~ 0 ~ 4 ~ 3 2 ~", {
      key: key("A", "minor"), octave: 1, duration: beats(.48),
    }).sound(tone).gain(dB(-3)).id("bass-line");
    const kick = s(kick808({ tune: hz(49), decay: ms(kickDecayMs), level: dB(-6) }).id("pulse"))
      .pattern("x*4").gain(dB(-3)).id("kick-line");
    const top = s(bank({ closed: hat({ decay: ms(34) }).id("closed"), open: hat({ decay: ms(112) }).id("open") }))
      .pattern([...hats].map(v => ["~", "x:closed", "x:open"][Number(v)]).join(" ")).gain(dB(-14)).id("hat-line");
    const layers = [kick, bass, top];
    return project({
      tempo: bpm(120), arrangement: arrange(section("loop", {length: bars(1), layers})).id("song"),
      master: master({ input: bus({id: "main", input: [
        bus({id: "kick", input: kick}), bus({id: "bass", input: bass}), bus({id: "hats", input: top}),
      ], gain: dB(0)}) }).id("master"),
      executionContext: projectContext(import.meta.url),
    });
  },
};

export default auditionCanvas.preview(initial);
