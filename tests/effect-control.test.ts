import assert from "node:assert/strict";
import test from "node:test";
import {
  arrange, bars, bpm, bus, compressor, control, dB, dbfs, delayFx, distortion,
  env, eq, hz, kick808, master, ms, norm, project, q, ratio, reverb, s, section, seq,
} from "../packages/sdk/src/index.js";
import { compileProjectIr, migrateIr, semanticHash } from "../packages/sdk/src/ir.js";
import type { Effect } from "../packages/sdk/src/mix.js";

function compile(chain: readonly Effect[], length = 1) {
  const part = s(kick808()).pattern("x ~ x ~");
  const song = arrange(section("part", {length:bars(length), layers:[part]}));
  return compileProjectIr(project({tempo:bpm(120), arrangement:song,
    master:master({input:bus({id:"main",input:song,chain})})}));
}

test("effect Mod fields lower complete project controls with canonical wire identities", () => {
  const wet = seq(norm(0),norm(.8)).toControl({interpolation:"linear"});
  const frequency = control.map(seq(0,1).toControl({interpolation:"step"}), {input:[0,1],output:[hz(120),hz(4000)]});
  const chain = [
    eq([{type:"peak", frequency, gain:control.constant(dB(3)),q:control.constant(q(.7))}]),
    compressor({threshold:control.constant(dbfs(-18)),makeup:control.constant(dB(2)),ratio:ratio(3),attack:ms(5),release:ms(80)}),
    delayFx({time:ms(50),feedback:norm(.4),mix:wet}),
    reverb({size:norm(.3),decay:ms(100),damping:norm(.2),mix:wet}),
    distortion({kind:"soft",drive:wet,mix:wet}),
  ];
  const first = compile(chain), repeated = compile(chain), longer = compile(chain,2);
  assert.equal(first.projectHash,repeated.projectHash);
  assert.equal(first.ir.schemaVersion,"2.28");
  for (const effect of Object.values(first.ir.effects)) {
    const {id,structuralHash,...semantic} = effect;
    assert.equal(structuralHash,semanticHash(semantic));
    assert.equal(id,`effect-${structuralHash.slice(7,31)}`);
    assert.ok(!JSON.stringify(effect).includes("_spec"));
  }
  assert.notDeepEqual(first.ir.buses.main!.chain,longer.ir.buses.main!.chain);
  const parameters = Object.values(first.ir.effects).filter(e => e.type === "delay");
  assert.equal(parameters.length,1);
  assert.ok("kind" in parameters[0]!.mix);
  assert.equal(parameters[0]!.mix.control.type,"pattern-curve");
  assert.equal(parameters[0]!.mix.control.scope,"project");
});

test("effect controls reject wrong units and voice clocks while static topology remains strict", () => {
  const voice = env.curve([{at:ms(0),value:norm(.2)},{at:ms(10),value:norm(.8)}]);
  for (const make of [
    () => delayFx({time:ms(10),feedback:norm(.2),mix:voice}),
    () => reverb({size:norm(.2),decay:ms(100),damping:norm(.2),mix:voice}),
    () => distortion({kind:"soft",drive:voice}),
    () => eq([{type:"lowpass",frequency:control.constant(hz(100)).scope("voice")}]),
    () => compressor({threshold:control.constant(dbfs(-20)).scope("voice"),ratio:ratio(2),attack:ms(5),release:ms(50)}),
  ]) assert.throws(make,{code:"UNBOUND_VOICE_CONTROL"});
  assert.throws(() => eq([{type:"lowpass",frequency:control.constant(norm(.2)) as never}]),{code:"UNIT_MISMATCH"});
  assert.throws(() => distortion({kind:"soft",drive:control.constant({unit:"norm",value:2}) as never}),{code:"INVALID_UNIT_VALUE"});
  assert.doesNotThrow(() => delayFx({time:control.constant(ms(10)),feedback:norm(.2),mix:norm(.2)}));
  assert.throws(() => delayFx({time:ms(10),feedback:norm(.2),damping:control.constant(norm(.2)) as never,mix:norm(.2)}),{code:"UNSUPPORTED_ARCHITECTURE_OPTION"});
  assert.throws(() => delayFx({time:ms(10),feedback:norm(1),mix:control.constant(norm(.5))}),{code:"UNBOUNDED_EFFECT_TAIL"});
  assert.doesNotThrow(() => delayFx({time:ms(10),feedback:norm(1),mix:control.constant(norm(0))}));
});

test("2.23 effect migration preserves static semantics and refuses backdated automation", () => {
  const current = compile([eq([{type:"lowpass",frequency:hz(1000)}]),distortion({kind:"soft",drive:norm(.3)})]).ir;
  const legacy = structuredClone(current) as unknown as Record<string,unknown>;
  legacy.schemaVersion = "2.23";
  const profile = legacy.engineProfile as {dspPrimitiveVersions:Record<string,string>;controlVersions:Record<string,string>};
  Object.assign(profile.dspPrimitiveVersions,{eq:"1",compressor:"2",delayEffect:"1",reverb:"1",distortion:"2",materializationPlayer:"3"});
  profile.controlVersions={tree:"4",evaluator:"4"};
  assert.deepEqual(migrateIr(legacy),current);
  const forged = structuredClone(legacy);
  const effect = Object.values(forged.effects as Record<string,Record<string,unknown>>).find(e => e.type === "distortion")!;
  effect.drive = {kind:"control-v1",control:{}};
  assert.throws(() => migrateIr(forged),{code:"UNSUPPORTED_SCHEMA_VERSION"});
});
