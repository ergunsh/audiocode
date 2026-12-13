// Run audiocode dev with this file. The same score defines both the sound
// and the interface. All eight bars share the listener's editable motif.
import {
  arrange, bars, beats, bpm, bus, cents, dB, degreePitch, degrees, notes, delayFx, env, hat, hz,
  instrument, key, kick808, master, mix, ms, noise, norm, project, projectContext,
  reverb, s, section, send, sine, tri, type AuditionCanvas, type PlayablePattern,
} from "audiocode";

export const songTitle = "Window Seat";
const initial = {
  color: 25, motion: 50, chords: 1, bells: 1, pulse: 1, shimmer: 0,
  n1: 2, n2: 4, n3: 6, n4: 0, n5: 5, n6: 4, n7: 3, n8: 0,
  a1: 2, a2: 3, a3: 4, a4: 1,
};
const noteKeys = ["n1","n2","n3","n4","n5","n6","n7","n8"] as const;
const dynamics = ["a1","a2","a3","a4"] as const;
const steps = [0,25,50,75,100];
const solo = (...ids: string[]) => ids.map(id => ({kind: "bus" as const, id}));
const scale = key("D", "minor");
const fall = (length: number) => env.exp({ from: norm(1), to: norm(0.001), time: ms(length) });

export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial,
  controls: [
    { type: "Pad", id: "feel", label: "Feel", title: "Shape the sound", solo: solo("melody","chords","room"),
      x: { key: "color", low: "Velvet", high: "Glass", unit: "%", values: steps },
      y: { key: "motion", low: "Still", high: "Driving", unit: "%", values: steps } },
    { type: "Choice", id: "harmony", label: "Harmony", title: "Harmony",
      key: "chords", options: ["Open", "Wistful", "Tense"], solo: solo("chords","bass","bells") },
    { type: "MultiSelect", id: "details", label: "Textures", title: "Layer textures",
      options: [{ key: "bells", label: "Bells", solo: solo("bells") },
        { key: "pulse", label: "Pulse", solo: solo("pulse") },
        { key: "shimmer", label: "Shimmer", solo: solo("shimmer") }] },
    { type: "PianoRoll", id: "notes", label: "Melody", title: "Draw a melody",
      keys: noteKeys, levels: ["–","D","F","G","A","C","D′","F′"], solo: solo("melody","room") },
    { type: "Curve", id: "swell", label: "Dynamics", title: "Shape each beat",
      keys: dynamics, levels: ["pp","p","mp","mf","f","ff"], solo: solo("melody","room") },
  ],
  layout: { type: "Stack", children: [
    { type: "Row", children: ["feel", { type: "Stack", children: [
      "harmony", "details",
      { type: "Row", children: [
        { type: "Button", label: "Slow drift", patch: { color: 0, motion: 0, pulse: 0, chords: 0, shimmer: 1 } },
        { type: "Button", label: "Night train", patch: { color: 75, motion: 100, pulse: 1, chords: 2, bells: 1 } },
      ] },
    ] }] },
    { type: "Row", children: ["notes","swell"] },
  ] },
  preview(v) {
    const glass = v.color / 100;
    const pick = instrument(n => mix(
      sine(n.note).mul(.7).mul(fall(3800)),
      sine(n.note.times(2.003)).mul(.08 + .3 * glass).mul(fall(1250)),
      sine(n.note.times(3.01)).mul(.02 + .25 * glass).mul(fall(850)),
      noise("brown").mul(.04 * glass).mul(fall(65)),
    ).lp(hz(950 + 5100 * glass)), {
      ampEnvelope: env.adsr({ attack: ms(24 - 22 * glass), decay: ms(40), sustain: norm(.86), release: ms(400) }),
    }).voices(10).id("keys").randomStream("keys");
    const pad = instrument(n => mix(tri(n.note).mul(.36), sine(n.note.transpose(cents(5))).mul(.32))
      .lp(hz(520 + 1250 * glass)), {
      ampEnvelope: env.adsr({ attack: ms(300), decay: ms(150), sustain: norm(.76), release: ms(720) }),
    }).voices(12).id("haze");
    const sub = instrument(n => sine(n.note).mul(.78).add(tri(n.note).mul(.16)), {
      ampEnvelope: env.adsr({ attack: ms(22), decay: ms(80), sustain: norm(.72), release: ms(280) }),
    }).voices(3).id("low");
    const bell = instrument(n => sine(n.note).mul(fall(1800)).add(sine(n.note.times(3.97)).mul(.18).mul(fall(420))),
      {ampEnvelope:env.adsr({attack:ms(4),decay:ms(85),sustain:norm(.64),release:ms(610)})}).voices(6).id("bell");
    const kick = kick808({tune:hz(49),decay:ms(130),level:dB(-6)}).id("kick");
    const tick = hat({decay:ms(22 + 35 * glass)}).id("dust");
    const lines: Record<"melody"|"chords"|"bass"|"bells"|"pulse"|"shimmer",PlayablePattern[]> =
      {melody:[],chords:[],bass:[],bells:[],pulse:[],shimmer:[]};
    const roots = [[0,-2,3,4,0,-2,3,4],[0,-2,-4,-1,0,-2,-1,-3],[0,-3,-2,-1,0,-3,-2,-1]][v.chords]!;
    const sections = roots.map((root, i) => {
      const layers: PlayablePattern[] = [];
      function add(channel:keyof typeof lines, part:PlayablePattern) {
        const layer = part.id(channel+"-"+i);
        lines[channel].push(layer);
        layers.push(layer);
      }
      const chord = [[0,4,8],[0,2,4,6],[0,1,4,6]][v.chords]!.map(n=>n+root);
      const pitches = noteKeys.map(k=>[undefined,0,2,3,4,6,7,9][v[k]]);
      const melody = pitches.map((n,j) => n === undefined ? "~" : String(n + (i>=4 && j===2 ? 2 : 0))).join(" ");
      add("melody",degrees(melody,{key:scale,octave:4,duration:beats(1.7-v.motion/85)})
        .sound(pick).gain(dB(-13 - 1.5 * glass)).humanize({ velocity:norm(.08),seed:120+i }));
      add("chords",notes(chord.map(n=>degreePitch(n,scale,3)),{duration:beats(3.85)})
        .sound(pad).gain(dB(-16)));
      add("bass",degrees(v.motion>=75?root+" ~ "+(root+7)+" "+root:String(root),{
        key:scale,octave:2,duration:beats(v.motion>=75?.82:3.55),
      }).sound(sub).gain(dB(-15)));
      add("bells",degrees("~ ~ "+(root+4)+" ~ ~ "+(root+8)+" ~ "+(root+7),{
        key:scale,octave:5,duration:beats(.65),
      }).sound(bell).nudge(beats(1/16)).gain(dB(v.bells?-22:-96)));
      add("pulse",s(kick).pattern(["x ~ ~ ~","x ~ x ~","x ~ x ~ x ~ ~ x","x*4","x ~ x ~ x x x ~"][v.motion/25]!)
        .gain(dB(v.pulse?-15+v.motion/25:-96)));
      add("shimmer",s(tick).pattern(v.motion>=50?"~ x ~ x ~ x x x":"~ x ~ x")
        .gain(dB(v.shimmer?-23:-96)));
      return section(["departure","lanterns","bridges","tunnel","skyline","crossing","dawn","arrival"][i]!,{length:bars(1),layers});
    });
    const gain = env.curve(roots.flatMap((_,i)=>dynamics.map((k,j)=>({
      at:ms((4*i+j)*60000/92),value:dB(-14+v[k]*3),
    }))),{scope:"project"});
    const lead = bus({id:"melody",input:lines.melody,gain,chain:[
      delayFx({time:beats(.75),feedback:norm(.21),mix:norm(.1+.001*v.motion),stereo:"ping-pong",maxTail:ms(2400)}),
    ]});
    const room = send({id:"room",source:lead,level:dB(-10),chain:[
      reverb({size:norm(.72),decay:ms(2050),damping:norm(.6),predelay:ms(25),mix:norm(1),maxTail:ms(3800)}),
    ]});
    const input = [lead,room,...(["chords","bass","bells","pulse","shimmer"] as const).map(id=>bus({id,input:lines[id]}))];
    return project({tempo:bpm(92), arrangement:arrange(...sections).id("journey"),
      master:master({input:bus({id:"main",input})}).id("master"),executionContext:projectContext(import.meta.url)});
  },
};
export default auditionCanvas.preview(initial);
