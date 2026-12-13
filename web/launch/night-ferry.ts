// Night Ferry · G minor · 117 BPM
// audiocode samples add air/haze club/kick dust/hat dust/open hands/lift hands/mute hands/shaker keys/tine room/clap tone/vibes
import {
  type AuditionCanvas,
  arrange, bank, bars, beats, bipolar, bpm, bus, dB, delayFx, env, hz,
  master, ms, norm, note, notes, NotePattern, pitch, player, project,
  projectContext, reverb, s, sample, section, seq, silence as _, subtractive,
} from "audiocode";

export const songTitle = "Night Ferry";

const pulse = s(player(sample("club/kick"))).pattern("x*4").gain(dB(-4.5)).id("pulse");
const clap = s(player(sample("room/clap"))).pattern("~ x ~ x")
  .nudge(ms(12)).gain(dB(-9)).id("backbeat");
const hats = s(player(bank({ dry: sample("dust/hat"), silk: sample("dust/open") })))
  .pattern("~ x:dry ~ x:dry ~ x:silk ~ <x:dry x:silk>")
  .nudge(ms(6)).gain(dB(-9)).id("velvet-hats");
const shaker = s(player(bank({ up: sample("hands/lift"), down: sample("hands/shaker") })))
  .pattern("~ ~ x:down x:up   ~ x:up ~ ~   ~ x:up x:down ~   ~ ~ x:down x:up")
  .swing(norm(.56), {subdivision: 4}).gain(dB(-10)).id("shaker");
const drum = s(player(sample("hands/mute")))
  .pattern("~ ~ ~ x  ~ ~ ~ ~  ~ x ~ ~  ~ ~ ~ <~ x>").nudge(ms(18)).gain(dB(-12)).id("palm");

const velvet = subtractive({
  oscillators: [{wave:"triangle", level:dB(-7)}, {wave:"saw", level:dB(-16)}],
  filter: {type:"svf12", cutoff:hz(260)},
  ampEnvelope: env.adsr({ attack:ms(9), decay:ms(170), sustain:norm(.65), release:ms(74) }),
}).voices(2).id("velvet");
const low = (key:string, length=.36) => note(key,{duration:beats(length)});
const bass = NotePattern.from(seq(
  _,low("G1",.74),_,low("D2"), _,low("G2"),_,low("F2"),
  _,low("Eb2",.7),_,low("Bb1"), _,low("Eb2",.66),_,_,
  _,low("Bb1",.74),_,low("F2"), _,low("Bb2"),_,low("A2"),
  _,low("F1",.72),_,low("C2"), _,low("F2"),low("A1"),_,
)).cycle(bars(4)).sound(velvet).id("warm-bass");

const keys = player(sample("keys/tine"), {
  rootNote:pitch("C4"), mode:"gated",
  ampEnvelope:env.adsr({ attack:ms(12), decay:ms(390), sustain:norm(.68), release:ms(300) }),
}).voices(12);
const chord = (...n:string[]) => notes(n,{duration:beats(1.13)});
const g = chord("Bb3","D4","F4","A4"), eb = chord("Bb3","D4","F4","G4");
const bb = chord("A3","C4","D4","F4"), f = chord("A3","C4","D4","G4");
const piano = NotePattern.from(seq(
  g,_,_,g, _,_,_,_,  eb,_,_,_, _,eb,_,_,
  bb,_,_,bb, _,_,_,_,  f,_,_,_, f,_,_,_,
)).cycle(bars(4)).sound(keys).gain(dB(-7)).nudge(ms(18)).id("electric-piano");
const glow = NotePattern.from(seq(
  notes(["G3","D4","A4"]), notes(["Eb3","Bb3","G4"]),
  notes(["Bb3","F4","A4"]), notes(["F3","C4","G4"]),
)).cycle(bars(4)).sound(player(sample("air/haze"),{rootNote:pitch("C4")}).voices(12))
  .gain(dB(-13)).id("harbour-lights");

