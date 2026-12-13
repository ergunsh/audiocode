import {
  arrange, bars, beats, bpm, bus, compressor, control, dB, dbfs, degrees,
  delayFx, distortion, env, eq, hz, key, master, ms, norm, project,
  projectContext, q, ratio, reverb, section, seq, subtractive,
} from "audiocode";

const melody = degrees("0 ~ 4 7 ~ 4 2 ~", {key:key("D","minor"),octave:4})
  .sound(subtractive({oscillators:[{wave:"saw"}],filter:{cutoff:hz(4200)},
    ampEnvelope:env.adsr({attack:ms(5),decay:ms(180),sustain:norm(.2),release:ms(100)})}))
  .gain(dB(-18)).cycles(8).id("melody");
const song = arrange(section("theme",{length:bars(8),layers:[melody]})).id("song");
const motion = seq(0,.4,1,.2).cycle(bars(4)).toControl({interpolation:"linear"});
const output = bus({id:"output",input:song,chain:[
  eq([{type:"lowpass",frequency:control.map(motion,{input:[0,1],output:[hz(600),hz(6500)]}),
    q:control.map(motion,{input:[0,1],output:[q(.7),q(1.8)]})}]).id("moving-filter"),
  compressor({threshold:env.curve([{at:ms(0),value:dbfs(-24)},{at:ms(8000),value:dbfs(-16)}],{scope:"project"}),
    ratio:ratio(3),attack:ms(8),release:ms(90),lookahead:ms(4),makeup:control.constant(dB(2))}).id("dynamics"),
  delayFx({time:ms(375),feedback:norm(.3),mix:seq(norm(0),norm(.22)).cycle(beats(8))
    .toControl({interpolation:"step"}),maxTail:ms(1500)}).id("echo"),
  reverb({size:norm(.35),decay:ms(700),damping:norm(.4),mix:control.map(motion,
    {input:[0,1],output:[norm(.04),norm(.15)]}),maxTail:ms(2000)}).id("room"),
  distortion({kind:"soft",drive:control.map(motion,{input:[0,1],output:[norm(0),norm(.25)]}),
    mix:control.map(motion,{input:[0,1],output:[norm(.1),norm(.35)]})}).id("color"),
]});
export default project({arrangement:song,master:master({input:output}),tempo:bpm(120),
  executionContext:projectContext(import.meta.url)});
