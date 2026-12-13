import assert from "node:assert/strict";
import test from "node:test";
import { AudioCodeError, sine, standalone, sec, beats, arrange, audioClip, bipolar, bpm, bus, control, env, master, ms, project, sample, section, send, dB, hz, norm, seq, silence, stack } from "../packages/sdk/src/index.js";
import { patternControlSpec, lowerPatternControl, type PatternControlOptions } from "../packages/sdk/src/pattern-control.js";
import { Pattern } from "../packages/sdk/src/pattern.js";
import { ratFromNumber } from "../packages/sdk/src/rational.js";
import { tempoMap, meterMap } from "../packages/sdk/src/musical-time.js";
import { bars } from "../packages/sdk/src/units.js";

test("mapped pattern controls retain rational beat onsets for native conversion", () => {
  const source = seq(norm(.2),norm(.8)).cycle(bars(2));
  const spec = patternControlSpec(source,{interpolation:"linear",rate:hz(13.7)});
  const result = lowerPatternControl(spec.parameters,spec.unit,{durationBeats:ratFromNumber(14),bpm:600,
    tempoMap:tempoMap([{at:beats(0),bpm:bpm(600)},{at:beats(4),bpm:bpm(300)}]),
    meterMap:meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(8),numerator:3,denominator:4}]),
  }) as {points: Array<{at:unknown;value:{value:number}}>;rateHz:number};
  assert.deepEqual(result.points.map(point=>point.at),[0,4,8,11].map(at=>({unit:"beats",numerator:String(at),denominator:"1"})));
  assert.deepEqual(result.points.map(point=>point.value.value),[.2,.8,.2,.8]);
  assert.equal(result.rateHz,13.7);
});

function lower<T>(pattern: Pattern<T>, options: PatternControlOptions = { interpolation: "step" }, duration = 8) {
  const spec = patternControlSpec(pattern, options);
  return lowerPatternControl(spec.parameters, spec.unit, { durationBeats: ratFromNumber(duration), bpm: 120 }) as {
    points: Array<{ at: { value: number }; value: T }>; interpolation: string; rateHz: number | null;
  };
}

test("pattern control conversion preserves rational cycles over the complete project", () => {
  const values = seq(norm(.1), norm(.2), norm(.3)).cycle(beats(3));
  const result = lower(values);
  assert.deepEqual(result.points.map(point => point.at.value), [0, 500, 1000, 1500, 2000, 2500, 3000, 3500]);
  assert.deepEqual(result.points.map(point => point.value.value), [.1, .2, .3, .1, .2, .3, .1, .2]);
  assert.equal(result.rateHz, null);
  const coarse = lower(values, { interpolation: "linear", rate: hz(13.7) });
  assert.deepEqual(coarse.points, result.points);
  assert.equal(coarse.interpolation, "linear");
  assert.equal(coarse.rateHz, 13.7);
});

test("gaps remain onset intervals and the compiler does not invent a zero value", () => {
  const result = lower(seq(silence, norm(.2)).cycle(beats(2)));
  assert.deepEqual(result.points.map(point => point.at.value), [500, 1500, 2500, 3500]);
  assert.ok(result.points.every(point => point.value.value === .2));
  assert.throws(() => lower(seq(silence, norm(.2)).slow(100)), { code: "INVALID_CONTROL" });
  assert.throws(() => patternControlSpec(silence, { interpolation: "step" }), { code: "INVALID_CONTROL" });
});

test("simultaneous equal values collapse and different values have no ordering winner", () => {
  const values = seq(norm(.1), norm(.2), norm(.3)).cycle(beats(3));
  // stack creates a new pattern; its explicit cycle applies to both children.
  assert.deepEqual(lower(stack(values, values).cycle(beats(3))), lower(values));
  const conflicting = seq(norm(.9)).cycle(beats(3));
  for (const pattern of [stack(values, conflicting), stack(conflicting, values)]) {
    assert.throws(() => lower(pattern), { code: "AMBIGUOUS_CONTROL_VALUE" });
  }
});

test("scalar units, all branch values and explicit rate options are admitted strictly", () => {
  assert.deepEqual(lower(seq(0, 1)).points.map(point => point.value), [0, 1, 0, 1]);
  assert.deepEqual(lower(seq(dB(-12), dB(0))).points.map(point => point.value.value), [-12, 0, -12, 0]);
  const mixed = seq<unknown>(norm(1), dB(0));
  assert.throws(() => patternControlSpec(mixed, { interpolation: "step" }), { code: "UNIT_MISMATCH" });
  for (const options of [null, {}, { interpolation: "smooth" }, { interpolation: "step", rate: null },
    { interpolation: "linear", rate: { unit: "hz", value: 96_001 } },
    { interpolation: "step", [Symbol("hidden")]: true }]) {
    assert.throws(() => patternControlSpec(seq(norm(.1)), options as PatternControlOptions), { code: "INVALID_CONTROL" });
  }
});

