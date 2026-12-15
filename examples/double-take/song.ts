// One processor and one panel, each instantiated twice. The score owns all five values.
import {
  arrange, bars, beats, bpm, bus, dB, defineEffect, env, hat, hz, instrument,
  kick808, master, mix, ms, noise, norm, notes, project, projectContext,
  reverb, s, section, sine, type AuditionCanvas,
} from "audiocode";
import artifact from "./oxide.dsp.ts";
import { tapePanel } from "./reels.ts";

export const songTitle = "Double Take";
export const takeNote = "Drag either tape head right for a softer tone or up for more pitch drift.";

const oxide = defineEffect(artifact, {
  name: "Oxide", maxTail: ms(10),
  parameters: {
    wear: { default: norm(.4), min: 0, max: 1 },
    drift: { default: norm(.3), min: 0, max: 1 },
  },
});

const decay = (time: number) => env.exp({ from: norm(1), to: norm(.001), time: ms(time) });
const piano = instrument(v => mix(
  sine(v.note).mul(.64).mul(decay(2800)),
  sine(v.note.times(2.003)).mul(.18).mul(decay(1250)),
  sine(v.note.times(4.01)).mul(.09).mul(decay(260)),
  noise("brown").mul(.04).mul(decay(34)),
), { ampEnvelope: env.adsr({ attack: ms(6), decay: ms(200), sustain: norm(.84), release: ms(290) }) })
  .voices(12).id("tines").randomStream("keys");
const rim = instrument(() => mix(
  noise("white").mul(.24).mul(decay(160)),
  sine(hz(219)).mul(.55).mul(decay(110)),
), { ampEnvelope: env.adsr({ attack: ms(1), decay: ms(80), sustain: norm(.1), release: ms(45) }) })
  .id("rim").randomStream("snare");
const drums = [
  s(kick808({ tune: hz(50), decay: ms(215), level: dB(-7) }).id("kick"))
    .pattern("x ~ ~ x ~ ~ x ~").id("beat"),
  s(rim).pattern("~ x ~ x").nudge(ms(12)).gain(dB(-4)).id("backbeat"),
  s(hat({ decay: ms(52) }).id("hat")).pattern("~ x x ~ ~ x ~ x")
    .swing(norm(.13), { subdivision: 2 }).gain(dB(-13)).id("hats"),
];
const chords = [
  ["D3","F#3","A3","C#4","E4"], ["C#3","E3","G#3","B3","E4"],
  ["B2","D3","F#3","A3","C#4"], ["A2","C#3","E3","G#3","B3"],
].map((p,i) => notes(p,{duration:beats(3.2)}).sound(piano).gain(dB(-12)).id("chord-"+i));
const replies = [["A4","F#4"],["G#4","E4"],["F#4","C#5"],["B4","E4"]]
  .map((p,i) => notes(p,{duration:beats(1.35)}).sound(piano).nudge(beats(1.5))
    .gain(dB(-15)).id("answer-"+i));
const arrangement = arrange(...chords.map((chord,i) => section("bar-"+i, {
  length: bars(1), layers: [chord,replies[i]!,...drums],
})));

const initial = { pianoWear: .4, pianoDrift: .3, drumWear: .8, drumDrift: .1, room: .35 };
const values = Array.from({length: 21}, (_,i) => i/20);
const knob = (key: keyof typeof initial, label: string) =>
  ({key,label,values,unit:"norm",low:"0%",high:"100%"});

function score(v: typeof initial) {
  const keys = bus({id:"piano",input:[...chords,...replies],chain:[
    oxide({wear:norm(v.pianoWear),drift:norm(v.pianoDrift)}).id("piano-oxide"),
  ]});
  const rhythm = bus({id:"drums",input:drums,chain:[
    oxide({wear:norm(v.drumWear),drift:norm(v.drumDrift)}).id("drum-oxide"),
  ]});
  return project({
    executionContext:projectContext(import.meta.url), tempo:bpm(88), arrangement,
    master:master({input:bus({id:"mix",input:[keys,rhythm],gain:dB(-6),chain:[
      reverb({size:norm(.64),decay:ms(1450),damping:norm(.45),mix:norm(v.room),maxTail:ms(1900)}),
    ]})}),
  });
}

export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial,
  controls: [
    { type:"Panel", id:"piano-tape", label:"Piano", ...tapePanel,
      bind:{ wear:"pianoWear", drift:"pianoDrift" } },
    { type:"Knobs", id:"piano", kind:"bus", label:"Piano", title:"Piano",
      knobs:[knob("pianoWear","Wear"),knob("pianoDrift","Drift")] },
    { type:"Panel", id:"drum-tape", label:"Drums", ...tapePanel,
      bind:{ wear:"drumWear", drift:"drumDrift" } },
    { type:"Knobs", id:"drums", kind:"bus", label:"Drums", title:"Drums",
      knobs:[knob("drumWear","Wear"),knob("drumDrift","Drift")] },
    { type:"Slider", id:"room", label:"Room", title:"Room",
      axis:{key:"room",values,unit:"norm",low:"Dry",high:"Wet"} },
  ],
  layout: {type:"Stack",children:[
    {type:"Row",children:[
      {type:"Stack",children:["piano-tape","piano"]},
      {type:"Stack",children:["drum-tape","drums"]},
    ]},
    "room",
  ]},
  preview: score,
};
export default score(initial);
