// Dokuz Adım · Circle dance · 2 + 2 + 2 + 3
// The two leads come from the circle dance and its brass answer.
// In the third take the players hand off the melody every two bars.
import {
  type AuditionCanvas, arrange, audioClip, bars, beats, bipolar, bpm, bus,
  compressor, dB, dbfs, dbtp, delayFx, eq, hz, limiter, master, ms, norm,
  project, projectContext, ratio, reverb, sample, section, send,
} from "audiocode";

export const songTitle = "Dokuz Adım";
const initial = { variation: 0, pan: 0, distance: 0 };
const leads = ["clarinet", "trumpet", "exchange"] as const;
export const recordings = ["rhythm", "bottom", "trombone", "backing", ...leads];
const clip = (name: string) => audioClip(sample("dokuz/" + name), { duration: bars(8) }).id(name + "-clip");

export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial, loopBars: [1, 8],
  controls: [
    { type: "Choice", id: "melody", label: "Lead", title: "Lead", key: "variation",
      options: ["Clarinet", "Trumpet", "Trade lines"], solo: [{kind: "bus", id: "lead"}] },
    { type: "Pad", id: "position", label: "Lead", title: "Place the lead",
      x: { key: "pan", low: "Left", high: "Right", unit: "%", values: Array.from({length: 21}, (_,i) => i*10-100) },
      y: { key: "distance", low: "Near", high: "Far", unit: "%", values: Array.from({length: 11}, (_,i) => i*10) } },
  ],
  layout: { type: "Row", children: ["melody", "position"] },
  preview({variation, pan, distance}) {
    const drums = clip("rhythm"), bass = clip("bottom"), brass = clip("trombone");
    const chords = clip("backing"), tune = clip(leads[variation]!);
    const dance = section("circle-dance", { length: bars(8), layers: [drums, bass, brass, chords, tune] });
    const depth = distance / 100;
    const lead = bus({
      id: "lead", input: tune, pan: bipolar(pan/100), gain: dB(-15*depth),
      chain: depth ? [
        eq([{type:"high-shelf",frequency:hz(2300),gain:dB(-10*depth)}]),
        delayFx({time:beats(.75),feedback:norm(0),mix:norm(.35*depth),maxTail:ms(400)}),
      ] : [],
    });
    const rhythm = bus({id: "drums", input: drums});
    const trombone = bus({id: "trombone", input: brass});
    const backing = bus({id: "chords", input: chords});
    const courtyard = (id: string, source: typeof lead) => send({
      id, source, level: dB(-14.5), chain: [
        eq([{type:"highpass",frequency:hz(210)}]),
        reverb({size:norm(.58),predelay:ms(21),decay:ms(1240),damping:norm(.52),mix:norm(1),maxTail:ms(1690)}),
      ],
    });
    const terrace = send({id: "terrace", source: rhythm, level: dB(-11), chain: [
      eq([{type:"highpass",frequency:hz(320)}]),
      reverb({size:norm(.39),predelay:ms(13),decay:ms(690),damping:norm(.46),mix:norm(1),maxTail:ms(915)}),
    ]});
    const main = bus({id: "main", gain: dB(-3.7), input: [
      rhythm, terrace, bus({id: "tuba", input: bass}),
      trombone, courtyard("brass-room", trombone), backing, courtyard("chord-room", backing),
      lead, courtyard("lead-room", lead),
    ]});
    return project({
      meter: [9, 8], tempo: bpm(150), arrangement: arrange(dance),
      executionContext: projectContext(import.meta.url),
      master: master({input: main, chain: [
        compressor({threshold:dbfs(-15),ratio:ratio(1.65),attack:ms(23),release:ms(105),knee:dB(4),makeup:dB(1)}),
        limiter({ceiling:dbtp(-1.3),release:ms(82),lookahead:ms(4)}),
      ]}),
    });
  },
};
export default auditionCanvas.preview(initial);
