// Felt Room · a piano trio with bowed metal, in E minor
// audiocode samples add keys/grand keys/warm keys/high tone/harp air/bow bass/pick
import {
  type AuditionCanvas, type NoteSpec, NotePattern, arrange, bars, beats, bipolar, bpm, bus, dB, env, master, ms,
  norm, note, notes, pitch, player, project, projectContext, reverb, sample, section, seq, silence as _,
} from "audiocode";

export const songTitle = "Felt Room";
const hit = (n: string, velocity = .7) => note(n, {velocity:norm(velocity)});
const piano = player(sample("keys/grand"),{rootNote:pitch("C4")}).voices(12);
const cue = NotePattern.from(seq(
  hit("B4",.5),_,_,_,hit("A4",.4),_, hit("E4",.45),_,_,_,_,_,
)).cycle(bars(2)).sound(player(sample("keys/high"),{rootNote:pitch("C5")}).voices(4)).id("opening");
const chord = (...n: string[]) => notes(n,{velocity:norm(.6)});
const left = NotePattern.from(seq(
  chord("E3","B3","F#4"),_,_,_,_,_, chord("C3","G3","E4"),_,_,_,_,_,
  chord("G3","D4","B3"),_,_,_,_,_, chord("D3","A3","E4"),_,_,_,_,_,
)).cycle(bars(4)).sound(player(sample("keys/warm"),{rootNote:pitch("C3")}).voices(16)).gain(dB(-4)).id("left");
const strings = NotePattern.from(seq(
  chord("G4","B4"),chord("E4","B4"),chord("D4","A4"),chord("F#4","A4"),
)).cycle(bars(4)).sound(player(sample("air/bow"),{rootNote:pitch("A5")}).voices(10)).gain(dB(-11)).id("bow");
const low = (n:string) => note(n,{duration:beats(3.2),velocity:norm(.65)});
const bass = NotePattern.from(seq(low("E2"),low("C2"),low("G1"),low("D2"))).cycle(bars(4))
  .sound(player(sample("bass/pick"),{rootNote:pitch("A1"),mode:"gated",
    ampEnvelope:env.adsr({attack:ms(45),decay:ms(480),sustain:norm(.5),release:ms(330)})}).voices(2))
  .gain(dB(-8)).id("wood");
const harp = NotePattern.from(seq(
  _,_,hit("B3"),_,hit("F#4",.51),_, _,hit("G3"),_,_,hit("B3",.5),_,
  _,_,hit("D4"),_,hit("B3",.5),_, _,_,hit("A3"),_,_,hit("E4",.38),
)).cycle(bars(4)).sound(player(sample("tone/harp"),{rootNote:pitch("D4")}).voices(8))
  .nudge(ms(21)).gain(dB(-8)).id("plucks");
const ending = NotePattern.from(seq(chord("E3","B3","G4","F#4"),_,_,_))
  .cycle(bars(2)).sound(piano).gain(dB(-2)).id("resolve");
const space = (mix:number) => reverb({size:norm(.83),decay:ms(2200),damping:norm(.5),
  predelay:ms(24),mix:norm(mix),maxTail:ms(2800)});

const keys = ["n1","n2","n3","n4","n5","n6","n7","n8"] as const;
const levels = ["–","D4","E4","G4","A4","B4","D5","E5"];
const phrase = (line: number[]) => Object.fromEntries(keys.map((k,i)=>[k,line[i]!]));
export const patterns = [
  {label:"Falling",patch:phrase([5,0,4,3,2,0,1,0])},
  {label:"High reply",patch:phrase([0,3,5,0,7,0,6,5])},
  {label:"Unhurried",patch:phrase([0,5,0,0,3,0,4,0])},
];
const initial = patterns[0]!.patch;
export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial,loopBars:[3,6],
  controls:[{
    type:"PianoRoll",id:"line",label:"Piano",title:"Draw a melody",
    keys,levels,solo:[{kind:"bus",id:"piano"}],
  }],
  layout:{type:"Stack",children:[
    {type:"Row",children:patterns.map(p=>({type:"Button" as const,...p}))},
    "line",{type:"Waveform",source:"piano"},{type:"Envelope",source:"piano"},
  ]},
  preview(values){
    const line=keys.map(k=>values[k]?hit(levels[values[k]!]!):_);
    const melody=NotePattern.from(seq<NoteSpec>(...line)).cycle(bars(1)).sound(piano).gain(dB(-2)).id("right");
    const song=arrange(
      section("threshold",{length:bars(2),layers:[left,cue]}),
      section("window",{length:bars(4),layers:[left,melody,harp,bass,strings]}),
      section("still",{length:bars(2),layers:[ending]}),
    );
    const bed=bus({id:"felt",input:[left,cue,ending],pan:bipolar(-.1),chain:[space(.22)]});
    const lead=bus({id:"piano",input:melody,pan:bipolar(.08),chain:[space(.18)]});
    const bow=bus({id:"bowed",input:strings,chain:[space(.31)]});
    const plucks=bus({id:"harp",input:harp,pan:bipolar(-.25),chain:[space(.32)]});
    const root=bus({id:"bass",input:bass});
    return project({tempo:bpm(76),arrangement:song,executionContext:projectContext(import.meta.url),
      master:master({input:bus({id:"main",input:[bed,root,plucks,lead,bow],gain:dB(-3)})})});
  },
};
export default auditionCanvas.preview(initial);