const bell = player(sample("tone/vibes"),{rootNote:pitch("D5")}).voices(10);
const ring = (p:string, velocity=.83) => note(p,{velocity:norm(velocity)});
const glassPhrase = (octave: 3 | 4) => NotePattern.from(seq(
  _,_,ring(`D${octave+1}`),_, _,ring(`A${octave}`),ring(`Bb${octave}`,.68),_,
  _,ring(`F${octave+1}`),_,_, _,_,ring(`D${octave+1}`,.65),_,
  _,_,ring(`C${octave+1}`),_, _,ring(`A${octave}`),ring(`Bb${octave}`,.68),_,
  _,ring(`G${octave}`),_,_, ring(`A${octave}`,.7),_,_,ring(`C${octave+1}`,.56),
)).cycle(bars(4)).sound(bell).gain(dB(-6));
const hook = glassPhrase(4).id("glass");

const initial = { variation: 0 };
export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial, loopBars: [9, 16],
  controls: [{
    type: "Choice", id: "phrase", label: "Bells", title: "Bells", key: "variation",
    options: ["Low bells", "High bells", "Call and response"],
    solo: [{kind: "bus", id: "bells"}],
  }],
  preview({ variation }) {
    const answering = NotePattern.from(seq(
      _,ring("D4"),_,ring("F4",.7), _,ring("A4"),_,_,
      _,_,ring("F5",.65),_, ring("D5",.76),_,_,ring("Bb4",.58),
      _,ring("D4"),_,ring("F4",.7), _,ring("A4"),_,ring("F4",.63),
      _,ring("C5",.69),_,ring("A4",.74), _,ring("G4",.8),_,_,
    )).cycle(bars(4)).sound(bell).gain(dB(-6));
    const lowHook = (variation === 2 ? answering : glassPhrase(variation === 1 ? 4 : 3)).id("low-glass");
    const reply = NotePattern.from(seq(
      _,_,_,_, _,_,_,ring("G5",.63),  _,_,ring("D5"),_, _,_,_,_,
      _,_,_,_, _,_,_,ring("F5"),  _,_,ring("C5"),_, _,ring("A4"),_,_,
    )).cycle(bars(4)).sound(bell).gain(dB(-10)).id("reflections");

    const groove = [pulse,clap,hats,bass,piano];
    const song = arrange(
      section("boarding", {length:bars(4),layers:[pulse,hats,piano,reply]}),
      section("cast-off", {length:bars(4),layers:[...groove,drum]}),
      section("glass-water", {length:bars(8),layers:[...groove,shaker,drum,lowHook]}),
      section("drift", {length:bars(4),layers:[piano,glow,hook]}),
      section("city-lights", {length:bars(4),layers:[...groove,glow,drum,hook,shaker]}),
      section("crossing", {length:bars(4),layers:[...groove,shaker,hook,reply]}),
      section("home", {length:bars(4),layers:[hats,piano,bass,reply]}),
    ).id("night-ferry");

    const kit = bus({id:"kit",input:[pulse,clap,hats]});
    const hands = bus({id:"hands",input:[shaker,drum],pan:bipolar(-.27)});
    const harmony = bus({id:"chords",input:[piano,glow],pan:bipolar(-.08),chain:[
      reverb({size:norm(.52),decay:ms(1200),damping:norm(.6),mix:norm(.19),maxTail:ms(1800)}),
    ]});
    const glass = bus({id:"bells",input:[hook,lowHook,reply],pan:bipolar(.14),chain:[
      delayFx({time:beats(.75),feedback:norm(.29),mix:norm(.24),damping:norm(.36),maxTail:ms(1900)}),
      reverb({size:norm(.67),decay:ms(1600),damping:norm(.47),mix:norm(.25),maxTail:ms(2300)}),
    ]});
    return project({
      tempo:bpm(117), arrangement:song, executionContext:projectContext(import.meta.url),
      master:master({input:bus({id:"main",input:[kit,hands,bass,harmony,glass],gain:dB(-5)})}),
    });
  },
};
export default auditionCanvas.preview(initial);
