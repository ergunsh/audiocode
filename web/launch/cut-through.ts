// Cut Through · F minor · two-step
// audiocode samples add club/kick club/clap club/hat club/open dust/snare dust/ghost dust/stick hands/shaker hands/low hands/mute hands/bongo keys/tine bass/rubber
import {
  type AuditionCanvas, NotePattern, arrange, bank, bars, beats, bipolar, bpm, bus, dB, delayFx, env, master,
  ms, norm, note, notes, pitch, player, project, projectContext, reverb, s, sample, section, seq, silence as _,
} from "audiocode";

export const songTitle = "Cut Through";
const kick = s(player(sample("club/kick"))).pattern("x ~ ~ ~  ~ ~ x ~  ~ ~ <~ x> x  ~ ~ ~ ~").id("thud");
const clap = s(player(sample("club/clap"))).pattern("~ x ~ x").nudge(ms(9)).gain(dB(-8)).id("clap");
const snare = s(player(sample("dust/snare"))).pattern("~ x ~ x").gain(dB(-11)).id("snap");
const hat = s(player(sample("club/hat"))).pattern("~ ~ x ~  ~ x x ~  ~ ~ x ~  ~ ~ x <x ~>")
  .swing(norm(.59),{subdivision:4}).gain(dB(-11)).id("tick");
const shaker = s(player(sample("hands/shaker"))).pattern("~ x ~ x  ~ ~ ~ x  ~ x ~ ~  ~ x ~ ~")
  .nudge(ms(18)).gain(dB(-12)).id("rush");
const short = env.adsr({attack:ms(3),decay:ms(90),sustain:norm(.75),release:ms(43)});
const low = (n:string,len=.42) => note(n,{duration:beats(len)});
const bass = NotePattern.from(seq(
  low("F1",.84),_,_,low("C2"), _,low("F2",.58),_,low("Eb2"),
  low("Db2",.81),_,_,_, _,low("Ab1"),_,low("C2"),
  low("Ab1",.63),_,_,low("Ab2"), _,low("G2"),_,low("Eb2"),
  low("Eb2",.8),_,_,_, low("Bb1"),_,low("C2"),low("Eb2",.29),
)).cycle(bars(4)).sound(player(sample("bass/rubber"),{rootNote:pitch("A1"),mode:"gated",ampEnvelope:short})
  .voices(2)).id("low");
const stab = (...chord:string[])=>notes(chord,{duration:beats(.27)});
const fm=stab("Ab3","C4","Eb4","G4"), db=stab("Ab3","C4","Eb4","F4");
const ab=stab("G3","C4","Eb4","Bb4"), eb=stab("G3","Bb3","D4","F4");
const keys = NotePattern.from(seq(
  _,fm,_,_, _,_,fm,_, _,db,_,_, _,db,_,_,
  _,ab,_,_, _,_,ab,_, eb,_,_,eb, _,_,_,_,
)).cycle(bars(4)).sound(player(sample("keys/tine"),{rootNote:pitch("C4"),mode:"gated",ampEnvelope:short})
  .voices(10)).nudge(ms(16)).gain(dB(-5)).id("chops");
const kit = player(bank({ low:sample("hands/low"), tap:sample("hands/mute"), skin:sample("hands/bongo"),
  rim:sample("dust/stick"), ghost:sample("dust/ghost") })).voices(4);

const hands=s(kit).pattern("~ x:rim ~ x:skin  ~ ~ x:tap ~  x:low ~ ~ x:ghost  ~ x:tap ~ <x:skin ~>")
  .swing(norm(.6),{subdivision:4}).gain(dB(-6)).id("bounce");
const hats=player(bank({short:sample("club/hat"),long:sample("club/open")})).voices(8);
export const patterns = [
  {label:"Pocket",patch:{hats:"0010001000100010"}},
  {label:"Skip",patch:{hats:"0010012000100110"}},
  {label:"Tumble",patch:{hats:"1011012010110112"}},
];
const initial = patterns[0]!.patch;
export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial,loopBars:[5,8],
  controls:[{
    type:"Steps",id:"groove",key:"hats",label:"Hi-hats",title:"Tap a rhythm",
    presets:Object.fromEntries(patterns.map(p=>[p.label,p.patch.hats])),solo:[{kind:"bus",id:"hats"}],
  }],
  layout:{type:"Stack",children:["groove",{type:"Waveform",source:"hats"},{type:"Envelope",source:"hats"}]},
  preview(values){
    const pattern=[...values.hats].map(v=>v==="0"?"~":v==="1"?"x:short":"x:long").join(" ");
    const groove=s(hats).pattern(pattern).gain(dB(-8)).id("shuffle-hats");
    const song=arrange(
      section("pickup",{length:bars(4),layers:[keys,kick,clap,hat,bass]}),
      section("shuffle",{length:bars(4),layers:[keys,kick,clap,snare,groove,bass,shaker,hands]}),
      section("cut",{length:bars(2),layers:[keys,clap,bass,shaker]}),
      section("return",{length:bars(2),layers:[keys,kick,clap,snare,bass,hat]}),
    );
    const beat=bus({id:"kit",input:[kick,clap,snare,hat]});
    const tops=bus({id:"hats",input:groove,pan:bipolar(-.18)});
    const bottom=bus({id:"bass",input:bass});
    const chords=bus({id:"keys",input:keys,chain:[delayFx({time:beats(.75),mix:norm(.19),feedback:norm(.27),maxTail:ms(1300)})]});
    const drums=bus({id:"hands",input:[hands,shaker],pan:bipolar(.16),chain:[
      reverb({size:norm(.34),damping:norm(.6),decay:ms(460),mix:norm(.14),maxTail:ms(700)}),
    ]});
    return project({tempo:bpm(132),arrangement:song,executionContext:projectContext(import.meta.url),
      master:master({input:bus({id:"main",input:[beat,tops,bottom,chords,drums],gain:dB(-4.5)})})});
  },
};
export default auditionCanvas.preview(initial);
