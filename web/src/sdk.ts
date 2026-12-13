// The authoring surface is deliberately explicit. No Node runtime, registry,
// filesystem or CLI imports are made available to a score.
export {
  AudioCodeError, hz, khz, ms, sec, beats, bars, cycles, dB, dbfs, dbtp,
  bipolar, norm, ratio, q, bpm, octaves, semitones, cents,
} from '../../packages/sdk/src/units';
export {
  Signal, StereoSignal, SeededSignal, Control, SeededControl, sine, saw,
  square, tri, noise, impulse, dc, mix, gain, pan, svf12, delay, saturate,
  clip, voiceEnvelope, env, control, rel, lfo, rand,
} from '../../packages/sdk/src/graph';
export { pitch } from '../../packages/sdk/src/notes';
export {
  Instrument, instrument, subtractive, perc, kick808, kick909, snare909, hat, subBass,
} from '../../packages/sdk/src/instruments';
export { TempoMap, MeterMap, tempoMap, meterMap } from '../../packages/sdk/src/musical-time';
export { project, projectContext, standalone } from '../../packages/sdk/src/project';
export {
  Bus, Effect, Master, bus, compressor, delayFx, distortion, eq, limiter, master, reverb, send,
} from '../../packages/sdk/src/mix';
export { Arrangement, Section, SectionRepeat, arrange, section } from '../../packages/sdk/src/arrangement';
export { transition } from '../../packages/sdk/src/transitions';
export {
  bank, degrees, note, notes, s, NotePattern, PlayablePattern, SourceBank, TriggerPattern, TRIGGER_PITCH,
} from '../../packages/sdk/src/playable';
export { key, scale, degreePitch } from '../../packages/sdk/src/harmony';
export { chord, voicing } from '../../packages/sdk/src/chords';
export { parseMiniNotation } from '../../packages/sdk/src/mininotation';
export {
  rational, ratAdd, ratSub, ratMul, ratDiv, ratNeg, ratCmp, ratEq, ratLt, ratLte, ratGt, ratGte,
  ratFloor, ratIsInt, ratNum, ratFromNumber, ratMin, ratMax, RAT_ZERO, RAT_ONE, ratToJson,
  ratFromJson, assertRationalLimits,
} from '../../packages/sdk/src/rational';
export { Pattern, cycleRange, pure, silence, seq, stack, cat } from '../../packages/sdk/src/pattern';
