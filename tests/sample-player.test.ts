import assert from "node:assert/strict";
import test from "node:test";
import {
  AudioCodeError, Instrument, SourceBank, bank, beats, hz, kick808, ms,
  env, noise, norm, note, pitch, player, s, sample, sec, standalone, convolve, sine,
} from "../packages/sdk/src/index.js";
import { compileProjectIr, migrateIr, type LockfileData } from "../packages/sdk/src/ir.js";

const kick = sample("kit/kick"), snare = sample("kit/snare").reverse();
const asset = (name: string) => ({ logicalName: name, sourceHash: `sha256:${"1".repeat(64)}`,
  pcmHash: `sha256:${"2".repeat(64)}`, channels: 2, sampleRate: 48000, frames: 4800 });
const lock: LockfileData = {schemaVersion: "1", samples: {"kit/kick": asset("kit/kick"), "kit/snare": asset("kit/snare")}};

test("migration refuses older asset interpretation profiles instead of relabeling graph hashes", () => {
  for (const authored of [standalone(kick, {duration:sec(.1)}),
    standalone(s(player(kick)).pattern("x")),
    standalone(convolve(sine(hz(220)), kick), {duration:sec(.1)})]) {
    const current = compileProjectIr(authored, lock).ir;
    assert.deepEqual(migrateIr(current), current);
    for (const [schemaVersion,compilerVersion] of [["2.25","0.1.2"],["2.26","0.1.3"]]) {
      const legacy = {...current,schemaVersion,engineProfile:{...current.engineProfile,compilerVersion}};
      assert.throws(() => migrateIr(legacy), error => error instanceof AudioCodeError
        && error.code === "ENGINE_PROFILE_MISMATCH" && /rebuild the SDK source/.test(error.message));
    }
  }
  const current = compileProjectIr(standalone(sine(hz(220)), {duration:sec(.1)})).ir;
  const legacy = {...current,schemaVersion:"2.25",engineProfile:{...current.engineProfile,compilerVersion:"0.1.2"}};
  assert.deepEqual(migrateIr(legacy), current, "asset-free tag migration remains available");
});

test("named and positional sample banks use one allocator and explicit sample selection", () => {
  for (const source of [bank(kick, snare), bank({kick, snare})]) {
    const voice = player(source).voices(1, {steal: "none"}).chokeGroup("kit");
    const part = s(voice).pattern(source.addressing === "named" ? "x:kick x:snare" : "x:0 x:1");
    assert.equal(part.sourceInstruments().length, 1);
    assert.deepEqual(part.layerEvents(0).map(({sourceIndex, sampleIndex}) => [sourceIndex, sampleIndex]), [[0, 0], [0, 1]]);
    const ir = compileProjectIr(standalone(part), lock).ir;
    assert.equal(Object.keys(ir.instruments).length, 1);
    assert.equal(Object.values(ir.instruments)[0]!.maxVoices, 1);
    assert.equal(Object.values(ir.instruments)[0]!.chokeGroup, "kit");
    assert.deepEqual(Object.values(ir.patterns)[0]!.events.map(event => event.sampleIndex), [0, 1]);
    const node = Object.values(voice.expand().nodes).find(node => node.type === "voice-sample-player")!;
    assert.equal(node.parameters.mode, "one-shot");
    assert.equal(node.parameters.interpolation, "sinc");
    assert.deepEqual(node.parameters.sources, [
      {buffer: {logicalName: "kit/kick", transforms: []}},
      {buffer: {logicalName: "kit/snare", transforms: [{type: "reverse"}]}},
    ]);
  }
});

test("audio sources normalize into ordinary instruments in scalar and mixed-bank triggers", () => {
  assert.equal(s(kick).pattern("x").layerEvents(0)[0]!.sampleIndex, 0);
  const mixed = s(bank({kick, synth: kick808()})).pattern("x:kick x:synth");
  assert.equal(mixed.sourceInstruments().length, 2);
  assert(mixed.sourceInstruments().every(value => value instanceof Instrument));
  const ir = compileProjectIr(standalone(mixed), lock).ir;
  assert.equal(Object.keys(ir.instruments).length, 2);
  assert.equal(Object.keys(ir.assets).length, 1);
});

