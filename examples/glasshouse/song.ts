import {
  arrange, bars, beats, bpm, bus, dB, defineEffect, env, hz, instrument, master,
  mix, ms, noise, norm, notes, project, projectContext, section, sine,
} from "audiocode";
import artifact from "./glass.dsp.ts";
import { panel } from "./panel.ts";

export const songTitle = "Glasshouse";
export const takeNote = "Drag across the strings to tune the room. Move up to let it ring.";

export const glass = defineEffect(artifact, {
  name: "Glass resonator",
  maxTail: ms(900),
  parameters: {
    pitch: {label:"Pitch", default:hz(220), min:110, max:660},
    ring: {label:"Ring", default:norm(.9), min:.4, max:.99},
    light: {label:"Light", default:norm(.72), min:0, max:1},
    mix: {label:"Mix", default:norm(.62), min:0, max:1},
  },
});

const tap = instrument(v => mix(
  sine(v.note).mul(env.exp({from:norm(.65),to:norm(.001),time:ms(430)})),
  sine(v.note.times(2.01)).mul(env.exp({from:norm(.32),to:norm(.001),time:ms(190)})),
  noise("white").mul(env.exp({from:norm(.6),to:norm(.001),time:ms(36)})),
), {ampEnvelope:env.adsr({attack:ms(1),decay:ms(90),sustain:norm(.64),release:ms(120)})})
  .voices(6).id("glass-mallet").randomStream("felt");

const phrases = [
  ["A3","E5","C5","A4"], ["G3","B4","E5","D5"],
  ["F3","A4","C5","E5"], ["E3","D5","B4","G4"],
].map((p,i) => notes(p,{duration:beats(.72)})
  .sound(tap).gain(dB(-11)).id("chimes-"+i));

export const auditionCanvas = glass.canvas(effect => project({
  executionContext:projectContext(import.meta.url), tempo:bpm(92),
  arrangement:arrange(...phrases.map((part,i) => section("room-"+i,{length:bars(1),layers:[part]}))),
  master:master({input:bus({id:"chimes",input:phrases,chain:[effect]})}),
}), panel, "glass");
export default auditionCanvas.preview(auditionCanvas.initial);
