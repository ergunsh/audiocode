// Deliberately change one constraint at a time in public SDK fixtures.
// Re-hash modified graph nodes so semantic tests get past content integrity.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from './engine-pair.mjs';

function setFrequency(project, update) {
  const { nodes, root } = project.dspGraphs.main;
  const gain = nodes[root];
  const osc = nodes[gain.inputs[0]];
  update(osc.parameters);
  for (const { id, inputs, parameters, type } of [osc, gain]) {
    const inputHashes = inputs.map(key => nodes[key].structuralHash);
    nodes[id].structuralHash = sha256(JSON.stringify({inputHashes, parameters, type}));
  }
}

export function verifyErrors(invoke, directory, sides = ['rust', 'blood']) {
  const path = join(directory, 'invalid.ir.json');
  let tested = 0;
  function rejects(name, fixture, code, change) {
    const ir = JSON.parse(readFileSync('engine/tests/fixtures/' + fixture + '.ir.json'));
    change(ir);
    writeFileSync(path, JSON.stringify(ir));
    for (const side of sides) {
      const { error } = invoke(side, ['build', '--ir', path]);
      assert.equal(error?.code, code, side + ' accepted or misclassified ' + name + ' ' + JSON.stringify(error));
    }
    tested++;
  }
  const tone = (name, code, change) => rejects(name, 'tone-project', code, change);
  tone('unknown schema', 'UNSUPPORTED_SCHEMA_VERSION', p => p.schemaVersion = '1');
  tone('unavailable primitive version', 'ENGINE_PROFILE_MISMATCH', p => p.engineProfile.dspPrimitiveVersions.gain = '0');
  tone('invalid tempo origin', 'INVALID_TEMPO_MAP', p => p.tempoMap.points[0].atBeats = 1);
  tone('nonpositive tempo', 'INVALID_TEMPO', p => p.tempoMap.points[0].bpm.value = 0);
  tone('stale node hash', 'INVALID_IR', p => p.dspGraphs.main.nodes[p.dspGraphs.main.root].parameters.amount.value -= 6);
  tone('unbound alias', 'INVALID_IR', p => delete p.aliases.tone);
  tone('invalid oscillator unit', 'UNIT_MISMATCH', p => setFrequency(p, v => v.frequency.unit = 'ms'));
  tone('zero frequency', 'INVALID_UNIT_VALUE', p => setFrequency(p, v => v.frequency.value = 0));
  tone('unknown oscillator shape', 'INVALID_IR', p => setFrequency(p, v => v.wave = 'invalid'));
  tone('unrecognized DSP input', 'UNKNOWN_PARAM', p => setFrequency(p, v => v.zzz = 1));
  tone('out-of-range pan', 'INVALID_UNIT_VALUE', p => p.buses.main.pan = 2);
  tone('missing route', 'UNROUTED_ARRANGEMENT_LAYER', p => p.buses.main.inputs = []);
  tone('duplicate route', 'DOUBLE_ROUTED_ARRANGEMENT_LAYER', p => p.buses.main.inputs.push(p.buses.main.inputs[0]));
  const route = (name, code, change) => rejects(name, 'arrangement-width', code, p => change(p.buses['width-image']));
  route('feedback cycle', 'INVALID_ROUTE_CYCLE', b => b.inputs[0].bus = b.id);
  route('unreachable bus', 'INVALID_IR', b => b.inputs.pop());
  route('duplicate direct path', 'DOUBLE_ROUTED_ARRANGEMENT_LAYER', b => b.inputs.push(b.inputs[0]));
  route('invalid stereo width', 'INVALID_UNIT_VALUE', b => b.width.amount = -1);
  const fx = (name, code, change) => rejects(name, 'arrangement-effect-controls', code, p => change(p.effects['controlled-compressor']));
  fx('stale effect hash', 'INVALID_IR', e => e.ratio.value = 4);
  fx('invalid compressor ratio', 'INVALID_UNIT_VALUE', e => e.ratio.value = .5);
  fx('unbounded lookahead', 'INVALID_UNIT_VALUE', e => e.lookahead.value = 60001);
  fx('inconsistent control hash', 'INVALID_IR', e => e.makeup.control.parameters.value.value = 2);
  fx('bad detector', 'INVALID_EFFECT', e => e.detector = 'unknown');
  rejects('unbounded delay', 'arrangement-delay-effect', 'UNBOUNDED_EFFECT_TAIL', p => {
    const delay = p.effects['ping-pong-delay'];
    delay.feedback.value = 1;
    delay.maxTail = null;
  });
  const chord = (name, code, change) => rejects(name, 'playable-chord', code, p => change(p.patterns.chord.events, p));
  chord('out-of-range gate', 'INVALID_NOTE', events => events[0].gate = 2);
  chord('MIDI pitch disagreement', 'INVALID_NOTE', events => events[0].pitch.frequencyHz *= 2);
  chord('duplicate event', 'INVALID_NOTE', events => events[1].id = events[0].id);
  chord('duplicate occurrence', 'INVALID_IR', events => events[1].occurrenceIndex = events[0].occurrenceIndex);
  chord('invalid articulation', 'UNKNOWN_ARTICULATION', events => events[0].articulation = 'missing');
  chord('wrong sample selector', 'INVALID_VARIANT_INDEX', events => events[0].sampleIndex = 0);
  chord('unknown instrument', 'INVALID_IR', (_, p) => p.patterns.chord.instrument = 'missing');
  chord('unsupported steal mode', 'INVALID_INSTRUMENT', (_, p) => p.instruments.synth.steal = 'bad');
  chord('invalid voice capacity', 'INVALID_INSTRUMENT', (_, p) => p.instruments.synth.maxVoices = 0);
  chord('forged release tail', 'INVALID_IR', (_, p) => p.standalone.playable.tailSeconds += 1);
  const frozen = (name, code, change) => rejects(name, 'materialization-project', code,
    p => change(Object.values(p.materializations)[0]));
  frozen('altered excitation window', 'INVALID_IR', m => m.durationMs = 100);
  frozen('invalid seed', 'INVALID_UNIT_VALUE', m => m.seed = 'random');
  frozen('missing source graph', 'INVALID_IR', m => m.graph = 'missing');
  frozen('unexpected pitch', 'INVALID_IR', m => m.noteHz = 440);
  frozen('negative frozen tail', 'INVALID_UNIT_VALUE', m => m.tailMs = -1);
  const instrument = (name, code, change) => rejects(name, 'instrument-materialization-project', code,
    p => change(Object.values(p.materializations)[0]));
  instrument('negative frozen pitch', 'INVALID_PITCH', m => m.noteHz = -1);
  instrument('excessive frozen velocity', 'INVALID_UNIT_VALUE', m => m.velocity = 1.125);
  instrument('unbound oscillator pitch', 'UNBOUND_RELATIVE_CONTROL', m => m.noteHz = null);
  instrument('missing frozen instrument', 'INVALID_IR', m => m.instrument = 'missing');
  return tested;
}
