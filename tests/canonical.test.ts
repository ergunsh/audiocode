import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { AudioCodeError, dB, hz, noise, sec, sine, standalone } from "../packages/sdk/src/index.js";
import { canonicalStringify, compileProjectIr, migrateIr, semanticHash, stableStringify } from "../packages/sdk/src/ir.js";

test("equivalent construction produces identical canonical IR and hashes", () => {
  const a = standalone(sine(hz(440)).gain(dB(-6)), { duration: sec(1) });
  const frequency = hz(440);
  const b = standalone(sine(frequency).gain(dB(-6)), { duration: sec(1) });
  const left = compileProjectIr(a);
  const right = compileProjectIr(b);
  assert.equal(left.canonicalJson, right.canonicalJson);
  assert.equal(left.projectHash, right.projectHash);
});

test("semantic changes invalidate dependency hashes", () => {
  const a = compileProjectIr(standalone(sine(hz(440)).gain(dB(-6)), { duration: sec(1) }));
  const b = compileProjectIr(standalone(sine(hz(441)).gain(dB(-6)), { duration: sec(1) }));
  assert.notEqual(a.ir.dspGraphs.main!.root, b.ir.dspGraphs.main!.root);
  assert.notEqual(a.projectHash, b.projectHash);
});

test("source map edits never affect canonical semantic identity", () => {
  const project = standalone(sine(hz(440)), { duration: sec(1) });
  const a = compileProjectIr(project, undefined, { nodes: { tone: { file: "a.ts", line: 1 } } });
  const b = compileProjectIr(project, undefined, { nodes: { tone: { file: "moved.ts", line: 200 } } });
  assert.equal(a.projectHash, b.projectHash);
  assert.equal(a.canonicalJson, b.canonicalJson);
  assert.notDeepEqual(a.sourceMap, b.sourceMap);
});

test("seeded stream identity is structural and may be pinned across ID renames", () => {
  const renamedA = compileProjectIr(standalone(noise().id("noise-a"), { duration: sec(1) }));
  const renamedB = compileProjectIr(standalone(noise().id("noise-b"), { duration: sec(1) }));
  const renamedGraphA = renamedA.ir.dspGraphs.main!; const renamedGraphB = renamedB.ir.dspGraphs.main!;
  assert.notEqual(renamedGraphA.nodes[renamedGraphA.root]?.structuralHash, renamedGraphB.nodes[renamedGraphB.root]?.structuralHash);
  const pinnedA = compileProjectIr(standalone(noise().randomStream("stable").id("noise-a"), { duration: sec(1) }));
  const pinnedB = compileProjectIr(standalone(noise().randomStream("stable").id("noise-b"), { duration: sec(1) }));
  const pinnedGraphA = pinnedA.ir.dspGraphs.main!; const pinnedGraphB = pinnedB.ir.dspGraphs.main!;
  assert.equal(pinnedGraphA.nodes[pinnedGraphA.root]?.structuralHash, pinnedGraphB.nodes[pinnedGraphB.root]?.structuralHash);
});

