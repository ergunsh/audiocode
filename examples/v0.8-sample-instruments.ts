import {
  arrange, bank, bars, beats, bpm, bus, dB, degrees, env, hz, key,
  master, ms, norm, pitch, player, project, projectContext, s, sample,
  section, subtractive,
} from "audiocode";

// Run `node scripts/prepare-sample-example.mjs` once to import the documented
// deterministic WAV recipes. The project itself only describes music.
const kit = player(bank({
  kick: sample("sample-example/kick"),
  snare: sample("sample-example/snare"),
  hat: sample("sample-example/hat"),
})).voices(8).id("sample-kit");
const drums = s(kit).pattern("{x:kick ~ x:kick ~, ~ x:snare ~ x:snare, x:hat*8}")
  .cycles(4).gain(dB(-15)).id("sample-drums");
const bass = degrees("0 ~ 0 3 4 ~ 6 4", {key: key("D", "minor"), octave: 2})
  .sound(player(sample("sample-example/bass"), {rootNote: pitch("D2"), mode: "gated"})
    .voices(2).id("sample-bass-voice"))
  .cycles(4).gain(dB(-18)).id("sample-bass");
const synth = degrees("0 4 2 6", {key: key("D", "minor"), octave: 4, duration: beats(1)})
  .sound(subtractive({oscillators: [{wave: "triangle"}], filter: {cutoff: hz(1800)},
    ampEnvelope: env.adsr({attack: ms(5), decay: ms(120), sustain: norm(.2), release: ms(60)}),
  }).voices(4).id("sample-example-synth"))
  .cycles(4).gain(dB(-25)).id("sample-example-melody");
const song = arrange(section("sample-study", {length: bars(4), layers: [drums, bass, synth]}));
export default project({arrangement: song, tempo: bpm(120),
  master: master({input: bus({id: "sample-example-main", input: song})}),
  executionContext: projectContext(import.meta.url),
});
