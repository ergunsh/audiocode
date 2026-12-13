import {
  arrange, bars, beats, bipolar, bpm, bus, dB, degrees, delayFx, env, hz,
  key, master, ms, norm, project, projectContext, section, send, seq, subtractive,
} from "audiocode";

const melody = degrees("0 ~ 4 7 ~ 4 2 ~", {key:key("D","minor"),octave:4})
  .sound(subtractive({oscillators:[{wave:"triangle"}],filter:{cutoff:hz(2400)},
    ampEnvelope:env.adsr({attack:ms(5),decay:ms(180),sustain:norm(.2),release:ms(100)})}))
  .gain(dB(-18)).cycles(8).id("melody");
const song = arrange(section("theme",{length:bars(8),layers:[melody]})).id("song");
const dry = bus({id:"dry",input:song}).width(
  seq(norm(.4),norm(1),norm(.6),norm(1)).cycle(beats(8)).toControl({interpolation:"linear"}));
const echo = send({id:"echo",source:dry,preFader:true,
  level:env.curve([
    {at:ms(0),value:dB(-96)},{at:ms(7350),value:dB(-96)},
    {at:ms(7400),value:dB(-3)},{at:ms(7900),value:dB(-3)},
    {at:ms(7950),value:dB(-96)},
  ],{scope:"project"}),
  pan:seq(bipolar(-.7),bipolar(.7)).cycle(bars(4)).toControl({interpolation:"linear",rate:hz(30)}),
  chain:[delayFx({time:ms(375),feedback:norm(.3),mix:norm(1),maxTail:ms(2000)})],
});
const output = bus({id:"output",input:[dry,echo],gain:env.curve([
  {at:ms(0),value:dB(-36)},{at:ms(2000),value:dB(0)},
  {at:ms(14000),value:dB(0)},{at:ms(16000),value:dB(-48)},
],{scope:"project"})});
export default project({arrangement:song,master:master({input:output}),tempo:bpm(120),executionContext:projectContext(import.meta.url)});
