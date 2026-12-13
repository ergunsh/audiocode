import {
  arrange, beats, bpm, bus, dB, degrees, distortion, env, instrument, key,
  kick808, master, ms, norm, project, projectContext, s, saturate, section, square,
} from "audiocode";

// Three authored stages: saturation inside each melodic voice, restrained
// tube color on its bus, and tape across the master. Voice envelopes stay on
// musical time; both bus branches align to the declared processing delays.
const voice = instrument(ctx => saturate(square(ctx.note, { width: norm(0.3) })
  .mul(0.7), norm(0.35))
  .mul(env.adsr({ attack: ms(8), decay: ms(100), sustain: norm(0.4), release: ms(80) }))
  .gain(dB(-14))).voices(3).id("nonlinear-melody-voice");
const melody = degrees("0 2 4 6 4 2 1 ~", { key: key("A", "minor"), octave: 3 })
  .sound(voice).cycles(4).id("nonlinear-melody");
const drums = s(kick808({ decay: ms(130) }).voices(2).id("nonlinear-kick-voice"))
  .pattern("x ~ x ~").cycles(4).gain(dB(-18)).id("nonlinear-drums");
const song = arrange(section("copper", { length: beats(16), layers: [melody, drums] }))
  .id("nonlinear-example-song");
const colored = bus({ id: "colored-melody", input: melody,
  chain: [distortion({ kind: "tube", drive: norm(0.18), mix: norm(0.3) }).id("melody-tube")],
});
const clean = bus({ id: "clean-drums", input: drums });
export default project({ arrangement: song, tempo: bpm(112),
  master: master({ input: bus({ id: "nonlinear-example-main", input: [colored, clean] }),
    chain: [distortion({ kind: "tape", drive: norm(0.12), mix: norm(0.2) }).id("master-tape")],
    gain: dB(-6),
  }), executionContext: projectContext(import.meta.url),
});
