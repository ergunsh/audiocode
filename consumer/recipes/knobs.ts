// A listening sketch based on bars 33–36 of After the Last Train.
// Copy into a project and run audiocode dev with this file. Save variation records all four values together.
import {
  arrange, bars, beats, bipolar, bpm, bus, cents, dB, degrees, delayFx, env, hz,
  instrument, key, kick808, master, mix, ms, noise, norm, notes, octaves,
  project, projectContext, reverb, s, section, send, sine, tri,
  type AuditionCanvas, type PlayablePattern,
} from "audiocode";

export const songTitle = "After the Last Train";
export const takeNote = "Turn Touch toward Glass for a brighter attack. Save a variation to come back to it.";
const initial = { touch: 20, height: 50, movement: 80, harmony: 25 };
const steps = [0, 25, 50, 75, 100];
const decay = (time: number) => env.exp({ from: norm(1), to: norm(0.001), time: ms(time) });
const scale = key("D", "minor");
const phrase = [
  ["D2",  ["F3", "A3", "E4"], "0 4 8 2 4 7 8 4",  "~ 9 ~ 8 ~ ~ 7 ~"],
  ["D2",  ["F3", "A3", "E4"], "0 4 8 2 4 7 4 1",  "~ ~ 4 ~ ~ 8 ~ ~"],
  ["Bb1", ["F3", "A3", "D4"], "-2 2 7 4 2 5 7 4", "~ 9 ~ ~ 7 ~ 5 ~"],
  ["Bb1", ["F3", "A3", "C4"], "-2 2 6 4 2 5 4 1", "~ ~ 4 ~ 2 ~ ~ ~"],
] as const;

