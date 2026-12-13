import {
  arrange, bars, beats, bpm, bus, dB, degrees, env, hz, key, master, mix,
  ms, norm, player, project, projectContext, sec, section, sine,
} from "audiocode";

// A short frozen harmonic tone becomes a pitched, sustained instrument.
// The loop traverses during release; the arrangement supplies the finite cut.
const source = mix(sine(hz(220)).mul(.2), sine(hz(440)).mul(.07), sine(hz(660)).mul(.03))
  .freeze({duration:ms(300)});
const voice = player(source, {
  rootNote:hz(220), mode:"gated", region:sec(0,.25),
  loop:{range:sec(.05,.15),crossfade:ms(50)},
  ampEnvelope:env.adsr({attack:ms(50),decay:ms(150),sustain:norm(.6),release:ms(250)}),
}).voices(4).id("sustained-sample");
const melody = degrees("0 2 4 6 4 2 1 0", {
  key:key("D","minor"),octave:4,duration:beats(2),
}).sound(voice).gain(dB(-9)).id("loop-melody");
const song = arrange(section("sustained-loop-study",{length:bars(4),layers:[melody]}));
export default project({arrangement:song,tempo:bpm(120),
  master:master({input:bus({id:"loop-main",input:song})}),
  executionContext:projectContext(import.meta.url)});