test("pitched players require a root and equivalent Pitch and Hz roots have one identity", () => {
  const a = player(kick, {rootNote: pitch("A4"), mode: "gated", interpolation: "linear"});
  const b = player(kick, {rootNote: hz(440), mode: "gated", interpolation: "linear"});
  assert.equal(a.structuralHash(), b.structuralHash());
  assert.equal(note("A3").sound(a).layerEvents(0)[0]!.sampleIndex, 0);
  assert.throws(() => note("A4").sound(player(kick)).layerEvents(0), AudioCodeError);
  assert.throws(() => player(kick).freeze({duration: ms(100), note: hz(220)}), AudioCodeError);
  assert.doesNotThrow(() => a.freeze({duration: ms(100)}));
  const first = note("A3").sound(player(bank(kick, snare), {rootNote: hz(440)}));
  assert.equal(first.layerEvents(0)[0]!.sampleIndex, 0);
});

test("nested sample freezes lower one exact lazy asset and materialization closure", () => {
  const first = player(kick).freeze({duration: ms(100)});
  const second = player(first, {rootNote: hz(440)}).freeze({duration: ms(200), note: hz(220)});
  for (const project of [standalone(second), standalone(s(player(second)).pattern("x"))]) {
    assert.throws(() => compileProjectIr(project), error => error instanceof AudioCodeError && error.code === "MISSING_SAMPLE");
    const ir = compileProjectIr(project, lock).ir;
    assert.equal(Object.keys(ir.materializations).length, 2);
    assert.equal(Object.keys(ir.assets).length, 1);
    assert.equal(Object.keys(ir.instruments).length, project.source === second ? 2 : 3);
    for (const record of Object.values(ir.materializations)) assert.equal(ir.dspGraphs[record.graph]!.root, record.root);
  }
  const inherited = player(noise().freeze({duration: ms(100), seed: "inherit"}));
  const fixed = player(noise().freeze({duration: ms(100), seed: 7}));
  const sampleNode = (voice: Instrument) => Object.values(voice.expand().nodes).find(node => node.type === "voice-sample-player")!;
  assert.equal(sampleNode(inherited).purity, "seeded");
  assert.equal(sampleNode(fixed).purity, "pure");
});

test("locked PCM changes invalidate sample graph/project identity while preserving authoring identity", () => {
  const project = standalone(s(player(kick)).pattern("x"));
  const first = compileProjectIr(project, lock);
  const changed = compileProjectIr(project, {...lock, samples: {...lock.samples,
    "kit/kick": {...asset("kit/kick"), pcmHash: `sha256:${"3".repeat(64)}`},
  }});
  assert.notEqual(first.projectHash, changed.projectHash);
  assert.deepEqual(Object.keys(first.ir.instruments), Object.keys(changed.ir.instruments));
  assert.notDeepEqual(first.ir.dspGraphs, changed.ir.dspGraphs);
});

test("malformed sample options and selection fail as structured public errors", () => {
  for (const options of [{rootNote: null}, {rootNote: hz(1e-100)}, {mode: "loop"}, {mode: null},
    {interpolation: "cubic"}, {interpolation: null}, {bogus: true}, null, []]) {
    assert.throws(() => Reflect.apply(player, undefined, [kick, options]), AudioCodeError);
  }
  for (const make of [
    () => Reflect.apply(player, undefined, [null]),
    () => player(bank(kick808())),
    () => s(player(bank({kick}))).pattern("x:missing"),
    () => s(player(bank(kick))).pattern("x:kick"),
    () => s(player(bank({kick}))).pattern("x:0"),
    () => new SourceBank("named", [kick, snare], ["same", "same"]),
    () => new SourceBank("positional", [kick], ["named"]),
  ]) assert.throws(make, AudioCodeError);
});

