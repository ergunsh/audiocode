import * as sdk from '../dist/index.js';
import {importRecipe} from './production-capture.mjs';

// Reproducible authored sources for engineering acceptance. These are synthetic
// recipes; performed/listening asset provenance remains an explicit PR-13 gate.
export async function importSampleMusicAssets(context, prefix = 'music') {
  const rate = 48000, rows = [];
  for (const instrument of ['kick', 'snare', 'hat']) {
    const duration = instrument === 'kick' ? .35 : instrument === 'snare' ? .2 : .08;
    let state = 137;
    const mono = Float32Array.from({length: Math.round(rate * duration)}, (_, n) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const noise = state / 2 ** 31 - 1, time = n / rate;
      const envelope = Math.exp(-time / (duration / 6)) * Math.min(1, n / 8);
      return .65 * envelope * (instrument === 'kick' ? Math.sin(2 * Math.PI * (48 * time + 45 * .018 * (1 - Math.exp(-time / .018))))
        : instrument === 'snare' ? .8 * noise + .2 * Math.sin(2 * Math.PI * 180 * time) : noise);
    });
    rows.push({name: instrument, provenance: 'authored analytic percussion, LCG seed 137',
      ...await importRecipe(sdk, context, `${prefix}/${instrument}`, rate, [mono, mono])});
  }
  const frequency = sdk.pitch('D2').frequency.value;
  const bass = Float32Array.from({length: rate * .8}, (_, frame) => {
    const t = frame / rate, phase = 2 * Math.PI * frequency * t;
    const envelope = Math.min(1, t / .004) * Math.min(1, (.8 - t) / .03) * Math.exp(-t / 1.5);
    return envelope * (.45 * Math.sin(phase) + .15 * Math.sin(phase * 2) + .05 * Math.sin(phase * 3));
  });
  rows.push({name: 'bass', provenance: 'authored additive D2, three harmonics and finite envelope', rootNote: 'D2',
    ...await importRecipe(sdk, context, `${prefix}/bass`, rate, [bass, bass])});
  // One G-minor bar performed by a deterministic additive source at 90 BPM.
  // The producer track adapts it to 120 BPM and D minor (+7 semitones).
  const notes = ['G3','Bb3','D4','F4'], noteFrames = 32000;
  const frequencies = notes.map(note => sdk.pitch(note).frequency.value);
  const phrase = [0,1].map(channel => Float32Array.from({length: noteFrames * notes.length}, (_, frame) => {
    const noteIndex = Math.floor(frame / noteFrames), local = frame % noteFrames;
    const t = local / rate, duration = noteFrames / rate;
    const phase = 2 * Math.PI * frequencies[noteIndex] * t;
    const envelope = Math.min(1,t/.008) * Math.min(1,(duration-t)/.05);
    return envelope * (.24*Math.sin(phase) + .08*Math.sin(2*phase+channel*.13) + .03*Math.sin(3*phase+channel*.21));
  }));
  rows.push({name:'phrase',provenance:'authored additive G3/Bb3/D4/F4 at 90 BPM; three harmonics, stereo phase and finite note envelopes',
    sourceTempo:90,sourceKey:'G minor',sourceBeats:4,
    ...await importRecipe(sdk,context,`${prefix}/phrase`,rate,phrase)});
  return rows;
}
