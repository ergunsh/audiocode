import {
 type AuditionCanvas, type Clip, project, projectContext, section, bars, sec, bpm,
 arrange, audioClip, sample, bus, master, hz, eq, dB, ms, limiter, dbtp, q
} from "audiocode"

export const songTitle="Surge"
export const takeNote="Same kick at 138 BPM. Switch the repeating figure, then turn Grit up or down. The hats open after four bars."
const initial = { pattern: 2, grit: -18, rumble: 1, pulse: -3, hats: 0 };
const voices=["kick","rumble","factory","hats","pulse","grit"] as const
const labels=["Grit","Rumble","Pulse","Hats"]
const levels=[-60,-18,-12,-9,-8,-7,-6,-5,-4,-3,-2,-1,0,1,2,3,4,5,6]
const patterns=["tunnel","steel","surge"] as const
const tempo=138
export const auditionCanvas:AuditionCanvas<typeof initial>={
 initial,loopBars:[1,8],
 controls:[
  {type:"Choice",key:"pattern",id:"pattern",title:"Pattern",label:"Pattern",options:["Tunnel","Steel","Surge"]},
  {type:"Knobs",id:"mix",title:"Balance",label:"Balance",knobs:(["grit","rumble","pulse","hats"] as const).map((key,i)=>({
    key,label:labels[i]!,unit:"dB",low:"Off",high:"Up front",values:levels
  }))}
 ],
 layout:{type:"Stack",children:["pattern","mix",{type:"Arrangement",title:"Loop"}]},
 preview(v){
  const lanes:Record<typeof voices[number],Clip[]>={kick:[],rumble:[],factory:[],hats:[],pulse:[],grit:[]}
  const trim={kick:-1.85,rumble:-5,factory:4.35,hats:8.1,pulse:[-3.1,-3.6,-6.25][v.pattern]!,grit:3.3}
  const sections=["lock","lift"].map((name,i)=>{
   const start=i*4*240/tempo
   const layers=voices.map(key=>{
    const tag=key==="pulse"?patterns[v.pattern]:key==="grit"?"grind":key
    const clip=audioClip(sample("surge/"+tag),{sourceRange:sec(start,i===0?4*240/tempo:13.9130416),duration:bars(4)}).id(key+"-"+name)
    lanes[key].push(clip)
    return clip
   })
   return section(name,{length:bars(4),layers})
  })
  const parts=voices.map(key=>{
    const level=key==="kick"||key==="factory"?0:v[key]
    return bus({id:key,input:lanes[key],gain:dB(level===-60?-120:level+trim[key])})
  })
  return project({tempo:bpm(tempo),executionContext:projectContext(import.meta.url),arrangement:arrange(...sections),
    master:master({input:bus({id:"floor",input:parts,gain:dB(-.46)}),chain:[
     eq([{type:"highpass",frequency:hz(28)},{type:"peak",frequency:hz(281),q:q(.82),gain:dB(-1.3)},{type:"high-shelf",frequency:hz(4560),gain:dB(1.6)}]),
     limiter({ceiling:dbtp(-1.25),lookahead:ms(4),release:ms(90)})
    ]})})
 }
}
export default auditionCanvas.preview(initial)
