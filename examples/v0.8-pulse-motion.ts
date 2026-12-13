import {
  bipolar, control, dB, dbtp, degrees, env, hz, instrument, key, lfo, ms,
  norm, projectContext, square, standalone,
} from "audiocode";

// Pulse width follows one continuous project clock; each note gets its own
// amplitude envelope and oscillator phase. Antialiasing is enabled by default.
const width = control.map(lfo.sine(hz(0.35)).scope("project"), {
  input: [bipolar(-1), bipolar(1)],
  output: [norm(0.1), norm(0.9)],
});
const pulse = instrument((voice) => square(voice.note, { width })
  .mul(env.adsr({ attack: ms(5), decay: ms(90), sustain: norm(0.65), release: ms(60) }))
  .gain(dB(-18))).voices(2).id("pulse");

export default standalone(degrees("0 2 4 6 4 2 1 ~", {
  key: key("A", "minor"), octave: 3,
}).sound(pulse).cycles(2).id("pulse-line"), {
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
