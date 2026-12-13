import assert from "node:assert/strict";
import test from "node:test";
import {
  AudioCodeError, bipolar, control, convolve, dB, freeze, hz, instrument, ms, norm, octaves, pitch, ratio, rel, sample, sec,
  sine, noise, env, standalone,
} from "../packages/sdk/src/index.js";
import { compileProjectIr } from "../packages/sdk/src/ir.js";

test("typed units validate ranges and remain immutable", () => {
  assert.equal(hz(440).plus(octaves(1)).value, 880);
  assert.equal(ms(10).times(2).value, 20);
  assert.equal(dB(-6).plus(dB(3)).value, -3);
  assert.equal(ratio(2).value, 2);
  assert.equal(sec(1, 2).kind, "time-range");
  assert.throws(() => norm(1.01), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE");
  assert.throws(() => bipolar(-1.01), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE");
  assert.throws(() => hz(Number.NaN), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE");
  assert(Object.isFrozen(hz(440)));
});

test("signal transforms are immutable and deterministic signals do not expose randomStream", () => {
  const base = sine(hz(440)).id("base");
  const derived = base.gain(dB(-6));
  assert.equal(base.explicitId, "base");
  assert.equal(derived.explicitId, undefined);
  assert.equal("randomStream" in base, false);
  assert.equal(noise().randomStream("noise-stream")._spec.randomStreamId, "noise-stream");
});

test("signal freeze is lazy, immutable, canonical, and lowers one explicit materialization boundary", () => {
  const source = sine(hz(220)).gain(dB(-9)).id("frozen-source");
  const direct = freeze(source, { duration: ms(125), tail: ms(25) });
  const method = source.freeze({ duration: ms(125), tail: ms(25) });
  assert.equal(direct.structuralHash, method.structuralHash);
  assert.equal(direct.duration.value, 125);
  assert.equal(direct.tail?.value, 25);
  assert.equal("seed" in direct, false, "the unresolved public value must not expose execution facts");
  assert(Object.isFrozen(direct));
  assert.match(direct.explicitId, /^materialization-[0-9a-f]{24}$/);
  assert.equal(direct.id("frozen-tone").structuralHash, direct.structuralHash,
    "an address alias must not move materialization identity");

  const compiled = compileProjectIr(standalone(direct));
  const records = Object.values(compiled.ir.materializations);
  assert.equal(records.length, 1);
  assert.equal(compiled.ir.standalone.sourceKind, "materialization");
  assert.equal(compiled.ir.standalone.durationSeconds, 0.15);
  assert.equal(compiled.ir.standalone.materialization, records[0]!.id);
  assert.equal(records[0]!.durationMs, 125);
  assert.equal(records[0]!.tailMs, 25);
  assert.equal(records[0]!.kind, "signal");
  assert.equal(records[0]!.instrument, null);
  assert.equal(records[0]!.noteHz, null);
  assert.equal(records[0]!.velocity, null);
  assert.equal(records[0]!.structuralHash, direct.structuralHash);
  assert.equal(compiled.ir.dspGraphs.main!.nodes[compiled.ir.dspGraphs.main!.root]!.type,
    "materialization-player");
  assert(compiled.ir.dspGraphs[records[0]!.graph]);
});

test("instrument freeze is lazy, binds note and velocity, and preserves the voice boundary", () => {
  const voice = instrument((context) => sine(context.note).mul(context.gate)).id("frozen-voice");
  const direct = freeze(voice, { note: hz(220), duration: ms(100), velocity: norm(0.5), tail: ms(20) });
  const method = voice.freeze({ note: hz(220), duration: ms(100), velocity: norm(0.5), tail: ms(20) });
  assert.equal(direct.structuralHash, method.structuralHash);
  assert.equal(
    freeze(voice, { note: pitch("A3"), duration: ms(100), velocity: norm(0.5), tail: ms(20) }).structuralHash,
    direct.structuralHash,
  );
  assert.equal(direct.duration.value, 100);
  assert.equal(direct.tail?.value, 20);
  assert.equal("note" in direct, false);
  assert.equal("velocity" in direct, false);
  assert(Object.isFrozen(direct));

  const compiled = compileProjectIr(standalone(direct.id("frozen-note")));
  const record = Object.values(compiled.ir.materializations)[0]!;
  assert.equal(record.kind, "instrument");
  assert.equal(record.instrument, "frozen-voice");
  assert.equal(record.graph, compiled.ir.instruments["frozen-voice"]!.graph);
  assert.equal(record.root, compiled.ir.instruments["frozen-voice"]!.root);
  assert.equal(record.noteHz, 220);
  assert.equal(record.velocity, 0.5);
  assert.equal(compiled.ir.patterns && Object.keys(compiled.ir.patterns).length, 0);
  assert(compiled.ir.dspGraphs[record.graph]);

  const noteIndependent = instrument(() => noise()).id("noise-voice");
  assert.equal(Object.values(compileProjectIr(standalone(freeze(noteIndependent, {
    duration: ms(10), velocity: norm(0), seed: 7,
  }))).ir.materializations)[0]!.noteHz, null);
  const defaulted = Object.values(compileProjectIr(standalone(freeze(noteIndependent, {
    duration: ms(10), seed: 7,
  }))).ir.materializations)[0]!;
  assert.equal(defaulted.velocity, 0.8);
  assert.notEqual(
    freeze(noteIndependent, { duration: ms(10), seed: 7 }).structuralHash,
    freeze(noteIndependent, { note: hz(220), duration: ms(10), seed: 7 }).structuralHash,
  );
});

test("instrument freeze rejects missing or malformed bindings and unknown sources", () => {
  const pitched = instrument((context) => sine(context.note));
  const refuses = (code: string, operation: () => unknown) => assert.throws(
    operation,
    (error: unknown) => error instanceof AudioCodeError && error.code === code,
  );
  refuses("UNBOUND_RELATIVE_CONTROL", () => freeze(pitched, { duration: ms(10) }));
  refuses("INVALID_PITCH", () => freeze(pitched, { note: { unit: "hz", value: 0 } as never, duration: ms(10) }));
  refuses("INVALID_PITCH", () => freeze(pitched, {
    note: { midi: 69, frequency: hz(220) } as never, duration: ms(10),
  }));
  refuses("INVALID_PITCH", () => freeze(pitched, {
    note: { unit: "hz", value: Number.MAX_VALUE } as never, duration: ms(10),
  }));
  refuses("INVALID_UNIT_VALUE", () => freeze(pitched, {
    note: hz(220), duration: ms(10), velocity: { unit: "norm", value: 2 } as never,
  }));
  refuses("UNSUPPORTED_ARCHITECTURE_OPTION", () => freeze(pitched, {
    note: hz(220), duration: ms(10), extra: true,
  } as never));
  refuses("UNSUPPORTED_SOURCE", () => freeze({} as never, { duration: ms(10) }));
});

test("instrument freeze parameter overload validates, canonicalizes, and lowers explicit overrides", () => {
  const voice = instrument((context) => sine(context.note)
    .gain(context.param("level"))
    .mul(context.param("mix")), {
    parameters: [
      { name: "level", default: dB(-12), min: dB(-24), max: dB(0) },
      { name: "mix", default: norm(0.5), min: norm(0), max: norm(1) },
    ] as const,
  }).id("parameterized-voice");
  const options = { note: hz(220), duration: ms(100), tail: ms(20) } as const;
  const first = voice.freeze({ mix: norm(0.75), level: dB(-6) }, options);
  const reordered = voice.freeze({ level: dB(-6), mix: norm(0.75) }, options);
  assert.equal(first.structuralHash, reordered.structuralHash);
  assert.equal(first.id("bound-note").structuralHash, first.structuralHash);

  const record = Object.values(compileProjectIr(standalone(first)).ir.materializations)[0]!;
  assert.deepEqual(record.parameters, {
    kind: "parameter-binding-v1",
    values: { level: dB(-6), mix: norm(0.75) },
  });
  assert.equal(record.kind, "instrument");
  assert.equal(
    voice.freeze({}, options).structuralHash,
    freeze(voice, options).structuralHash,
    "an empty binding must use the existing default-only identity",
  );
  assert.equal(
    voice.freeze({ level: dB(-12), mix: norm(0.5) }, options).structuralHash,
    freeze(voice, options).structuralHash,
    "explicit default values must not create a second template identity",
  );

  const refuses = (code: string, operation: () => unknown) => assert.throws(
    operation,
    (error: unknown) => error instanceof AudioCodeError && error.code === code,
  );
  refuses("UNKNOWN_PARAM", () => voice.freeze({ other: norm(1) }, options));
  refuses("UNIT_MISMATCH", () => voice.freeze({ mix: dB(-3) }, options));
  refuses("INVALID_UNIT_VALUE", () => voice.freeze({ mix: { unit: "norm", value: 2 } }, options));
  refuses("INVALID_PARAMETER", () => voice.freeze({
    mix: { unit: "norm", value: 0.5, extra: true },
  }, options));
  refuses("INVALID_PARAMETER", () => voice.freeze(null as never, options));
  refuses("INVALID_PARAMETER", () => voice.freeze({ mix: control.constant(norm(0.5)) }, options));
});

test("signal freeze rejects malformed, voice-relative, and instrument-only options", () => {
  const source = sine(hz(220));
  const refuses = (code: string, operation: () => unknown) => assert.throws(
    operation,
    (error: unknown) => error instanceof AudioCodeError && error.code === code,
  );
  refuses("INVALID_UNIT_VALUE", () => freeze(source, { duration: ms(0) }));
  refuses("INVALID_UNIT_VALUE", () => freeze(source, { duration: sec(1) as never }));
  refuses("INVALID_UNIT_VALUE", () => freeze(source, { duration: ms(1), tail: ms(-1) as never }));
  refuses("RESOURCE_LIMIT", () => freeze(source, { duration: ms(3_600_000), tail: ms(1) }));
  refuses("INVALID_UNIT_VALUE", () => freeze(source, { duration: ms(1), seed: 0.5 }));
  refuses("UNSUPPORTED_ARCHITECTURE_OPTION", () => freeze(source, {
    duration: ms(1), note: hz(220),
  } as never));
  refuses("UNBOUND_RELATIVE_CONTROL", () => freeze(sine(rel.note), { duration: ms(1) }));
  refuses("INVALID_UNIT_VALUE", () => standalone(freeze(source, { duration: ms(1) }), {
    duration: ms(1),
  }));
});

test("voice controls are distinct from signals", () => {
  const control = env.exp({ from: norm(1), to: norm(0), time: ms(100) });
  assert.equal(control._spec.scope, "voice");
  assert.notEqual(control.constructor, sine(hz(1)).constructor);
});

test("convolution lowers a locked content-addressed impulse with explicit mix", () => {
  const asset = {
    logicalName: "irs/room",
    sourceHash: `sha256:${"1".repeat(64)}`,
    pcmHash: `sha256:${"2".repeat(64)}`,
    channels: 2,
    sampleRate: 48_000,
    frames: 128,
  };
  const compiled = compileProjectIr(
    standalone(convolve(
      sine(hz(220)),
      sample("irs/room").slice(sec(0.001, 0.002)).reverse(),
    ).id("room"), { duration: sec(0.05) }),
    { schemaVersion: "1", samples: { "irs/room": asset } },
  );
  const nodeId = compiled.ir.aliases.room!;
  assert.deepEqual(compiled.ir.dspGraphs.main?.nodes[nodeId]?.parameters, {
    impulse: {
      logicalName: "irs/room",
      transforms: [
        { type: "slice", range: sec(0.001, 0.002) },
        { type: "reverse" },
      ],
    },
    mix: norm(1),
  });
  assert.deepEqual(compiled.ir.assets["irs/room"], asset);
});

test("convolution identity follows locked PCM, and malformed or voice use is refused", () => {
  const locked = (logicalName: string) => ({
    schemaVersion: "1",
    samples: {
      [logicalName]: {
        logicalName,
        sourceHash: `sha256:${"3".repeat(64)}`,
        pcmHash: `sha256:${"4".repeat(64)}`,
        channels: 1,
        sampleRate: 48_000,
        frames: 64,
      },
    },
  });
  const graphHash = (logicalName: string) => {
    const compiled = compileProjectIr(
      standalone(convolve(sine(hz(220)), sample(logicalName)), { duration: sec(0.01) }),
      locked(logicalName),
    );
    const graph = compiled.ir.dspGraphs.main!;
    return graph.nodes[graph.root]!.structuralHash;
  };
  assert.equal(graphHash("irs/a"), graphHash("irs/b"));
  assert.throws(
    () => convolve(sine(hz(220)), sample("irs/a"), { mix: control.constant(norm(0.5)) as never }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
  );
  assert.throws(
    () => convolve(sine(hz(220)), sample("irs/a"), { hidden: true } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_GRAPH",
  );
  for (const malformed of [
    () => convolve(null as never, sample("irs/a")),
    () => convolve(sine(hz(220)), null as never),
    () => convolve(sine(hz(220)), sample("irs/a"), null as never),
    () => convolve(sine(hz(220)), sample("irs/a"), { mix: dB(-6) as never }),
    () => convolve(sine(hz(220)), sample("irs/a"), {
      mix: { unit: "norm", value: 0.5, hidden: true } as never,
    }),
  ]) {
    assert.throws(
      malformed,
      (error: unknown) => error instanceof AudioCodeError,
      "malformed convolution input must remain a structured public-boundary error",
    );
  }
  assert.throws(
    () => compileProjectIr(standalone(convolve(sine(hz(220)), sample("irs/missing")), { duration: sec(0.01) })),
    (error: unknown) => error instanceof AudioCodeError && error.code === "MISSING_SAMPLE",
  );
  assert.throws(
    () => instrument((voice) => convolve(sine(voice.note), sample("irs/a"))).expand(),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
  );
});