export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial, loopBars: [1, 4],
  controls: [{
    type: "Knobs", kind: "bus", id: "keys", label: "Keys", title: "Shape the keys",
    knobs: [
      { key: "touch", label: "Touch", low: "Felt", high: "Glass", unit: "%", values: Array.from({length: 21}, (_, i) => i * 5) },
      { key: "height", label: "Height", low: "Low", high: "High", unit: "%", values: steps },
      { key: "movement", label: "Movement", low: "Still", high: "Flowing", unit: "%", values: [0, 20, 40, 60, 80, 100] },
      { key: "harmony", label: "Harmony", low: "Calm", high: "Tense", unit: "%", values: steps },
    ],
  }],
  preview({ touch, height, movement, harmony }) {
    const glass = touch / 100;
    const keys = instrument(v => mix(
      sine(v.note).mul(.7).mul(decay(5200)),
      sine(v.note.transpose(cents(2.8))).mul(.23).mul(decay(3900)),
      sine(v.note.times(2.001)).mul(.09 + .32 * glass).mul(decay(2500)),
      sine(v.note.times(3.006)).mul(.025 + .24 * glass).mul(decay(1400)),
      sine(v.note.times(4.014)).mul(.008 + .18 * glass).mul(decay(850)),
      noise("brown").mul(.01 + .075 * glass).mul(decay(38)),
    ).lp(hz(950 + 5100 * glass)), {
      ampEnvelope: env.adsr({ attack: ms(32 - 30 * glass), decay: ms(35), sustain: norm(.92), release: ms(750) }),
    }).voices(12).id("felt-keys").randomStream("felt-hammers");
    const organ = instrument(v => tri(v.note).mul(.4).add(sine(v.note.transpose(cents(-4))).mul(.4)).lp(hz(760)), {
      ampEnvelope: env.adsr({ attack: ms(425), decay: ms(600), sustain: norm(.68), release: ms(1350) }),
    }).voices(8).id("organ-tone");
    const bass = instrument(v => sine(v.note).add(tri(v.note).mul(.16)), {
      ampEnvelope: env.adsr({ attack: ms(22), decay: ms(950), sustain: norm(.36), release: ms(420) }),
    }).voices(2).id("round-bass");
    const wood = instrument(v => tri(v.note).add(sine(v.note.times(2)).mul(.1)).mul(decay(435)).lp(hz(1250)), {
      ampEnvelope: env.adsr({ attack: ms(6), decay: ms(150), sustain: norm(.25), release: ms(155) }),
    }).voices(3).id("wooden-sequence");
    const kick = kick808({ tune: hz(47), decay: ms(145), pitchDrop: octaves(.7), drive: norm(.06) }).id("soft-pulse");

    const lanes: Record<"keys" | "organ" | "bass" | "pulse", PlayablePattern[]> = { keys: [], organ: [], bass: [], pulse: [] };
    const sections = phrase.map(([root, chord, figure, tune], i) => {
      const layers: PlayablePattern[] = [];
      function add(channel: keyof typeof lanes, line: PlayablePattern) {
        const part = line.id(channel + "-" + i + "-" + layers.length);
        lanes[channel].push(part);
        layers.push(part);
      }
      // Fill the gaps around the melody. The wooden pulse below keeps its original notes.
      const rootDegree = i < 2 ? 0 : -2;
      const colors = [
        [0, 4, 7, 2, 4, 7, 9, 4],
        [0, 4, 8, 2, 4, 7, 8, 4],
        [0, 5, 9, 3, 5, 8, 7, 3],
        [0, 6, 8, 3, 6, 10, 8, 5],
        [1, 5, 8, 3, 6, 10, 8, 6],
      ][harmony / 25]!;
      const thresholds = [0, 80, 40, 60, 20, 100, 40, 80];
      const line = colors.map((degree, n) => {
        if (movement < thresholds[n]!) return "~";
        const shift = height < 50 ? -7 : height === 100 || height === 75 && n % 2 ? 7 : 0;
        return String(rootDegree + degree + shift);
      }).join(" ");
      add("keys", degrees(line, { key: scale, octave: 4, duration: beats(2.4 - movement / 80), velocity: norm(.78) })
        .sound(keys).humanize({ velocity: norm(.16), seed: 349 + i })
        .swing(norm(.125), { subdivision: 2 }).gain(dB(-14 - 1.5 * glass)));
      const octave = height === 0 ? 3 : height >= 75 ? 5 : 4;
      add("keys", degrees(tune, { key: scale, octave, duration: beats(2.25), velocity: norm(.72) })
        .sound(keys).nudge(beats(3 / 64)).gain(dB(-13 - 1.5 * glass)));
      add("bass", notes([root], { duration: beats(3.5) }).sound(bass).gain(dB(-18)));
      add("organ", notes([...chord], { duration: beats(3.75) }).sound(organ).gain(dB(-24)));
      const a = figure.split(" ");
      const pulse = [0,1,3,1,0,3,1,4,0,1,3,1,0,4,1,7].map(n => a[n]).join(" ");
      add("pulse", degrees(pulse, { key: scale, octave: 3, duration: beats(.25), velocity: norm(.7) })
        .sound(wood).humanize({ velocity: norm(.2), seed: 751 + i }).gain(dB(-23)));
      add("pulse", s(kick).pattern("x ~ ~ ~ x ~ ~ ~").gain(dB(-22)));
      return section("bar-" + (33 + i), { length: bars(1), layers });
    });
    const piano = bus({ id: "keys", input: lanes.keys, pan: bipolar(-.12) });
    const room = send({ id: "room", source: piano, level: dB(-10), chain: [
      reverb({ size: norm(.79), decay: ms(2350), damping: norm(.68), predelay: ms(21), mix: norm(1), maxTail: ms(4500) }),
    ] });
    const pulse = bus({ id: "pulse", input: lanes.pulse, chain: [
      delayFx({ time: beats(.75), feedback: norm(.27), damping: norm(.68), stereo: "ping-pong", mix: norm(.16), maxTail: ms(2800) }),
    ] });
    const main = bus({ id: "main", input: [piano, room, pulse,
      bus({ id: "bass", input: lanes.bass }), bus({ id: "organ", input: lanes.organ, pan: bipolar(.18) }),
    ] });
    return project({ arrangement: arrange(...sections).id("passage"), tempo: bpm(88),
      master: master({ input: main }), executionContext: projectContext(import.meta.url) });
  },
};
export default auditionCanvas.preview(initial);
