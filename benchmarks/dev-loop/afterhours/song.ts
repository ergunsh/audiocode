import {
  arrange, bank, bars, beats, bipolar, bpm, bus, cents, control, dB, dbtp, degrees,
  delayFx, env, hat, hz, instrument, key, kick808, limiter, master, mix, ms,
  norm, notes, project, projectContext, q, reverb, s, saw, section, send,
  sine, snare909, svf12, tri, type AuditionCanvas, type PlayablePattern,
} from "audiocode";

export const songTitle = "Afterhours";
export const takeNote = "Try the four knobs, change the arpeggio or redraw the hi-hats while playing.";

// Save one of these changes while listening. After Canvas edits choose “Open new take”.
const kickHz = 48;        // Try 64 for a higher thump.
const bassDb = -8;        // Try -18 to pull back the bass.
const echoBeats = .75;    // Try .5 for straight eighths.
const voiceSpread = 6;    // Try 16 for a wider detune.

const initial = { bite: 50, glint: 50, trail: 50, lift: 50, hats: "1021102100211021", mode: 1 };
const values = Array.from({length: 21}, (_, n) => n * 5);
const minor = key("D", "minor");
const adsr = (a: number, d: number, s: number, r: number) =>
  env.adsr({ attack: ms(a), decay: ms(d), sustain: norm(s), release: ms(r) });
const sweep = (low: number, high: number, time: number) =>
  control.map(env.exp({ from: norm(1), to: norm(0), time: ms(time) }), {
    input: [norm(0), norm(1)], output: [hz(low), hz(high)],
  });
const ride = (...points: [number, number][]) => env.curve(points.map(([bar, gain]) =>
  ({ at: ms((bar - 1) * 1920), value: dB(gain) })), { scope: "project" });

// Two bars per harmony. The upper voices hold A across the first three changes.
const harmony = [
  { bass: 0, bed: ["F3","A3","E4"], steps: [0,4,8,7,9] },
  { bass: 5, bed: ["F3","A3","D4"], steps: [-2,2,7,4,9] },
  { bass: 2, bed: ["C3","A3","G4"], steps: [2,6,10,4,11] },
  { bass: 6, bed: ["E3","G3","D4"], steps: [-1,3,7,6,8] },
];
const call = [
  "~ 4 7 8 ~ ~ 7 ~", "2 ~ ~ 1 ~ 0 ~ ~",
  "~ 4 7 9 ~ ~ 8 ~", "7 ~ ~ ~ ~ 4 3 ~",
  "~ 4 7 8 ~ ~ 11 ~", "9 ~ ~ 8 ~ 4 ~ ~",
  "3 ~ 6 ~ ~ 7 8 ~", "4 ~ ~ 3 1 ~ ~ ~",
];

const bassVoice = (bite: number) => instrument(v => mix(sine(v.note).mul(.64),
  svf12(saw(v.note).mul(.46), { mode: "lowpass", cutoff: sweep(104, 310 + bite * 9, 118), q: q(1.25) })),
  { ampEnvelope: adsr(3, 135, .23, 24) }).voices(2).id("motor");