test("conversion snapshots values so later author mutation cannot change compiled automation", () => {
  const value = { unit: "norm" as const, value: .2 };
  const source = seq(value);
  const spec = patternControlSpec(source, { interpolation: "linear" });
  value.value = .8;
  const result = lowerPatternControl(spec.parameters, spec.unit, { durationBeats: ratFromNumber(8), bpm: 120 }) as {
    points: Array<{ value: { value: number } }>;
  };
  assert.ok(result.points.every(point => point.value.value === .2));
});


test("public pattern controls compose and lower on bus/send routes with project timing", async () => {
  const {compileProjectIr} = await import("../packages/sdk/src/ir.js");
  const clip = audioClip(sample("source"), {duration: beats(2)});
  const song = arrange(section("part", {length: beats(2), layers: [clip]}));
  const gain = seq(dB(-12), dB(0)).cycle(beats(1)).toControl({interpolation:"linear"});
  const dry = bus({id:"dry",input:clip,gain});
  const wet = send({id:"wet",source:dry,level:gain,chain:[],gain:control.constant(dB(-3)),pan:control.constant(bipolar(.2))});
  const width = control.map(seq(0,1).cycle(beats(1)).toControl({interpolation:"step"}), {input:[0,1],output:[norm(0),norm(1)]});
  const p = project({arrangement:song,master:master({input:bus({id:"main",input:[dry,wet]}).width(width)}),tempo:bpm(120)});
  const compiled = compileProjectIr(p, {schemaVersion:"1",samples:{source:{logicalName:"source",sourceHash:`sha256:${"1".repeat(64)}`,pcmHash:`sha256:${"2".repeat(64)}`,channels:2,sampleRate:48000,frames:48000}}});
  const root = compiled.ir.buses.dry!.gainDb;
  assert.ok(typeof root !== "number");
  assert.equal(root.control.type,"pattern-curve");
  assert.equal(root.control.scope,"project");
  assert.deepEqual((root.control.parameters.points as Array<{at:{value:number}}>).map(point=>point.at.value),[0,250,500,750]);
  assert.deepEqual(compiled.ir.engineProfile.controlVersions,{tree:"5",evaluator:"5"});
  assert.equal(compileProjectIr(p, {schemaVersion:"1",samples:{source:{logicalName:"source",sourceHash:`sha256:${"1".repeat(64)}`,pcmHash:`sha256:${"2".repeat(64)}`,channels:2,sampleRate:48000,frames:48000}}}).projectHash,compiled.projectHash);
});

test("public conversion refuses unsupported consumers and malformed expressions structurally", async () => {
  const {lowerControl} = await import("../packages/sdk/src/controls.js");
  const value = seq(norm(.5)).toControl({interpolation:"step"});
  assert.throws(()=>value.scope("voice"),{code:"INVALID_CONTROL_SCOPE"});
  assert.throws(()=>lowerControl(value,"project"),{code:"INVALID_CONTROL_SCOPE"});
  const malformed = new Pattern({kind:"seq",children:null} as never);
  assert.throws(()=>malformed.toControl({interpolation:"step"}),AudioCodeError);
  assert.throws(()=>seq({value:()=>1}).toControl({interpolation:"step"}),AudioCodeError);
  const input = audioClip(sample("source"), {duration:beats(2)});
  assert.throws(()=>bus({id:"bad",input,gain:control.constant(norm(.5)) as never}),{code:"UNIT_MISMATCH"});
  assert.throws(()=>bus({id:"bad",input,pan:env.curve([{at:ms(0),value:bipolar(0)}])}),{code:"UNBOUND_VOICE_CONTROL"});
});


test("2.22 migration preserves linear controls and refuses historical step reinterpretation", async () => {
  const {compileProjectIr,migrateIr} = await import("../packages/sdk/src/ir.js");
  for (const interpolation of ["linear","step"] as const) {
    const current=compileProjectIr(standalone(sine(hz(440)).mul(env.curve([
      {at:ms(0),value:norm(.1)},{at:ms(83),value:norm(.6)},
    ],{scope:"project",interpolation})),{duration:sec(.1)})).ir;
    const old={...structuredClone(current),schemaVersion:"2.22",
      engineProfile:{...current.engineProfile,dspPrimitiveVersions:{...current.engineProfile.dspPrimitiveVersions,eq:"1",compressor:"2",delayEffect:"1",reverb:"1",distortion:"2",materializationPlayer:"3"},controlVersions:{tree:"3",evaluator:"3"}}};
    if(interpolation==="linear") assert.deepEqual(migrateIr(old),current);
    else assert.throws(()=>migrateIr(old),{code:"UNSUPPORTED_SCHEMA_VERSION"});
    const forged={...old,engineProfile:{...old.engineProfile,controlVersions:{tree:"4",evaluator:"4"}}};
    assert.throws(()=>migrateIr(forged),{code:"ENGINE_PROFILE_MISMATCH"});
  }
});