test("2.20 migration updates metadata and rejects backdated sample surfaces", () => {
  const current = compileProjectIr(standalone(s(kick808()).pattern("x"))).ir;
  type MutableProfile = {schemaVersion: string; engineProfile: {dspPrimitiveVersions: Record<string, string>; controlVersions: Record<string,string>}};
  const old = structuredClone(current) as unknown as MutableProfile;
  old.schemaVersion = "2.20";
  old.engineProfile.controlVersions = {tree:"3", evaluator:"3"};
  Object.assign(old.engineProfile.dspPrimitiveVersions, {eq:"1", compressor:"2", delayEffect:"1", reverb:"1", distortion:"2", materializationPlayer:"3"});
  old.engineProfile.dspPrimitiveVersions = {...old.engineProfile.dspPrimitiveVersions, samplePlayer: "1"};
  assert.deepEqual(migrateIr(old), current);
  const wrong = structuredClone(old);
  wrong.engineProfile.dspPrimitiveVersions = {...wrong.engineProfile.dspPrimitiveVersions, samplePlayer: "2"};
  assert.throws(() => migrateIr(wrong), error => error instanceof AudioCodeError && error.code === "ENGINE_PROFILE_MISMATCH");
  const sampled = structuredClone(compileProjectIr(standalone(note("A3", {duration: beats(1)}).sound(player(kick, {rootNote: hz(440)}))), lock).ir) as unknown as MutableProfile;
  sampled.schemaVersion = "2.20";
  sampled.engineProfile.controlVersions = {tree:"3", evaluator:"3"};
  Object.assign(sampled.engineProfile.dspPrimitiveVersions, {eq:"1", compressor:"2", delayEffect:"1", reverb:"1", distortion:"2", materializationPlayer:"3"});
  sampled.engineProfile.dspPrimitiveVersions = {...sampled.engineProfile.dspPrimitiveVersions, samplePlayer: "1"};
  assert.throws(() => migrateIr(sampled), error => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SCHEMA_VERSION");
});


test("malformed 2.20 migration shapes never escape as raw TypeErrors", () => {
  const current = compileProjectIr(standalone(s(kick808()).pattern("x"))).ir;
  for (const patch of [{dspGraphs: null}, {dspGraphs: {bad: null}}, {patterns: {bad: {events: null}}},
    {patterns: {bad: {events: [null]}}}, {engineProfile: null}, {engineProfile: {dspPrimitiveVersions: null}}]) {
    const malformed = {...current, schemaVersion: "2.20", ...patch};
    assert.throws(() => migrateIr(malformed), error => error instanceof AudioCodeError && error.code === "INVALID_IR");
  }
});


test("sample regions and loops snapshot ranges and retain finite gated release", () => {
  const region = {kind: "time-range" as const, start: sec(.01), end: sec(.08)};
  const envelope = env.adsr({attack: ms(10), decay: ms(20), sustain: norm(.4), release: ms(75)});
  const voice = player(kick, {mode: "gated", region, loop: {range: sec(.01, .05), crossfade: ms(20)}, ampEnvelope: envelope});
  const before = voice.structuralHash();
  region.start = sec(.02);
  assert.equal(voice.structuralHash(), before);
  assert.equal(voice.releaseSeconds(), .075);
  assert.equal(player(kick, {ampEnvelope: envelope}).releaseSeconds(), 0);
  const ir = compileProjectIr(standalone(s(voice).pattern("x")), lock).ir;
  assert.equal(ir.schemaVersion, "2.28");
  assert.equal(ir.engineProfile.dspPrimitiveVersions.samplePlayer, "3");
  const node = Object.values(voice.expand().nodes).find(node => node.type === "voice-sample-player")!;
  assert.deepEqual(node.parameters.region, sec(.01, .08));
  assert.deepEqual(node.parameters.loop, {range: sec(.01, .05), crossfade: ms(20)});
});

test("sample region loop and amplitude malformations are structured boundary refusals", () => {
  const valid = {range: sec(0, .05)};
  for (const options of [
    {region: null}, {region: sec(0)}, {region: {kind: "time-range", start: sec(0), end: sec(0)}},
    {region: {kind: "time-range", start: sec(0), end: {unit: "seconds", value: Infinity}}},
    {loop: valid}, {mode: "gated", loop: null}, {mode: "gated", loop: {}},
    {mode: "gated", loop: {...valid, unknown: 1}},
    ...[null, ms(-1), sec(.01), {unit: "ms", value: NaN}].map(crossfade => ({mode: "gated", loop: {...valid, crossfade}})),
    {ampEnvelope: null}, {ampEnvelope: {}}, {ampEnvelope: norm(.5)},
    {[Symbol("unknown")]: true},
  ]) assert.throws(() => Reflect.apply(player, undefined, [kick, options]), AudioCodeError);
});

test("2.21 migration preserves old sample graphs and refuses backdated loop or envelope fields", () => {
  const current = compileProjectIr(standalone(s(player(kick)).pattern("x")), lock).ir;
  const old = JSON.parse(JSON.stringify(current));
  old.schemaVersion = "2.21";
  old.engineProfile.controlVersions = {tree:"3", evaluator:"3"};
  Object.assign(old.engineProfile.dspPrimitiveVersions, {eq:"1", compressor:"2", delayEffect:"1", reverb:"1", distortion:"2", materializationPlayer:"3"});
  old.engineProfile.dspPrimitiveVersions.samplePlayer = "2";
  assert.deepEqual(migrateIr(old), current);
  const graph = Object.values(old.dspGraphs).find(value => Object.values((value as {nodes: Record<string, {type: string}>}).nodes).some(node => node.type === "voice-sample-player")) as {root: string; nodes: Record<string, {type: string; parameters: Record<string, unknown>}>};
  const sampleNode = Object.values(graph.nodes).find(node => node.type === "voice-sample-player")!;
  for (const key of ["region", "loop"]) {
    sampleNode.parameters[key] = null;
    assert.throws(() => migrateIr(old), error => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SCHEMA_VERSION");
    delete sampleNode.parameters[key];
  }
  graph.nodes[graph.root]!.parameters.ampEnvelope = null;
  assert.throws(() => migrateIr(old), error => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SCHEMA_VERSION");
  delete graph.nodes[graph.root]!.parameters.ampEnvelope;
  delete sampleNode.parameters.mode;
  assert.throws(() => migrateIr(old), error => error instanceof AudioCodeError && error.code === "INVALID_IR");
});


test("asset interpretation changes invalidate buffer, voice and convolution graph identities", () => {
  const sources = [
    standalone(kick),
    standalone(s(player(kick)).pattern("x")),
    standalone(convolve(sine(hz(440)), kick), {duration: sec(.1)}),
    standalone(player(kick).freeze({duration: ms(100)})),
  ];
  const variants = [asset("kit/kick"),
    {...asset("kit/kick"), sampleRate: 44100},
    {...asset("kit/kick"), channels: 1, frames: 9600}];
  for (const source of sources) {
    const graphs = variants.map(value => compileProjectIr(source,
      {schemaVersion: "1", samples: {"kit/kick": value}}).ir.dspGraphs);
    const hashes = graphs.map(graphs => Object.values(graphs).flatMap(graph =>
      Object.values(graph.nodes).filter(node => ["sample-player", "voice-sample-player", "convolve"].includes(node.type))
        .map(node => node.structuralHash)).sort().join("/"));
    assert.ok(hashes.every(Boolean));
    assert.equal(new Set(hashes).size, 3, "same PCM with different geometry changes the consuming graph");
    const aliased = compileProjectIr(source, {schemaVersion:"1", samples:{"kit/kick":{
      ...variants[0]!, sourceHash:`sha256:${"f".repeat(64)}`,
    }}}).ir.dspGraphs;
    assert.deepEqual(aliased, graphs[0], "container provenance does not change identical decoded audio");
  }
});