export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial,
  layout: { type: "Stack", children: [
    { type: "Row", children: [
      { type: "Button", label: "Half light", patch: { bite: 15, glint: 10, trail: 25, lift: 20, hats: "0020002000200020", mode: 0 } },
      { type: "Button", label: "Original", patch: initial },
      { type: "Button", label: "Overdrive", patch: { bite: 100, glint: 95, trail: 85, lift: 95, hats: "1121112111211121", mode: 2 } },
    ] },
    "main", "pulse", "drums",
  ] },
  controls: [{
    type: "Knobs", kind: "bus", id: "main", label: "Afterhours", title: "Tone and space",
    knobs: [
      { key: "bite", label: "Bass", low: "Round", high: "Acid", unit: "%", values },
      { key: "glint", label: "Arp", low: "Muted", high: "Glass", unit: "%", values },
      { key: "trail", label: "Echo", low: "Close", high: "Distant", unit: "%", values },
      { key: "lift", label: "Hook", low: "Veiled", high: "Open", unit: "%", values },
    ],
  }, {
    type: "Choice", id: "pulse", key: "mode", label: "Arp", title: "Arpeggio",
    solo: [{kind: "bus", id: "lights"}], options: ["Half time", "Cascade", "Reverse"],
  }, {
    type: "Steps", id: "drums", kind: "bus", label: "Drums", title: "Hi-hats", key: "hats",
    presets: { Offbeat: "0020002000200020", Shuffle: "1021102100211021", Rush: "1121112111211121" },
  }],
  preview({ bite, glint, trail, lift, hats, mode }) {
    const kick = kick808({ tune: hz(kickHz), decay: ms(183), drive: norm(.2) }).id("thump");
    const snap = snare909().id("snap");
    const tick = hat({ decay: ms(36), tone: norm(.58) }).id("tick");
    const open = hat({ decay: ms(152), tone: norm(.43) }).id("air");
    const kit = bank({ closed: tick, open });
    const hatLine = [...hats].map(v => ["~", "x:closed", "x:open"][Number(v)]).join(" ");
    const bass = bassVoice(bite);
    const arp = instrument(v => mix(tri(v.note).mul(.55), saw(v.note.transpose(cents(1204))).mul(.32),
      sine(v.note.times(3.01)).mul(.14)).lp(sweep(440, 1300 + glint * 54, 132)),
      { ampEnvelope: adsr(3, 152, .06, 110) }).voices(4).id("prism");
    const pad = instrument(v => mix(saw(v.note.transpose(cents(-7))).mul(.32),
      saw(v.note.transpose(cents(6))).mul(.32), tri(v.note).mul(.36)).lp(sweep(520, 2000, 2450)),
      { ampEnvelope: adsr(370, 1400, .68, 940) }).voices(9).id("horizon");
    const lead = instrument(v => mix(saw(v.note.transpose(cents(-5))).mul(.37),
      saw(v.note.transpose(cents(voiceSpread))).mul(.37), sine(v.note).mul(.36)).lp(sweep(820, 1700 + lift * 48, 420)),
      { ampEnvelope: adsr(14, 340, .36, 245) }).voices(5).id("beacon");

    const lanes: Record<"drums" | "low" | "sky" | "lights" | "signal", PlayablePattern[]> =
      { drums: [], low: [], sky: [], lights: [], signal: [] };
    const sections = Array.from({ length: 144 }, (_, i) => {
      const bar = i + 1, phase = i % 8;
      const brk = (bar >= 33 && bar <= 40) || (bar >= 89 && bar <= 96);
      const drop = (bar >= 41 && bar <= 64) || (bar >= 97 && bar <= 128);
      const turn = phase === 7;
      const shift = bar > 64 && bar <= 96 ? 1 : bar > 112 && bar <= 128 ? 2 : 0;
      const { bass: root, bed, steps } = harmony[(Math.floor(phase / 2) + shift) % 4]!;
      const layers: PlayablePattern[] = [];
      function add(channel: keyof typeof lanes, line: PlayablePattern) {
        const part = line.id(channel + "-" + bar + "-" + layers.length);
        lanes[channel].push(part);
        layers.push(part);
      }
      const stop = [32,64,88,128,140].includes(bar);
      if (!brk && bar <= 140) {
        add("drums", s(kick).pattern(stop ? "x x x ~" : drop && turn ? "x x x x*2" : "x*4").gain(dB(-1)));
        const roll = drop ? [-1,0,0,7, -1,0,4,0, -1,0,0,4, -1,0,7,turn ? 3 : 4]
          : [-1,0,0,7, -1,0,0,-1, -1,0,0,4, -1,0,0,turn ? 3 : 7];
        const line = roll.map((n,j) => n < 0 || (stop && j >= 12) ? "~" : root + n).join(" ");
        add("low", degrees(line, { key: minor, octave: 1, duration: beats(.216) })
          .sound(bass).humanize({ velocity: norm(.12), seed: 80 + bar }).gain(dB(bassDb)));
        add("drums", s(snap).pattern(turn && !stop ? "~ ~ x ~ ~ x x ~" : "~ x ~ x").nudge(ms(7)).gain(dB(-8)));
        add("drums", s(kit).pattern(hatLine).nudge(ms(7))
          .humanize({ velocity: norm(.22), seed: bar }).gain(dB(-11)));
      }
      if (brk && phase >= 4) {
        const fill = ["x*4","x*8","x*16","x*8 ~"][phase - 4]!;
        add("drums", s(snap).pattern(fill).gain(dB(-21 + (phase - 4) * 3)));
      }
      if (!(brk && turn)) {
        add("sky", notes(bar >= 141 ? ["D3","F3","A3","E4"] : bed, { duration: beats(3.66) })
          .sound(pad).gain(dB(bar === 144 ? -31 : brk ? -18 : -23)));
        if (bar <= 140) {
          const order = [0,1,2,1,3,1,4,2, 0,1,3,2,1,4,2,1];
          if (mode === 2) order.reverse();
          const arpLine = order.map((k,j) => (mode === 0 || (brk && phase < 4)) && j % 2
            ? "~" : steps[(k + (turn && j > 7 ? 1 : 0)) % 5]).join(" ");
          add("lights", degrees(arpLine, { key: minor, octave: 3, duration: beats(.31) })
            .sound(arp).humanize({ velocity: norm(.18), seed: 200 + bar }).gain(dB(-14)));
        }
        if (bar <= 136 || bar === 141) {
          const tune = bar === 141 ? "0 ~ ~ ~" : stop ? "8 ~ 7 ~ 4 3 1 ~" : call[phase]!;
          add("signal", degrees(tune, { key: minor, octave: drop || brk ? 4 : 3, duration: beats(brk ? 1.26 : .69) })
            .sound(lead).gain(dB(-12)));
        }
      }
      const name = brk ? "drift" : drop ? "surge" : bar >= 129 ? "dawn" : "drive";
      return section(name + "-" + bar, { length: bars(1), layers });
    });
    const lights = bus({ id: "lights", input: lanes.lights, pan: bipolar(-.23),
      gain: ride([1,-2],[17,0],[32,-4],[39,1],[41,-2],[65,0],[89,-6],[97,0],[129,-2],[141,-12]) });
    const signal = bus({ id: "signal", input: lanes.signal, pan: bipolar(.09),
      gain: ride([1,-1],[17,-3],[33,0],[41,1],[65,-4],[89,0],[97,1],[129,-3]) });
    const sky = bus({ id: "sky", input: lanes.sky, pan: bipolar(.18) });
    const echo = send({ id: "echo", source: signal, level: dB(-26 + trail * .22), chain: [
      delayFx({ time: beats(echoBeats), feedback: norm(.12 + trail * .0045), damping: norm(.58),
        stereo: "ping-pong", mix: norm(1), maxTail: ms(3400) }),
    ] });
    const synths = bus({ id: "synths", input: [lights, signal, sky, echo] });
    const hall = send({ id: "hall", source: synths, level: ride([1,-13],[32,-10],[34,-5],[39,-7],[41,-14],[88,-11],[90,-5],[97,-13],[137,-10],[143,-5]),
      chain: [reverb({ size: norm(.82), decay: ms(2740), damping: norm(.62), predelay: ms(28), mix: norm(1), maxTail: ms(4600) })] });
    const main = bus({ id: "main", input: [bus({ id: "drums", input: lanes.drums }),
      bus({ id: "low", input: lanes.low }), synths, hall], gain: ride([1,0],[39,0],[40.6,-7],[41,1],[65,0],[95,0],[96.6,-7],[97,1],[129,0],[143,0],[145,-48]) });
    return project({ arrangement: arrange(...sections).id("afterhours"), tempo: bpm(125),
      master: master({ input: main, chain: [limiter({ ceiling: dbtp(-1.2), release: ms(105), lookahead: ms(2) })], ceiling: dbtp(-1) }),
      executionContext: projectContext(import.meta.url) });
  },
};
export default auditionCanvas.preview(initial);