test("1.0 through 2.20 migration into 2.28 preserves arrangement instances, repetitions, overrides, routing, and identity chains", async () => {
  // Inputs cloned from current fixtures must restore the sample profile that
  // their historical schema actually supported. Migration alone promotes it.
  const legacySampleProfile = (value: unknown): void => {
    const effects = (value as {engineProfile: {dspPrimitiveVersions: Record<string,string>}}).engineProfile.dspPrimitiveVersions;
    Object.assign(effects, {eq:"1", compressor:"2", delayEffect:"1", reverb:"1", materializationPlayer:"3"});
    if (effects.distortion === "3") effects.distortion = "2";
    (value as {engineProfile: {controlVersions: Record<string,string>}}).engineProfile.controlVersions = {tree:"3",evaluator:"3"};
    (value as {engineProfile: {dspPrimitiveVersions: Record<string, string>}})
      .engineProfile.dspPrimitiveVersions.samplePlayer = "1";
  };
  const old = JSON.parse(await readFile("fixtures/ir/project-1.0.json", "utf8")) as unknown;
  const intermediate = JSON.parse(await readFile("fixtures/ir/project-1.1.json", "utf8")) as unknown;
  const controls = JSON.parse(await readFile("fixtures/ir/project-1.2.json", "utf8")) as unknown;
  const parameters = JSON.parse(await readFile("fixtures/ir/project-1.3.json", "utf8")) as unknown;
  const schema20 = JSON.parse(await readFile("fixtures/ir/project-2.0.json", "utf8")) as unknown;
  const schema21 = JSON.parse(await readFile("fixtures/ir/project-2.1.json", "utf8")) as Record<string, unknown>;
  const expected = structuredClone(schema21);
  expected.schemaVersion = "2.28";
  (expected.engineProfile as {controlVersions: Record<string,string>}).controlVersions = {tree:"5", evaluator:"5"};
  expected.effects = {};
  expected.materializations = {};
  for (const clip of Object.values(expected.clips as Record<string, Record<string, unknown>>)) {
    clip.sourceKind = "buffer";
    clip.materialization = null;
  }
  const profile = expected.engineProfile as { defaultRegistryVersion: string; dspPrimitiveVersions: Record<string, string> };
  profile.defaultRegistryVersion = "3"; // Compiled graphs preserve explicit defaults across registry changes.
  profile.dspPrimitiveVersions.samplePlayer = "3";
  profile.dspPrimitiveVersions.clipAdaptation = "1";
  profile.dspPrimitiveVersions.sectionTransition = "2";
  profile.dspPrimitiveVersions.eq = "2";
  profile.dspPrimitiveVersions.compressor = "3";
  profile.dspPrimitiveVersions.limiter = "1";
  profile.dspPrimitiveVersions.delayEffect = "3";
  profile.dspPrimitiveVersions.reverb = "2";
  profile.dspPrimitiveVersions.distortion = "1";
  profile.dspPrimitiveVersions.convolve = "1";
  profile.dspPrimitiveVersions.materializationPlayer = "4";
  profile.dspPrimitiveVersions.clip = "2";
  profile.dspPrimitiveVersions.saturate = "3";
  const buses = expected.buses as Record<string, { id: string; graph?: string; root?: string; inputs?: unknown[]; chain?: string[]; gainDb?: number; pan?: number; duck?: unknown; width?: unknown }>;
  const legacyBus = buses.main!;
  legacyBus.inputs = [{ kind: "graph", graph: legacyBus.graph!, root: legacyBus.root! }];
  legacyBus.gainDb = 0;
  legacyBus.pan = 0;
  legacyBus.chain = [];
  legacyBus.duck = null;
  legacyBus.width = null;
  delete legacyBus.graph;
  delete legacyBus.root;
  const masters = expected.masters as Record<string, { chain?: string[]; ceilingDbtp?: number | null }>;
  masters.master!.chain = [];
  masters.master!.ceilingDbtp = null;
  const migrated = migrateIr(old);
  assert.equal(canonicalStringify(migrated), canonicalStringify(expected));
  // 1.1 documents predate the control graph, 1.2 documents predate bindable
  // instrument parameters, and 1.3 documents predate the voice template shapes
  // that carry them: each migration adds the profile the newer engine requires
  // without disturbing anything the renderer already agreed on.
  assert.equal(canonicalStringify(migrateIr(intermediate)), canonicalStringify(expected));
  assert.equal(canonicalStringify(migrateIr(controls)), canonicalStringify(expected));
  assert.equal(canonicalStringify(migrateIr(parameters)), canonicalStringify(expected));
  assert.equal(canonicalStringify(migrateIr(schema20)), canonicalStringify(expected));
  assert.equal(canonicalStringify(migrateIr(schema21)), canonicalStringify(expected));
  const schema22 = structuredClone(schema21) as { schemaVersion: string };
  schema22.schemaVersion = "2.2";
  legacySampleProfile(schema22);
  assert.equal(canonicalStringify(migrateIr(schema22)), canonicalStringify(expected));
  const schema23 = structuredClone(expected) as { schemaVersion: string };
  schema23.schemaVersion = "2.3";
  legacySampleProfile(schema23);
  assert.equal(canonicalStringify(migrateIr(schema23)), canonicalStringify(expected));
  const schema24 = structuredClone(expected) as { schemaVersion: string; engineProfile: { dspPrimitiveVersions: Record<string, string> } };
  schema24.schemaVersion = "2.4";
  legacySampleProfile(schema24);
  delete schema24.engineProfile.dspPrimitiveVersions.eq;
  delete schema24.engineProfile.dspPrimitiveVersions.compressor;
  assert.equal(canonicalStringify(migrateIr(schema24)), canonicalStringify(expected));
  const schema25 = structuredClone(expected) as { schemaVersion: string; engineProfile: { dspPrimitiveVersions: Record<string, string> } };
  schema25.schemaVersion = "2.5";
  legacySampleProfile(schema25);
  delete schema25.engineProfile.dspPrimitiveVersions.compressor;
  assert.equal(canonicalStringify(migrateIr(schema25)), canonicalStringify(expected));
  const schema26 = structuredClone(expected) as { schemaVersion: string };
  schema26.schemaVersion = "2.6";
  legacySampleProfile(schema26);
  assert.equal(canonicalStringify(migrateIr(schema26)), canonicalStringify(expected));
  const schema27 = structuredClone(expected) as { schemaVersion: string; buses: Record<string, { duck?: unknown }> };
  schema27.schemaVersion = "2.7";
  legacySampleProfile(schema27);
  for (const bus of Object.values(schema27.buses)) delete bus.duck;
  assert.equal(canonicalStringify(migrateIr(schema27)), canonicalStringify(expected));
  const schema28 = structuredClone(expected) as { schemaVersion: string };
  schema28.schemaVersion = "2.8";
  legacySampleProfile(schema28);
  assert.equal(canonicalStringify(migrateIr(schema28)), canonicalStringify(expected));
  const schema29 = structuredClone(expected) as { schemaVersion: string; buses: Record<string, { width?: unknown }> };
  schema29.schemaVersion = "2.9";
  legacySampleProfile(schema29);
  for (const bus of Object.values(schema29.buses)) delete bus.width;
  assert.equal(canonicalStringify(migrateIr(schema29)), canonicalStringify(expected));
  const schema210 = structuredClone(expected) as { schemaVersion: string; engineProfile: { dspPrimitiveVersions: Record<string, string> } };
  schema210.schemaVersion = "2.10";
  legacySampleProfile(schema210);
  schema210.engineProfile.dspPrimitiveVersions.compressor = "1";
  assert.equal(canonicalStringify(migrateIr(schema210)), canonicalStringify(expected));
  const schema211 = structuredClone(expected) as { schemaVersion: string; engineProfile: { dspPrimitiveVersions: Record<string, string> } };
  schema211.schemaVersion = "2.11";
  legacySampleProfile(schema211);
  delete schema211.engineProfile.dspPrimitiveVersions.limiter;
  delete schema211.engineProfile.dspPrimitiveVersions.delayEffect;
  delete schema211.engineProfile.dspPrimitiveVersions.reverb;
  delete schema211.engineProfile.dspPrimitiveVersions.distortion;
  schema211.engineProfile.dspPrimitiveVersions.saturate = "2";
  assert.equal(canonicalStringify(migrateIr(schema211)), canonicalStringify(expected));
  const currentCompressor = JSON.parse(await readFile(
    "engine/tests/fixtures/arrangement-compressor.ir.json", "utf8",
  )) as { schemaVersion: string; engineProfile: { dspPrimitiveVersions: Record<string, string> }; effects: Record<string, unknown> };
  // Historical migrations preserve their original nonlinear DSP profile.
  currentCompressor.engineProfile.dspPrimitiveVersions.distortion = "1";
  currentCompressor.engineProfile.dspPrimitiveVersions.saturate = "3";
  currentCompressor.engineProfile.dspPrimitiveVersions.clip = "2";
  const schema211Compressor = structuredClone(currentCompressor);
  schema211Compressor.schemaVersion = "2.11";
  legacySampleProfile(schema211Compressor);
  delete schema211Compressor.engineProfile.dspPrimitiveVersions.limiter;
  delete schema211Compressor.engineProfile.dspPrimitiveVersions.delayEffect;
  delete schema211Compressor.engineProfile.dspPrimitiveVersions.reverb;
  delete schema211Compressor.engineProfile.dspPrimitiveVersions.distortion;
  schema211Compressor.engineProfile.dspPrimitiveVersions.saturate = "2";
  assert.equal(
    canonicalStringify(migrateIr(schema211Compressor)),
    canonicalStringify(currentCompressor),
    "2.11 migration must preserve every existing processor record",
  );
  const schema212 = structuredClone(expected) as { schemaVersion: string; engineProfile: { dspPrimitiveVersions: Record<string, string> } };
  schema212.schemaVersion = "2.12";
  legacySampleProfile(schema212);
  delete schema212.engineProfile.dspPrimitiveVersions.delayEffect;
  delete schema212.engineProfile.dspPrimitiveVersions.reverb;
  delete schema212.engineProfile.dspPrimitiveVersions.distortion;
  schema212.engineProfile.dspPrimitiveVersions.saturate = "2";
  assert.equal(canonicalStringify(migrateIr(schema212)), canonicalStringify(expected));
  const currentLimiter = JSON.parse(await readFile(
    "engine/tests/fixtures/arrangement-limiter.ir.json", "utf8",
  )) as { schemaVersion: string; engineProfile: { dspPrimitiveVersions: Record<string, string> }; effects: Record<string, unknown> };
  // Historical migrations preserve their original nonlinear DSP profile.
  currentLimiter.engineProfile.dspPrimitiveVersions.distortion = "1";
  currentLimiter.engineProfile.dspPrimitiveVersions.saturate = "3";
  currentLimiter.engineProfile.dspPrimitiveVersions.clip = "2";
  const schema212Limiter = structuredClone(currentLimiter);
  schema212Limiter.schemaVersion = "2.12";
  legacySampleProfile(schema212Limiter);
  delete schema212Limiter.engineProfile.dspPrimitiveVersions.delayEffect;
  delete schema212Limiter.engineProfile.dspPrimitiveVersions.reverb;
  delete schema212Limiter.engineProfile.dspPrimitiveVersions.distortion;
  schema212Limiter.engineProfile.dspPrimitiveVersions.saturate = "2";
  assert.equal(
    canonicalStringify(migrateIr(schema212Limiter)),
    canonicalStringify(currentLimiter),
    "2.12 migration must preserve every existing limiter record",
  );
  const currentDelay = JSON.parse(await readFile(
    "engine/tests/fixtures/arrangement-delay-effect.ir.json", "utf8",
  )) as { schemaVersion: string; engineProfile: { dspPrimitiveVersions: Record<string, string> }; effects: Record<string, unknown> };
  // Historical migrations preserve their original nonlinear DSP profile.
  currentDelay.engineProfile.dspPrimitiveVersions.distortion = "1";
  currentDelay.engineProfile.dspPrimitiveVersions.saturate = "3";
  currentDelay.engineProfile.dspPrimitiveVersions.clip = "2";
  const schema213Delay = structuredClone(currentDelay);
  schema213Delay.schemaVersion = "2.13";
  legacySampleProfile(schema213Delay);
  delete schema213Delay.engineProfile.dspPrimitiveVersions.reverb;
  delete schema213Delay.engineProfile.dspPrimitiveVersions.distortion;
  schema213Delay.engineProfile.dspPrimitiveVersions.saturate = "2";
  assert.equal(
    canonicalStringify(migrateIr(schema213Delay)),
    canonicalStringify(currentDelay),
    "2.13 migration must preserve every existing delay record",
  );
  const currentReverb = JSON.parse(await readFile(
    "engine/tests/fixtures/arrangement-reverb.ir.json", "utf8",
  )) as {
    schemaVersion: string;
    engineProfile: { dspPrimitiveVersions: Record<string, string> };
    effects: Record<string, unknown>;
    dspGraphs: Record<string, { nodes: Record<string, { type: string; parameters: { kind?: string } }> }>;
  };
  // Historical migrations preserve their original nonlinear DSP profile.
  currentReverb.engineProfile.dspPrimitiveVersions.distortion = "1";
  currentReverb.engineProfile.dspPrimitiveVersions.saturate = "3";
  currentReverb.engineProfile.dspPrimitiveVersions.clip = "2";
  const schema214Reverb = structuredClone(currentReverb);
  schema214Reverb.schemaVersion = "2.14";
  legacySampleProfile(schema214Reverb);
  delete schema214Reverb.engineProfile.dspPrimitiveVersions.distortion;
  delete schema214Reverb.engineProfile.dspPrimitiveVersions.convolve;
  schema214Reverb.engineProfile.dspPrimitiveVersions.saturate = "2";
  assert.equal(
    canonicalStringify(migrateIr(schema214Reverb)),
    canonicalStringify(currentReverb),
    "2.14 migration must preserve every existing reverb record",
  );
  const namedSaturation214 = structuredClone(schema214Reverb);
  const saturationNode = Object.values(namedSaturation214.dspGraphs)
    .flatMap((graph) => Object.values(graph.nodes))
    .find((node) => node.type === "saturate");
  assert(saturationNode);
  saturationNode.parameters.kind = "tape";
  assert.throws(
    () => migrateIr(namedSaturation214),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SCHEMA_VERSION",
    "a profile bump must not silently change a legacy named saturation render",
  );
  const currentDistortion = JSON.parse(await readFile(
    "engine/tests/fixtures/arrangement-distortion.ir.json", "utf8",
  )) as { schemaVersion: string; engineProfile: { dspPrimitiveVersions: Record<string, string> }; effects: Record<string, unknown> };
  // Historical migrations preserve their original nonlinear DSP profile.
  currentDistortion.engineProfile.dspPrimitiveVersions.distortion = "1";
  currentDistortion.engineProfile.dspPrimitiveVersions.saturate = "3";
  currentDistortion.engineProfile.dspPrimitiveVersions.clip = "2";
  const schema215Distortion = structuredClone(currentDistortion);
  schema215Distortion.schemaVersion = "2.15";
  legacySampleProfile(schema215Distortion);
  delete schema215Distortion.engineProfile.dspPrimitiveVersions.convolve;
  assert.equal(
    canonicalStringify(migrateIr(schema215Distortion)),
    canonicalStringify(currentDistortion),
    "2.15 migration must preserve every existing distortion record",
  );
  const schema216 = structuredClone(currentDistortion) as typeof currentDistortion & {
    materializations?: Record<string, unknown>;
  };
  schema216.schemaVersion = "2.16";
  legacySampleProfile(schema216);
  delete schema216.engineProfile.dspPrimitiveVersions.materializationPlayer;
  delete schema216.materializations;
  assert.equal(
    canonicalStringify(migrateIr(schema216)),
    canonicalStringify(currentDistortion),
    "2.16 migration must add only the empty materialization boundary and profile",
  );
  const currentMaterialization = JSON.parse(await readFile(
    "engine/tests/fixtures/materialization-project.ir.json", "utf8",
  )) as {
    schemaVersion: string;
    engineProfile: { dspPrimitiveVersions: Record<string, string> };
    materializations: Record<string, Record<string, unknown>>;
  };
  // Historical migrations preserve their original nonlinear DSP profile.
  currentMaterialization.engineProfile.dspPrimitiveVersions.distortion = "1";
  currentMaterialization.engineProfile.dspPrimitiveVersions.saturate = "3";
  currentMaterialization.engineProfile.dspPrimitiveVersions.clip = "2";
  const schema217Materialization = structuredClone(currentMaterialization);
  schema217Materialization.schemaVersion = "2.17";
  legacySampleProfile(schema217Materialization);
  schema217Materialization.engineProfile.dspPrimitiveVersions.materializationPlayer = "1";
  schema217Materialization.engineProfile.dspPrimitiveVersions.clip = "1";
  for (const record of Object.values(schema217Materialization.materializations)) {
    delete record.kind;
    delete record.instrument;
    delete record.noteHz;
    delete record.velocity;
    delete record.parameters;
  }
  assert.equal(
    canonicalStringify(migrateIr(schema217Materialization)),
    canonicalStringify(currentMaterialization),
    "2.17 signal materializations must gain only the exact 2.18 and 2.19 fields and profiles",
  );
  const currentInstrumentMaterialization = JSON.parse(await readFile(
    "engine/tests/fixtures/instrument-materialization-project.ir.json", "utf8",
  )) as {
    schemaVersion: string;
    engineProfile: { dspPrimitiveVersions: Record<string, string> };
    materializations: Record<string, Record<string, unknown>>;
  };
  // Historical migrations preserve their original nonlinear DSP profile.
  currentInstrumentMaterialization.engineProfile.dspPrimitiveVersions.distortion = "1";
  currentInstrumentMaterialization.engineProfile.dspPrimitiveVersions.saturate = "3";
  currentInstrumentMaterialization.engineProfile.dspPrimitiveVersions.clip = "2";
  const schema218InstrumentMaterialization = structuredClone(currentInstrumentMaterialization);
  schema218InstrumentMaterialization.schemaVersion = "2.18";
  legacySampleProfile(schema218InstrumentMaterialization);
  schema218InstrumentMaterialization.engineProfile.dspPrimitiveVersions.materializationPlayer = "2";
  schema218InstrumentMaterialization.engineProfile.dspPrimitiveVersions.clip = "1";
  for (const record of Object.values(schema218InstrumentMaterialization.materializations)) {
    delete record.parameters;
  }
  assert.equal(
    canonicalStringify(migrateIr(schema218InstrumentMaterialization)),
    canonicalStringify(currentInstrumentMaterialization),
    "2.18 instrument materializations must gain an exact empty parameter binding and profile",
  );
  const currentClips = JSON.parse(await readFile(
    "engine/tests/fixtures/arrangement-clips.ir.json", "utf8",
  )) as {
    schemaVersion: string;
    engineProfile: { dspPrimitiveVersions: Record<string, string> };
    clips: Record<string, Record<string, unknown>>;
  };
  // Historical migrations preserve their original nonlinear DSP profile.
  currentClips.engineProfile.dspPrimitiveVersions.distortion = "1";
  currentClips.engineProfile.dspPrimitiveVersions.saturate = "3";
  currentClips.engineProfile.dspPrimitiveVersions.clip = "2";
  const schema219Clips = structuredClone(currentClips);
  schema219Clips.schemaVersion = "2.19";
  legacySampleProfile(schema219Clips);
  schema219Clips.engineProfile.dspPrimitiveVersions.clip = "1";
  for (const clip of Object.values(schema219Clips.clips)) {
    delete clip.sourceKind;
    delete clip.materialization;
  }
  assert.equal(
    canonicalStringify(migrateIr(schema219Clips)),
    canonicalStringify(currentClips),
    "2.19 Buffer clips must gain only their exact source discriminator/link and profile",
  );
  const currentDuck = JSON.parse(await readFile("engine/tests/fixtures/arrangement-duck.ir.json", "utf8")) as {
    schemaVersion: string;
    engineProfile: { dspPrimitiveVersions: Record<string, string> };
    buses: Record<string, { duck: null | { source: { kind: string; bus?: string } } }>;
  };
  currentDuck.engineProfile.dspPrimitiveVersions.distortion = "1";
  currentDuck.engineProfile.dspPrimitiveVersions.saturate = "3";
  currentDuck.engineProfile.dspPrimitiveVersions.clip = "2";
  const oldDuck = structuredClone(currentDuck) as unknown as {
    schemaVersion: string;
    buses: Record<string, { duck: null | { source: unknown } }>;
  };
  oldDuck.schemaVersion = "2.8";
  legacySampleProfile(oldDuck);
  for (const bus of Object.values((oldDuck as unknown as { buses: Record<string, { width?: unknown }> }).buses)) delete bus.width;
  for (const bus of Object.values(oldDuck.buses)) {
    if (bus.duck) bus.duck.source = (bus.duck.source as { bus: string }).bus;
  }
  assert.equal(canonicalStringify(migrateIr(oldDuck)), canonicalStringify(currentDuck));
  const constrained22 = structuredClone(schema22) as typeof schema22 & {
    standalone: { ceilingDbtp?: number };
  };
  constrained22.standalone.ceilingDbtp = -1;
  const constrainedExpected = structuredClone(expected) as typeof expected & {
    masters: Record<string, { ceilingDbtp: number | null }>;
  };
  constrainedExpected.masters.master!.ceilingDbtp = -1;
  assert.equal(canonicalStringify(migrateIr(constrained22)), canonicalStringify(constrainedExpected));
  const unreleased = structuredClone(expected) as { schemaVersion: string };
  unreleased.schemaVersion = "1.4";
  legacySampleProfile(unreleased);
  assert.equal(canonicalStringify(migrateIr(unreleased)), canonicalStringify(expected));
  const items = migrated.arrangements.song?.items ?? [];
  assert.deepEqual(items.map((item) => item.instanceId), ["section-0", "section-1", "clip-2"]);
  assert.equal(items[1]?.kind, "section");
  if (items[1]?.kind === "section") {
    assert.equal(items[1].repeatIndex, 1);
    assert.deepEqual(items[1].localOverrides, [{ replacementSection: "verse-variation" }]);
  }
});

