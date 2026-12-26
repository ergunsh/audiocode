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

// Exercise the wire format independently of authored domain failures.
// Use the most complete fixture of each record kind so optional fields
// get both a positive omission test and a negative type test.
function wireRecords(paths) {
  const records = new Map();
  for (const path of paths) {
    const project = JSON.parse(readFileSync(path));
    function record(kind, value) {
      if (!value || Array.isArray(value) || typeof value !== 'object') return;
      const previous = records.get(kind);
      if (!previous || Object.keys(value).length > Object.keys(previous.value).length) {
        records.set(kind, { project, value });
      }
    }
    function controls(value) {
      if (!value || typeof value !== 'object') return;
      if (value.kind === 'control-v1') record('control/' + value.control.type, value.control);
      if (value.kind === 'parameter-binding-v1') record('parameter-binding', value);
      for (const child of Object.values(value)) controls(child);
    }
    controls(project);
    if (path.endsWith('tone-project.ir.json')) {
      record('project', project);
      for (const key of ['engineProfile', 'roots', 'tempoMap', 'meterMap']) record(key, project[key]);
      record('tempo-point', project.tempoMap.points[0]);
      record('meter-point', project.meterMap.points[0]);
    }
    const source = project.standalone.sourceKind;
    record('standalone/' + source, project.standalone);
    record('source/' + source, project.standalone[source]);
    for (const field of ['assets','dspGraphs','materializations','instruments','patterns','sections',
      'arrangements','clips','effects','buses','masters']) {
      for (const value of Object.values(project[field] ?? {})) {
        record(value.type ? field + '/' + value.type : field, value);
        for (const node of Object.values(value.nodes ?? {})) record('node', node);
        for (const child of ['adaptation','duck','width']) record(field + '/' + child, value[child]);
        if (value.duck) record('duck/' + value.duck.source.kind, value.duck.source);
        for (const child of ['inputs','events','sources','items','bands','parameters','variants']) {
          if (!Array.isArray(value[child])) continue;
          for (const item of value[child]) {
            record([field,child,item.type ?? item.kind ?? 'entry'].join('/'), item);
            record('pitch', item.pitch);
            record('beat-time', item.durationBeats);
          }
        }
      }
    }
  }
  return records;
}

export function verifyWireRecords(invoke, directory, reference, paths) {
  const path = join(directory, 'wire.ir.json');
  let accepted = 0, rejected = 0;
  for (const [kind, { project, value }] of wireRecords(paths)) {
    for (const [key, original] of Object.entries(value)) {
      const wrongType = typeof original === 'string' ? 100 : 'wrong';
      const changes = [['missing',undefined], ['wrong-type',wrongType]];
      if (original !== null) changes.push(['null',null]);
      // The reference decodes numeric tags only inside these nested enums.
      const variants = kind.startsWith('effects/bands/') && key === 'type' ?
        ['peak','low-shelf','high-shelf','highpass','lowpass'] : kind.startsWith('duck/') && key === 'kind' ?
          ['bus','placed-pattern','ghost-pattern'] : [];
      if (variants.includes(original)) {
        const index = variants.indexOf(original);
        changes.push(['variant-index',index], ['numeric-string',String(index)]);
      }
      if (original && typeof original === 'object' && !Array.isArray(original)) {
        changes.push(['extra-field',{...original, unexpected:1}]);
      }
      for (const [change, replacement] of changes) {
        writeFileSync(path, JSON.stringify(project, function (k, v) {
          return this === value && k === key ? replacement : v;
        }));
        const result = reference.verify(['wire',kind,key,change].join('/'), side => {
          const build = invoke(side, ['build', '--ir', path]);
          if (build.error) {
            assert.equal(typeof build.error.code, 'string');
            return { code:build.error.code };
          }
          assert.equal(build.ok, true);
          return build;
        });
        if (result.ok) accepted++;
        else rejected++;
      }
    }
  }
  return { accepted, rejected };
}
