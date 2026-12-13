import assert from "node:assert/strict";
import test from "node:test";
import { bipolar, control, hz, lfo, norm, rand, sec, sine, standalone } from "../packages/sdk/src/index.js";
import { compileProjectIr } from "../packages/sdk/src/ir.js";

const compile = (pan = rand.bipolar().randomStream("orbit")) => compileProjectIr(standalone(sine(hz(220)).pan(pan), {duration: sec(1)}));
test("stochastic constructors reject malformed authored seeds, rates, steps and stream identities", () => {
  for (const seed of [NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => rand.bipolar(seed), {code: "INVALID_SEED"});
  for (const rate of [{unit:"hz",value:0}, {unit:"hz",value:-1}] as const) assert.throws(() => lfo.sampleHold(rate as never), {code: "INVALID_CONTROL"});
  assert.throws(() => rand.walk({rate: hz(1), step: {unit: "norm", value: 2} as never}), {code: "INVALID_CONTROL"});
  assert.throws(() => rand.walk({rate: hz(1), step: norm(0.1), interpolation: "spline" as never}), {code: "INVALID_CONTROL"});
  for (const id of ["", "1bad", "bad id", "x".repeat(129)]) assert.throws(() => rand.bipolar().randomStream(id), {code: "INVALID_ID"});
});
test("control-local seeds determine graph seed consumption and canonical stream identity", () => {
  const inherited = compile(), local = compile(rand.bipolar(17).randomStream("orbit"));
  assert(Object.values(inherited.ir.dspGraphs.main!.nodes).some(n => n.purity === "seeded"));
  assert(Object.values(local.ir.dspGraphs.main!.nodes).every(n => n.purity === "pure"));
  assert.equal(compile().canonicalJson, inherited.canonicalJson);
  assert.notEqual(local.projectHash, inherited.projectHash);
  assert(inherited.canonicalJson.includes('"randomStreamId":"orbit"'));
});
test("stochastic controls retain unit and voice binding checks through composition", () => {
  assert.throws(() => compile(rand.bipolar().scope("voice")), {code: "UNBOUND_VOICE_CONTROL"});
  const walk = rand.walk({rate: hz(2), step: norm(0.2), interpolation: "smooth"}).randomStream("cutoff");
  const frequency = control.map(walk, {input:[bipolar(-1), bipolar(1)], output:[hz(200), hz(800)]});
  const compiled = compileProjectIr(standalone(sine(frequency), {duration: sec(1)}));
  assert(compiled.canonicalJson.includes('"type":"random-walk"'));
  assert(compiled.canonicalJson.includes('"scope":"project"'));
});