test("cached property encodings preserve lexical order, JSON escapes and omissions across large scores", () => {
  const keys = ["2", "10", "", "__proto__", "\0", "µ", "x".repeat(90), "a\n\"\\", "音", "🎵",
    ...Array.from({ length: 300 }, (_, i) => "part-" + i)];
  const sorted = [...keys].sort();
  const expected = "{" + sorted.map(key => JSON.stringify(key) + ':[{"a":0,"z":1},{}]').join(",") + "}";
  for (const order of [keys, sorted, [...sorted].reverse()]) {
    const value = Object.fromEntries(order.map(key => [key, [{z:1, omitted:undefined, a:-0}, {skip:undefined}]]));
    assert.equal(canonicalStringify(value), expected);
    assert.equal(stableStringify(value), expected);
    assert.equal(canonicalStringify(JSON.parse(expected)), expected);
  }
});

test("canonical numbers are written at a width both implementations agree on", () => {
  // 97.99885899543733 is G2's frequency and the value that first exposed this:
  // written at 17 significant digits, the engine's JSON parser read it as the
  // neighbouring double and wrote it back one ULP lower, so the two sides
  // hashed the same IR differently.
  assert.equal(canonicalStringify(97.99885899543733), "97.9988589954373");
  assert.equal(canonicalStringify(33.333333333333336), "33.3333333333333");
  // Integers and short decimals are untouched, so the common case is plain JSON.
  assert.equal(canonicalStringify(1), "1");
  assert.equal(canonicalStringify(0.8), "0.8");
  assert.equal(canonicalStringify(-0), "0");
  assert.equal(canonicalStringify(261.6255653005986), "261.625565300599");
  // Rounding is applied wherever a number appears, not only at the top level.
  assert.equal(canonicalStringify({ a: [97.99885899543733] }), '{"a":[97.9988589954373]}');
  // Exponent notation is where the two writers disagree next, so it is refused
  // rather than allowed to diverge silently.
  for (const value of [1e21, 1e-7, Number.MAX_VALUE, -Number.MAX_VALUE]) {
    assert.throws(() => canonicalStringify(value), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE");
  }
  assert.throws(() => canonicalStringify(Number.NaN), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE");
  for (const n of [0, -0, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, .00001]) {
    assert.equal(canonicalStringify(n), JSON.stringify(n));
  }
  for (const n of [1e-10, 1e21, Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE]) {
    assert.equal(stableStringify(n), JSON.stringify(n));
  }
});

test("every SDK hash is computed over the bytes that reach the engine", () => {
  // Structural hashes, instrument identity and the project hash all route
  // through one serializer; if any kept its own copy, a rounded number would be
  // written to the IR while an unrounded one was hashed.
  const project = standalone(sine(hz(97.99885899543733)).gain(dB(-6)).id("g2"), { duration: sec(0.1) });
  const compiled = compileProjectIr(project);
  // Canonicalization is a property of the bytes, not of the in-memory IR: the
  // object keeps the author's full-precision value, while everything hashed or
  // written to disk goes through the one serializer.
  const node = Object.values(compiled.ir.dspGraphs.main!.nodes).find((entry) => entry.type === "oscillator")!;
  assert.equal((node.parameters.frequency as { value: number }).value, 97.99885899543733);
  assert.equal(compiled.canonicalJson, canonicalStringify(compiled.ir));
  assert(!compiled.canonicalJson.includes("97.99885899543733"), "canonical bytes must carry the narrowed number");
  assert(compiled.canonicalJson.includes("97.9988589954373"));
  // The node's structural hash is over those same bytes, so the engine can
  // recompute it from the file it receives.
  assert.equal(node.structuralHash, semanticHash({
    type: "oscillator",
    parameters: node.parameters,
    inputHashes: [],
  }));
});

test("values that are only engine input keep their exact precision", () => {
  // The 15-digit narrowing exists so the SDK and engine agree on IR hashes.
  // Applying it to render options corrupted them: four beats at 97bpm is
  // 2.4742291666666665 seconds, which narrows *upward* to 2.47422916666667, so
  // asking to render the whole project by explicit range was refused as ending
  // past its own end.
  const duration = 118763 / 48000;
  assert.equal(canonicalStringify(duration), "2.47422916666667");
  assert(Number(canonicalStringify(duration)) > duration, "narrowing rounds this value up");
  assert.equal(stableStringify(duration), "2.4742291666666665");
  assert.equal(Number(stableStringify(duration)), duration);
  // Both still sort keys and normalise negative zero.
  assert.equal(stableStringify({ b: 1, a: -0 }), '{"a":0,"b":1}');
  assert.throws(() => stableStringify(Number.NaN), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE");
});

test("a 1.x document that declares an instrument is refused rather than half-migrated", async () => {
  // The input is a real compiled 2.0 document wound back to what the same
  // program would have claimed under 1.3, rather than a hand-written IR:
  // nothing here knows the IR shape except the compiler that produced it.
  const current = JSON.parse(await readFile("engine/tests/fixtures/playable-hat.ir.json", "utf8")) as Record<string, unknown>;
  const legacy = structuredClone(current) as typeof current & {
    schemaVersion: string;
    engineProfile: { controlVersions: Record<string, string> };
    instruments: Record<string, { parameters: Record<string, unknown>[] }>;
  };
  legacy.schemaVersion = "1.3";
  legacy.engineProfile.controlVersions = { tree: "2", evaluator: "2" };
  assert(Object.values(legacy.instruments).some((instrument) => instrument.parameters.length > 0));
  // 2.0 moved a percussion decay, a saturation amount, and a pitch envelope
  // into modulated parameters, so every node carrying one hashes differently.
  // A generic migration cannot infer and rebuild that newly dynamic template
  // without changing the instrument's declared semantics.
  assert.throws(
    () => migrateIr(legacy),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SCHEMA_VERSION",
  );
});


test("canonical plain-number boundary refuses the serde exponent gap before native hashing", () => {
  for (const value of [0.000001, 0.00000999, -0.000001, -0.00000999, 1e20, -1e20, 2 ** 64, -(2 ** 64)]) {
    assert.throws(() => canonicalStringify({ value }), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE");
  }
  assert.equal(canonicalStringify({ value: 0.00001 }), '{"value":0.00001}');
  assert.equal(canonicalStringify({ value: 0 }), '{"value":0}');
});
