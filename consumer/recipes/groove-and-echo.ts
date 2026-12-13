// Shape the groove while the kick and bass stay put. Try a hat pattern,
// then balance the short hits against the snare repeats in the same loop.
import {
  type AuditionCanvas, arrange, bars, beats, bpm, bus, dB, degrees, delayFx, env, hat,
  hz, key, kick808, master, ms, norm, project, projectContext, s, section, snare909, subtractive,
} from "audiocode";

export const songTitle = "Late Shift";
export const takeNote = "Pick a rhythm. Turn up the swing and listen for the echo between the hats.";
const kick = s(kick808({ tune: hz(48), decay: ms(180) }).id("kick"))
  .pattern("x*4").id("kick-part");
const bass = degrees("0 ~ 0 3 0 ~ 5 3", {
  key: key("D", "minor"), octave: 2, duration: beats(.25),
}).sound(subtractive({
  oscillators: [{ wave: "saw", level: dB(-16) }],
  filter: { type: "svf12", cutoff: hz(600) },
  ampEnvelope: env.adsr({ attack: ms(3), decay: ms(80), sustain: norm(.5), release: ms(50) }),
}).voices(1).id("bass")).gain(dB(-3)).id("bass-part");

const snare = s(snare909({ decay: ms(82), tone: norm(.3) }).id("snap"))
  .pattern("~ x ~ x").gain(dB(-10)).id("snare-part");
const initial = { feel: 2, swing: 50, decay: 42, echo: 25, repeats: 35 };
const percent = Array.from({ length: 13 }, (_, i) => i * 5);
export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial,
  layout: { type: "Stack", children: [
    "pattern",
    { type: "Row", children: [
      { type: "Stack", children: [{ type: "Waveform", source: "tops", title: "Hat accents" }, "tops"] },
      { type: "Stack", children: [{ type: "Envelope", source: "backbeat", title: "Echo decay" }, "backbeat"] },
    ] },
  ] },
  controls: [
    { type: "Choice", id: "pattern", label: "Pattern", title: "Closed hats",
      key: "feel", options: ["Steady", "Skipping", "Rolling"], solo: [{ kind: "bus", id: "tops" }] },
    { type: "Knobs", id: "tops", kind: "bus", label: "Hats", title: "Groove", knobs: [
      { key: "swing", label: "Swing", low: "Straight", high: "Loose", unit: "%", values: [0, 12.5, 25, 37.5, 50, 62.5, 75] },
      { key: "decay", label: "Decay", low: "Tight", high: "Soft", unit: "ms", values: [18, 26, 34, 42, 50, 62, 78] },
    ] },
    { type: "Knobs", id: "backbeat", kind: "bus", label: "Snare", title: "Space", knobs: [
      { key: "echo", label: "Echo", low: "Dry", high: "Wet", unit: "%", values: percent },
      { key: "repeats", label: "Repeats", low: "Short", high: "Long", unit: "%", values: percent },
    ] },
  ],
  preview({ feel, swing, decay, echo, repeats }) {
    const pattern = feel === 1 ? "~ ~ x ~  ~ x x ~  ~ ~ x ~  ~ x x x"
      : feel === 2 ? "~ x x x  ~ x x ~  ~ x x x  ~ x x x" : "~ x ~ x  ~ x ~ x  ~ x ~ x  ~ x ~ x";
    const hats = s(hat({ decay: ms(decay) }).id("hat")).pattern(pattern)
      .swing(norm(swing / 100), { subdivision: 4 })
      .gain(dB(feel === 2 ? -16 : feel === 1 ? -14 : -12)).id("hat-part");
    const backbeat = bus({ id: "backbeat", input: snare, chain: [
      delayFx({ time: beats(.75), stereo: "ping-pong", mix: norm(echo / 100),
        feedback: norm(repeats / 100), damping: norm(.35), maxTail: ms(2400) }),
    ] });
    return project({
      tempo: bpm(128), executionContext: projectContext(import.meta.url),
      arrangement: arrange(section("stride", { length: bars(2), layers: [kick, hats, bass, snare] })),
      master: master({ input: bus({ id: "main", gain: dB(-6), input: [
        bus({ id: "drums", input: kick }), bus({ id: "tops", input: hats }), bus({ id: "low", input: bass }), backbeat,
      ] }) }),
    });
  },
};
export default auditionCanvas.preview(initial);
