import assert from "node:assert/strict";
import test from "node:test";
import { AudioCodeError, arrange, audioClip, bank, bars, beats, bipolar, bpm, bus, compressor, control, dB, dbfs, dbtp, delayFx, distortion, env, eq, hz, instrument, kick808, limiter, master, ms, norm, notes, project, q, ratio, reverb, s, sample, sec, section, send, sine, standalone, subtractive } from "../packages/sdk/src/index.js";
import { compilerProvenance } from "../packages/sdk/src/compiler-provenance.js";
import { compileProjectIr, PatternCache, type LockfileData } from "../packages/sdk/src/ir.js";
import { meterMap, tempoMap } from "../packages/sdk/src/musical-time.js";
import { rational } from "../packages/sdk/src/rational.js";

const lockfile: LockfileData = Object.freeze({
  schemaVersion: "1",
  samples: Object.freeze({
    "loops/source": Object.freeze({
      logicalName: "loops/source",
      sourceHash: `sha256:${"1".repeat(64)}`,
      pcmHash: `sha256:${"2".repeat(64)}`,
      channels: 2,
      sampleRate: 48_000,
      frames: 96_000,
    }),
  }),
});

const routed = (arrangement: ReturnType<typeof arrange>) => project({
  arrangement,
  master: master({ input: bus({ id: "main", input: arrangement }) }),
});

test("authored bus and master routing lower with stable IDs and static controls", () => {
  const arrangement = arrange(section("verse", {
    length: bars(1),
    layers: [s(kick808().id("kick")).pattern("x ~ ~ ~").id("drums")],
  })).id("song");
  const compiled = compileProjectIr(project({
    arrangement,
    master: master({
      input: bus({ id: "music", input: arrangement, gain: dB(-6), pan: bipolar(0.25) }),
      ceiling: dbtp(-1),
    }).id("output"),
  }));

  assert.equal(compiled.ir.roots.master, "output");
  assert.deepEqual(compiled.ir.buses.music, {
    id: "music",
    inputs: [{ kind: "arrangement", arrangement: "song" }],
    chain: [],
    gainDb: -6,
    pan: 0.25,
    duck: null,
    width: null,
  });
  assert.deepEqual(compiled.ir.masters.output, { id: "output", input: "music", chain: [], ceilingDbtp: -1 });
});

test("a project refuses a master bus routed from a different arrangement", () => {
  const drums = s(kick808().id("kick")).pattern("x ~ ~ ~").id("drums");
  const first = arrange(section("first", { length: bars(1), layers: [drums] }));
  const second = arrange(section("second", { length: bars(1), layers: [drums] }));
  assert.throws(
    () => project({ arrangement: first, master: master({ input: bus({ id: "main", input: second }) }) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNPLACED_BUS_INPUT",
  );
  assert.throws(
    () => bus({ id: "too-hot", input: first, gain: dB(1e308) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE",
  );
});

test("a reusable section lowers to ordered instances with deterministic identities", () => {
  const drums = s(kick808().id("kick")).pattern("x ~ x ~").id("drums");
  const verse = section("verse", { length: bars(2), layers: [drums] });
  const make = () => compileProjectIr(routed(arrange(verse.repeat(2)).id("song")));
  const first = make();
  const second = make();
  assert.equal(first.projectHash, second.projectHash);
  assert.equal(first.ir.schemaVersion, "2.28");
  assert.deepEqual(first.ir.sections.verse?.lengthBeats, { numerator: "8", denominator: "1" });
  assert.equal(first.ir.patterns.drums?.events.length, 2, "the reusable cycle is stored once");
  const items = first.ir.arrangements.song?.items ?? [];
  assert.equal(items.length, 2);
  assert.notEqual(items[0]?.instanceId, items[1]?.instanceId);
  assert.deepEqual(items.map((item) => item.kind === "section" ? item.repeatIndex : -1), [0, 1]);
  assert.deepEqual(first.ir.standalone.arrangement?.durationBeats, { numerator: "16", denominator: "1" });
});

test("rooted submix buses lower explicit bus, playable, and clip edges", () => {
  const drums = s(kick808().id("routed-kick")).pattern("x ~ x ~").id("routed-drums");
  const clip = audioClip(sample("loops/source"), { duration: beats(2) }).id("routed-clip");
  const song = arrange(section("routed-section", { length: bars(1), layers: [drums, clip] })).id("routed-song");
  const drumsBus = bus({ id: "drums-bus", input: drums, gain: dB(-3) });
  const clipBus = bus({ id: "clip-bus", input: clip, pan: bipolar(-0.5) });
  const main = bus({ id: "main", input: [drumsBus, clipBus] });
  const compiled = compileProjectIr(project({ arrangement: song, master: master({ input: main }) }), lockfile);

  assert.deepEqual(compiled.ir.buses["drums-bus"], {
    id: "drums-bus", inputs: [{ kind: "playable", patterns: ["routed-drums"] }], chain: [], gainDb: -3, pan: 0, duck: null, width: null,
  });
  assert.deepEqual(compiled.ir.buses["clip-bus"], {
    id: "clip-bus", inputs: [{ kind: "clip", clip: "routed-clip" }], chain: [], gainDb: 0, pan: -0.5, duck: null, width: null,
  });
  assert.deepEqual(compiled.ir.buses.main, {
    id: "main", inputs: [{ kind: "bus", bus: "drums-bus" }, { kind: "bus", bus: "clip-bus" }], chain: [], gainDb: 0, pan: 0, duck: null, width: null,
  });
});

test("ordered EQ chains lower to canonical effects on submixes and master", () => {
  const kick = s(kick808().id("eq-kick")).pattern("x ~ x ~").id("eq-kick-part");
  const hats = s(kick808().id("eq-hat")).pattern("~ x ~ x").id("eq-hat-part");
  const song = arrange(section("eq-section", { length: bars(1), layers: [kick, hats] })).id("eq-song");
  const highpass = eq([{ type: "highpass", frequency: hz(30) }]).id("cleanup");
  const presence = eq([{ type: "peak", frequency: hz(2_500), gain: dB(3), q: q(1.2) }]).id("presence");
  const air = eq([{ type: "high-shelf", frequency: hz(8_000), gain: dB(-2) }]);
  const main = bus({
    id: "eq-main",
    input: [
      bus({ id: "eq-drums", input: kick, chain: [highpass, presence] }),
      bus({ id: "eq-hats", input: hats, chain: [air] }),
    ],
  });
  const compiled = compileProjectIr(project({
    arrangement: song,
    master: master({ input: main, chain: [presence, highpass] }).id("eq-master"),
  }));

  assert.deepEqual(compiled.ir.buses["eq-drums"]?.chain, ["cleanup", "presence"]);
  assert.deepEqual(compiled.ir.buses["eq-hats"]?.chain, [air.expand().rootNode]);
  assert.deepEqual(compiled.ir.masters["eq-master"]?.chain, ["presence", "cleanup"]);
  assert.equal(Object.keys(compiled.ir.effects).length, 3);
  const cleanupRecord = compiled.ir.effects.cleanup;
  assert.equal(cleanupRecord?.type, "eq");
  assert.deepEqual(cleanupRecord?.type === "eq" ? cleanupRecord.bands[0] : undefined, {
    type: "highpass",
    frequency: hz(30),
    q: q(Math.SQRT1_2),
  });
  assert(Object.isFrozen(highpass) && Object.isFrozen(highpass.expand().nodes.cleanup?.parameters.bands));
  assert.equal(highpass.expand().rootNode, "cleanup");
});

test("EQ rejects malformed shapes and units at the public boundary", () => {
  assert.throws(
    () => eq([{ type: "peak", frequency: hz(1_000), gain: dB(3) } as never]),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_EFFECT",
  );
  assert.throws(
    () => eq([{ type: "lowpass", frequency: hz(0) }]),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE",
  );
  assert.throws(
    () => eq([{ type: "high-shelf", frequency: hz(4_000), gain: dB(2), q: q(1) } as never]),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_EFFECT",
  );
});

test("compressors lower static lookahead and interleave with EQ in ordered chains", () => {
  const drums = s(kick808().id("compressor-kick")).pattern("x ~ x ~").id("compressor-drums");
  const song = arrange(section("compressor-section", { length: bars(1), layers: [drums] })).id("compressor-song");
  const cleanup = eq([{ type: "highpass", frequency: hz(25) }]).id("compressor-cleanup");
  const dynamics = compressor({
    threshold: dbfs(-18),
    ratio: ratio(4),
    attack: ms(12),
    release: ms(90),
    lookahead: ms(12.5),
  }).id("drum-compressor");
  const compiled = compileProjectIr(project({
    arrangement: song,
    master: master({
      input: bus({ id: "compressor-main", input: song, chain: [cleanup, dynamics] }),
      chain: [dynamics, cleanup],
    }).id("compressor-master"),
  }));

  assert.deepEqual(compiled.ir.buses["compressor-main"]?.chain, ["compressor-cleanup", "drum-compressor"]);
  assert.deepEqual(compiled.ir.masters["compressor-master"]?.chain, ["drum-compressor", "compressor-cleanup"]);
  assert.deepEqual(compiled.ir.effects["drum-compressor"], {
    id: "drum-compressor",
    type: "compressor",
    threshold: dbfs(-18),
    ratio: ratio(4),
    attack: ms(12),
    release: ms(90),
    knee: dB(0),
    makeup: dB(0),
    detector: "rms",
    lookahead: ms(12.5),
    structuralHash: compiled.ir.effects["drum-compressor"]?.structuralHash,
  });
  assert(Object.isFrozen(dynamics) && Object.isFrozen(dynamics.expand().nodes["drum-compressor"]?.parameters));
});

test("compressor rejects invalid contextual bounds, shapes, and dynamic lookahead", () => {
  const base = { threshold: dbfs(-18), ratio: ratio(2), attack: ms(10), release: ms(100) };
  for (const options of [
    { ...base, ratio: ratio(0.5) },
    { ...base, attack: ms(-1) },
    { ...base, release: ms(-1) },
    { ...base, knee: dB(-1) },
    { ...base, lookahead: ms(-1) },
    { ...base, lookahead: ms(60_001) },
    { ...base, lookahead: sec(1) as never },
  ]) {
    assert.throws(
      () => compressor(options),
      (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE",
    );
  }
  assert.throws(
    () => compressor({ ...base, lookahead: control.constant(ms(1)) as never }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
  );
  assert.throws(
    () => compressor({ ...base, detector: "average" } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_EFFECT",
  );
  assert.throws(
    () => compressor({ ...base, hidden: true } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_EFFECT",
  );
});

test("true-peak limiters lower explicit defaults in ordered bus and master chains", () => {
  const drums = s(kick808().id("limiter-kick")).pattern("x ~ x ~").id("limiter-drums");
  const song = arrange(section("limiter-section", { length: bars(1), layers: [drums] })).id("limiter-song");
  const ceiling = limiter({ ceiling: dbtp(-1), release: ms(80) }).id("output-limiter");
  const compiled = compileProjectIr(project({
    arrangement: song,
    master: master({
      input: bus({ id: "limiter-main", input: song, chain: [ceiling] }),
      chain: [ceiling],
    }),
  }));
  assert.deepEqual(compiled.ir.effects["output-limiter"], {
    id: "output-limiter",
    type: "limiter",
    ceiling: dbtp(-1),
    release: ms(80),
    lookahead: ms(0),
    structuralHash: compiled.ir.effects["output-limiter"]?.structuralHash,
  });
  assert.deepEqual(compiled.ir.buses["limiter-main"]?.chain, ["output-limiter"]);
  assert.deepEqual(compiled.ir.masters.master?.chain, ["output-limiter"]);
  assert(Object.isFrozen(ceiling) && Object.isFrozen(ceiling.expand().nodes["output-limiter"]?.parameters));
});

test("limiter rejects malformed units, bounds, unknown fields, and dynamic controls", () => {
  for (const options of [
    { ceiling: dB(-1) as never, release: ms(80) },
    { ceiling: dbtp(-1), release: sec(1) as never },
    { ceiling: dbtp(-1), release: ms(-1) },
    { ceiling: dbtp(-1), release: ms(80), lookahead: ms(-1) },
    { ceiling: dbtp(-1), release: ms(80), lookahead: ms(60_001) },
    { ceiling: dbtp(1e6), release: ms(80) },
  ]) {
    assert.throws(
      () => limiter(options),
      (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE",
    );
  }
  for (const options of [
    { ceiling: control.constant(dbtp(-1)) as never, release: ms(80) },
    { ceiling: dbtp(-1), release: control.constant(ms(80)) as never },
    { ceiling: dbtp(-1), release: ms(80), lookahead: control.constant(ms(2)) as never },
  ]) {
    assert.throws(
      () => limiter(options),
      (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
    );
  }
  assert.throws(
    () => limiter({ ceiling: dbtp(-1), release: ms(80), hidden: true } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_EFFECT",
  );
});

test("delay effects lower explicit defaults and finite-tail semantics in ordered chains", () => {
  const drums = s(kick808().id("delay-fx-kick")).pattern("x ~ x ~").id("delay-fx-drums");
  const song = arrange(section("delay-fx-section", { length: bars(1), layers: [drums] })).id("delay-fx-song");
  const echo = delayFx({ time: beats(0.5), feedback: norm(0.4), mix: norm(0.25) }).id("tempo-echo");
  const compiled = compileProjectIr(project({
    arrangement: song,
    master: master({
      input: bus({ id: "delay-fx-main", input: song, chain: [echo] }),
      chain: [echo],
    }),
  }));
  assert.deepEqual(compiled.ir.effects["tempo-echo"], {
    id: "tempo-echo",
    type: "delay",
    time: beats(0.5),
    feedback: norm(0.4),
    damping: norm(0),
    stereo: "mono",
    mix: norm(0.25),
    maxTail: null,
    structuralHash: compiled.ir.effects["tempo-echo"]?.structuralHash,
  });
  assert.deepEqual(compiled.ir.buses["delay-fx-main"]?.chain, ["tempo-echo"]);
  assert.deepEqual(compiled.ir.masters.master?.chain, ["tempo-echo"]);
  assert(Object.isFrozen(echo) && Object.isFrozen(echo.expand().nodes["tempo-echo"]?.parameters));
  assert.doesNotThrow(() => delayFx({
    time: ms(100), feedback: norm(1), mix: norm(1), maxTail: ms(500), stereo: "ping-pong",
  }));
});

test("delay effects reject invalid shapes, units, unsupported dynamics, and unbounded feedback", () => {
  assert.throws(
    () => delayFx({ time: sec(1) as never, feedback: norm(0.5), mix: norm(0.5) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNIT_MISMATCH",
  );
  // SV-6a admits delay time and feedback controls; damping/tail remain static.
  assert.doesNotThrow(() => delayFx({ time: control.constant(ms(100)), feedback: norm(0.5), mix: norm(0.5) }));
  assert.doesNotThrow(() => delayFx({ time: ms(100), feedback: control.constant(norm(0.5)), mix: norm(0.5) }));
  for (const options of [
    { time: ms(0), feedback: norm(0.5), mix: norm(0.5) },
    { time: ms(100), feedback: dB(-3) as never, mix: norm(0.5) },
    { time: ms(100), feedback: norm(0.5), damping: dB(-3) as never, mix: norm(0.5) },
    { time: ms(100), feedback: norm(0.5), mix: dB(-3) as never },
    { time: ms(100), feedback: norm(0.5), mix: norm(0.5), maxTail: ms(0) },
    { time: ms(100), feedback: norm(0.5), mix: norm(0.5), maxTail: ms(3_600_001) },
  ]) {
    assert.throws(
      () => delayFx(options),
      (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE",
    );
  }
  for (const options of [
    { time: ms(100), feedback: norm(0.5), damping: control.constant(norm(0.5)) as never, mix: norm(0.5) },
    { time: ms(100), feedback: norm(0.5), mix: norm(0.5), maxTail: control.constant(ms(500)) as never },
  ]) {
    assert.throws(
      () => delayFx(options),
      (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
    );
  }
  assert.throws(
    () => delayFx({ time: ms(100), feedback: norm(1), mix: norm(0.5) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNBOUNDED_EFFECT_TAIL",
  );
  assert.throws(
    () => delayFx({ time: ms(100), feedback: norm(0.5), mix: norm(0.5), stereo: "wide" } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_EFFECT",
  );
  assert.throws(
    () => delayFx({ time: ms(100), feedback: norm(0.5), mix: norm(0.5), hidden: true } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_EFFECT",
  );
});

test("reverb lowers explicit defaults and finite-tail semantics in ordered chains", () => {
  const drums = s(kick808().id("reverb-kick")).pattern("x ~ x ~").id("reverb-drums");
  const song = arrange(section("reverb-section", { length: bars(1), layers: [drums] })).id("reverb-song");
  const room = reverb({
    size: norm(0.6),
    decay: ms(1_200),
    damping: norm(0.35),
    mix: norm(0.4),
  }).id("room");
  const compiled = compileProjectIr(project({
    arrangement: song,
    master: master({
      input: bus({ id: "reverb-main", input: song, chain: [room] }),
      chain: [room],
    }),
  }));
  assert.deepEqual(compiled.ir.effects.room, {
    id: "room",
    type: "reverb",
    size: norm(0.6),
    decay: ms(1_200),
    damping: norm(0.35),
    predelay: ms(0),
    mix: norm(0.4),
    maxTail: null,
    structuralHash: compiled.ir.effects.room?.structuralHash,
  });
  assert.deepEqual(compiled.ir.buses["reverb-main"]?.chain, ["room"]);
  assert.deepEqual(compiled.ir.masters.master?.chain, ["room"]);
  assert(Object.isFrozen(room) && Object.isFrozen(room.expand().nodes.room?.parameters));
  assert.doesNotThrow(() => reverb({
    size: norm(1), decay: ms(4_000), damping: norm(0), predelay: ms(25), mix: norm(1), maxTail: ms(500),
  }));
});

test("reverb rejects malformed units, bounds, unknown fields, and unsupported dynamic controls", () => {
  // SV-6b admits size and decay controls; damping/predelay/tail remain static.
  assert.doesNotThrow(() => reverb({ size: control.constant(norm(0.5)), decay: ms(1_000), damping: norm(0.5), mix: norm(0.5) }));
  assert.doesNotThrow(() => reverb({ size: norm(0.5), decay: control.constant(ms(1_000)), damping: norm(0.5), mix: norm(0.5) }));
  for (const options of [
    { size: dB(-3) as never, decay: ms(1_000), damping: norm(0.5), mix: norm(0.5) },
    { size: norm(0.5), decay: ms(0), damping: norm(0.5), mix: norm(0.5) },
    { size: norm(0.5), decay: sec(1) as never, damping: norm(0.5), mix: norm(0.5) },
    { size: norm(0.5), decay: ms(1_800_001), damping: norm(0.5), mix: norm(0.5) },
    { size: norm(0.5), decay: ms(1_000), damping: dB(-3) as never, mix: norm(0.5) },
    { size: norm(0.5), decay: ms(1_000), damping: norm(0.5), predelay: ms(-1), mix: norm(0.5) },
    { size: norm(0.5), decay: ms(1_000), damping: norm(0.5), predelay: ms(60_001), mix: norm(0.5) },
    { size: norm(0.5), decay: ms(1_000), damping: norm(0.5), mix: dB(-3) as never },
    { size: norm(0.5), decay: ms(1_000), damping: norm(0.5), mix: norm(0.5), maxTail: ms(0) },
    { size: norm(0.5), decay: ms(1_000), damping: norm(0.5), mix: norm(0.5), maxTail: ms(3_600_001) },
  ]) {
    assert.throws(
      () => reverb(options),
      (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE",
    );
  }
  for (const options of [
    { size: norm(0.5), decay: ms(1_000), damping: control.constant(norm(0.5)) as never, mix: norm(0.5) },
    { size: norm(0.5), decay: ms(1_000), damping: norm(0.5), predelay: control.constant(ms(10)) as never, mix: norm(0.5) },
    { size: norm(0.5), decay: ms(1_000), damping: norm(0.5), mix: norm(0.5), maxTail: control.constant(ms(500)) as never },
  ]) {
    assert.throws(
      () => reverb(options),
      (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
    );
  }
  assert.throws(
    () => reverb({ size: norm(0.5), decay: ms(1_000), damping: norm(0.5), mix: norm(0.5), hidden: true } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_EFFECT",
  );
});

test("distortion lowers explicit mix and every authored kind in ordered chains", () => {
  const drums = s(kick808().id("distortion-kick")).pattern("x ~ x ~").id("distortion-drums");
  const song = arrange(section("distortion-section", { length: bars(1), layers: [drums] })).id("distortion-song");
  const drive = distortion({ drive: norm(0.7), kind: "tube" }).id("tube-drive");
  const compiled = compileProjectIr(project({
    arrangement: song,
    master: master({ input: bus({ id: "distortion-main", input: song, chain: [drive] }) }),
  }));
  assert.deepEqual(compiled.ir.effects["tube-drive"], {
    id: "tube-drive",
    type: "distortion",
    drive: norm(0.7),
    kind: "tube",
    mix: norm(1),
    structuralHash: compiled.ir.effects["tube-drive"]?.structuralHash,
  });
  assert.deepEqual(compiled.ir.buses["distortion-main"]?.chain, ["tube-drive"]);
  assert(Object.isFrozen(drive) && Object.isFrozen(drive.expand().nodes["tube-drive"]?.parameters));
  for (const kind of ["soft", "tape", "tube", "transistor", "fold"] as const) {
    assert.doesNotThrow(() => distortion({ drive: norm(0.5), kind, mix: norm(0.25) }));
  }
});

test("distortion rejects malformed values, unknown kinds, and dynamic controls", () => {
  for (const options of [
    { drive: dB(-3) as never, kind: "soft" as const },
    { drive: norm(0.5), kind: "soft" as const, mix: dB(-3) as never },
  ]) {
    assert.throws(
      () => distortion(options),
      (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE",
    );
  }
  assert.doesNotThrow(() => distortion({drive:control.constant(norm(0.5)),kind:"soft",mix:control.constant(norm(0.5))}));
  assert.throws(
    () => distortion({ drive: norm(0.5), kind: "diode" } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_EFFECT",
  );
  assert.throws(
    () => distortion({ drive: norm(0.5), kind: "soft", hidden: true } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_EFFECT",
  );
});

test("send returns lower explicit pre/post-fader taps without duplicating dry coverage", () => {
  const drums = s(kick808().id("send-kick")).pattern("x ~ x ~").id("send-drums");
  const song = arrange(section("send-section", { length: bars(1), layers: [drums] })).id("send-song");
  const dry = bus({ id: "send-dry", input: drums, gain: dB(-12) });
  const parallel = send({
    id: "parallel",
    source: dry,
    level: dB(-6),
    preFader: true,
    chain: [eq([{ type: "highpass", frequency: hz(30) }]).id("send-cleanup")],
    gain: dB(-3),
    pan: bipolar(-0.25),
  });
  const compiled = compileProjectIr(project({
    arrangement: song,
    master: master({ input: bus({ id: "send-main", input: [dry, parallel] }) }),
  }));

  assert.deepEqual(compiled.ir.buses.parallel, {
    id: "parallel",
    inputs: [{ kind: "send", source: "send-dry", levelDb: -6, preFader: true }],
    chain: ["send-cleanup"],
    gainDb: -3,
    pan: -0.25,
    duck: null,
    width: null,
  });
  assert.deepEqual(send({ id: "default-send", source: dry, level: dB(0), chain: [] }).id("renamed-send").inputs, [dry]);
  const defaultDry = dry.id("default-dry");
  assert.deepEqual(compileProjectIr(project({
    arrangement: song,
    master: master({ input: bus({
      id: "default-main",
      input: [defaultDry, send({ id: "default-send", source: defaultDry, level: dB(0), chain: [] })],
    }) }),
  })).ir.buses["default-send"]?.inputs[0], { kind: "send", source: "default-dry", levelDb: 0, preFader: false });
});

test("send rejects malformed values and cyclic wet-return topology", () => {
  const drums = s(kick808().id("send-invalid-kick")).pattern("x").id("send-invalid-drums");
  const song = arrange(section("send-invalid-section", { length: bars(1), layers: [drums] }));
  const dry = bus({ id: "send-invalid-dry", input: drums });
  for (const make of [
    () => send({ id: "bad-source", source: song as never, level: dB(0), chain: [] }),
    () => send({ id: "bad-level", source: dry, level: dB(1e308), chain: [] }),
    () => send({ id: "bad-flag", source: dry, level: dB(0), preFader: "yes" as never, chain: [] }),
    () => send({ id: "bad-chain", source: dry, level: dB(0), chain: {} as never }),
    () => send({ id: "unknown", source: dry, level: dB(0), chain: [], hidden: true } as never),
  ]) {
    assert.throws(make, (error: unknown) => error instanceof AudioCodeError);
  }

  const provisionalMain = bus({ id: "cyclic-main", input: dry });
  const wet = send({ id: "cyclic-return", source: provisionalMain, level: dB(-6), chain: [] });
  assert.throws(
    () => project({ arrangement: song, master: master({ input: bus({ id: "cyclic-main", input: [dry, wet] }) }) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ROUTE_CYCLE",
  );

  // Construction has no registry side effect: an unused return is not part of
  // the project and therefore cannot alter or invalidate the dry graph.
  send({ id: "unused-return", source: dry, level: dB(-12), chain: [] });
  const compiled = compileProjectIr(project({ arrangement: song, master: master({ input: dry }) }));
  assert.equal(compiled.ir.buses["unused-return"], undefined);
});

test("Bus.duck lowers one explicit detector dependency with canonical defaults", () => {
  const drums = s(kick808().id("duck-kick")).pattern("x ~ x ~").id("duck-drums");
  const bass = s(kick808().id("duck-bass-voice")).pattern("x x x x").id("duck-bass");
  const song = arrange(section("duck-section", { length: bars(1), layers: [drums, bass] })).id("duck-song");
  const drumsBus = bus({ id: "duck-drums-bus", input: drums });
  const bassBus = bus({ id: "duck-bass-bus", input: bass, gain: dB(-2), pan: bipolar(0.1) });
  const pumped = bassBus.duck(drumsBus, { amount: dB(-6), band: hz(30, 180) });
  const compiled = compileProjectIr(project({
    arrangement: song,
    master: master({ input: bus({ id: "duck-main", input: [drumsBus, pumped] }) }),
  }));

  assert(Object.isFrozen(pumped));
  assert.equal(pumped.explicitId, bassBus.explicitId);
  assert.equal(pumped.inputs[0], bass);
  assert.equal(pumped.gainDb, bassBus.gainDb);
  assert.equal(pumped.panPosition, bassBus.panPosition);
  assert.deepEqual(compiled.ir.buses["duck-bass-bus"]?.duck, {
    source: { kind: "bus", bus: "duck-drums-bus" },
    amountDb: -6,
    attackMs: 5,
    releaseMs: 100,
    holdMs: 0,
    detector: "rms",
    band: { lowHz: 30, highHz: 180 },
  });
});

test("Bus.duck distinguishes placed trigger taps from detector-only ghost triggers", () => {
  const placed = s(kick808({ decay: ms(40) }).id("placed-detector-voice"))
    .pattern("x ~")
    .id("placed-detector");
  const ghost = s(subtractive({
    oscillators: [{ wave: "sine" }],
    ampEnvelope: env.adsr({ attack: ms(1), decay: ms(10), sustain: norm(1), release: ms(250) }),
  }).id("ghost-detector-voice"))
    .pattern("x ~ ~ ~")
    .id("ghost-detector");
  const program = s(kick808().id("ghost-program-voice")).pattern("x x").id("ghost-program");
  const song = arrange(section("ghost-section", { length: bars(1), layers: [placed, program] })).id("ghost-song");
  const placedBus = bus({ id: "placed-detector-bus", input: placed });
  const programBus = bus({ id: "ghost-program-bus", input: program });
  assert.throws(
    () => project({
      arrangement: song,
      master: master({ input: programBus.duck(ghost, { amount: dB(-6) }) }),
    }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNROUTED_ARRANGEMENT_LAYER",
    "a ghost detector must not satisfy coverage for an unrelated arranged layer",
  );

  const placedProject = compileProjectIr(project({
    arrangement: song,
    master: master({ input: bus({ id: "placed-main", input: [placedBus, programBus.duck(placed, { amount: dB(-4) })] }) }),
  }));
  assert.deepEqual(placedProject.ir.buses["ghost-program-bus"]?.duck?.source, {
    kind: "placed-pattern",
    patterns: ["placed-detector"],
  });

  const ghostProject = compileProjectIr(project({
    arrangement: song,
    master: master({ input: bus({ id: "ghost-main", input: [placedBus, programBus.duck(ghost, { amount: dB(-6) })] }) }),
  }));
  assert.deepEqual(ghostProject.ir.buses["ghost-program-bus"]?.duck?.source, {
    kind: "ghost-pattern",
    sources: [{
      pattern: "ghost-detector",
      instrument: "ghost-detector-voice",
      gainDb: 0,
      durationBeats: { numerator: "4", denominator: "1" },
      cycleBeats: { numerator: "4", denominator: "1" },
    }],
  });
  assert.equal(ghostProject.ir.patterns["ghost-detector"]?.kind, "trigger-pattern");
  assert(ghostProject.ir.instruments["ghost-detector-voice"]);
  assert.equal(ghostProject.ir.standalone.arrangement?.tailSeconds, 0.25);
});

test("Bus.duck rejects malformed options, repeated detectors, and detector cycles", () => {
  const drums = s(kick808().id("duck-invalid-kick")).pattern("x ~").id("duck-invalid-drums");
  const bass = s(kick808().id("duck-invalid-bass-voice")).pattern("x x").id("duck-invalid-bass");
  const song = arrange(section("duck-invalid-section", { length: bars(1), layers: [drums, bass] }));
  const drumsBus = bus({ id: "duck-invalid-drums-bus", input: drums });
  const bassBus = bus({ id: "duck-invalid-bass-bus", input: bass });
  for (const options of [
    { amount: dB(1) },
    { amount: dB(-6), attack: ms(-1) },
    { amount: dB(-6), release: ms(-1) },
    { amount: dB(-6), hold: ms(-1) },
    { amount: dB(-6), detector: "average" },
    { amount: dB(-6), hidden: true },
  ]) {
    assert.throws(
      () => bassBus.duck(drumsBus, options as never),
      (error: unknown) => error instanceof AudioCodeError,
    );
  }
  assert.throws(
    () => bassBus.duck(song as never, { amount: dB(-6) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SOURCE",
  );
  const noteDetector = notes(["C4"], { duration: beats(1) })
    .sound(kick808().id("duck-note-detector"));
  assert.throws(
    () => bassBus.duck(noteDetector as never, { amount: dB(-6) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SOURCE",
  );
  const once = bassBus.duck(drumsBus, { amount: dB(-6) });
  assert.throws(
    () => once.duck(drumsBus, { amount: dB(-3) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ROUTE",
  );

  const provisionalMain = bus({ id: "duck-cyclic-main", input: [drumsBus, bassBus] });
  const cyclicBass = bassBus.duck(provisionalMain, { amount: dB(-6) });
  assert.throws(
    () => project({
      arrangement: song,
      master: master({ input: bus({ id: "duck-cyclic-main", input: [drumsBus, cyclicBass] }) }),
    }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ROUTE_CYCLE",
  );
});

test("Bus.width lowers static imaging and preserves immutable bus metadata", () => {
  const detector = s(kick808().id("width-detector-voice")).pattern("x ~").id("width-detector");
  const program = s(kick808().id("width-program-voice")).pattern("~ x").id("width-program");
  const song = arrange(section("width-section", { length: bars(1), layers: [detector, program] })).id("width-song");
  const detectorBus = bus({ id: "width-detector-bus", input: detector });
  const cleanup = eq([{ type: "highpass", frequency: hz(30) }]).id("width-cleanup");
  const original = bus({
    id: "width-program-bus",
    input: program,
    gain: dB(-3),
    pan: bipolar(0.25),
    chain: [cleanup],
  }).duck(detectorBus, { amount: dB(-4) });
  const narrowed = original.width(norm(0.5), { monoBelow: hz(180) });
  const renamed = narrowed.id("width-renamed-program");

  assert(Object.isFrozen(narrowed));
  assert.equal(narrowed.inputs[0], original.inputs[0]);
  assert.equal(narrowed.gainDb, original.gainDb);
  assert.equal(narrowed.panPosition, original.panPosition);
  assert.equal(narrowed.chain[0], original.chain[0]);
  const compiled = compileProjectIr(project({
    arrangement: song,
    master: master({ input: bus({ id: "width-main", input: [detectorBus, renamed] }) }),
  }));
  assert.deepEqual(compiled.ir.buses["width-renamed-program"]?.width, {
    amount: 0.5,
    monoBelowHz: 180,
  });
  assert.equal(compiled.ir.buses["width-renamed-program"]?.duck?.amountDb, -4);
  assert.deepEqual(compiled.ir.buses["width-program-bus"], undefined);

  const dry = bus({ id: "width-send-dry", input: program });
  const wet = send({ id: "width-send-return", source: dry, level: dB(-9), chain: [] })
    .width(norm(0.75));
  const sendProject = compileProjectIr(project({
    arrangement: song,
    master: master({ input: bus({ id: "width-send-main", input: [detectorBus, dry, wet] }) }),
  }));
  assert.deepEqual(sendProject.ir.buses["width-send-return"]?.inputs, [{
    kind: "send", source: "width-send-dry", levelDb: -9, preFader: false,
  }]);
  assert.deepEqual(sendProject.ir.buses["width-send-return"]?.width, {
    amount: 0.75,
    monoBelowHz: null,
  });
});

test("Bus.width rejects malformed values, unknown options, voice controls, dynamic crossovers, and repetition", () => {
  const tone = s(kick808().id("width-invalid-voice")).pattern("x").id("width-invalid-tone");
  const source = bus({ id: "width-invalid-bus", input: tone });
  for (const invoke of [
    () => source.width({ unit: "norm", value: Number.NaN } as never),
    () => source.width({ unit: "norm", value: -0.1 } as never),
    () => source.width(norm(0.5), null as never),
    () => source.width(norm(0.5), { hidden: true } as never),
    () => source.width(norm(0.5), { monoBelow: { unit: "hz", value: 0 } as never }),
  ]) {
    assert.throws(invoke, (error: unknown) => error instanceof AudioCodeError);
  }
  assert.throws(
    () => source.width(control.constant(norm(0.5)).scope("voice")),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNBOUND_VOICE_CONTROL",
  );
  assert.throws(
    () => source.width(norm(0.5), { monoBelow: control.constant(hz(100)) as never }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
  );
  assert.throws(
    () => source.width(norm(0.5)).width(norm(0.25)),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ROUTE",
  );
});

test("authored routing rejects unplaced, missing, and duplicate layer coverage", () => {
  const drums = s(kick808().id("coverage-kick")).pattern("x ~ x ~").id("coverage-drums");
  const clip = audioClip(sample("loops/source"), { duration: beats(2) }).id("coverage-clip");
  const song = arrange(section("coverage-section", { length: bars(1), layers: [drums, clip] }));
  const unplaced = s(kick808().id("other-kick")).pattern("x").id("other-drums");
  assert.throws(
    () => project({ arrangement: song, master: master({ input: bus({ id: "main", input: unplaced }) }) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNPLACED_BUS_INPUT",
  );
  assert.throws(
    () => project({ arrangement: song, master: master({ input: bus({ id: "main", input: drums }) }) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNROUTED_ARRANGEMENT_LAYER",
  );
  assert.throws(
    () => project({ arrangement: song, master: master({ input: bus({ id: "main", input: [song, drums] }) }) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "DOUBLE_ROUTED_ARRANGEMENT_LAYER",
  );
});

test("section cycles stay attached to the pattern when layers share an instrument", () => {
  const kick = kick808().id("shared-kick");
  const short = s(kick).pattern("x ~").cycle(beats(2)).id("short");
  const long = s(kick).pattern("x ~").cycle(beats(4)).id("long");
  const compiled = compileProjectIr(routed(arrange(
    section("shared", { length: bars(2), layers: [short, long] }),
  )));
  const sources = compiled.ir.sections.shared!.sources;
  assert.deepEqual(sources.map((source) => [source.pattern, source.cycleBeats]), [
    ["long", { numerator: "4", denominator: "1" }],
    ["short", { numerator: "2", denominator: "1" }],
  ]);
});

test("a repeat variation lowers as one whole-section replacement", () => {
  const base = s(kick808().id("kick")).pattern("x ~ ~ ~").id("base-drums");
  const fill = s(kick808().id("kick")).pattern("x x x x").gain(dB(-3)).id("fill-drums");
  const verse = section("verse", { length: bars(1), layers: [base] });
  const compiled = compileProjectIr(routed(arrange(verse.repeat(2, {
    variations: [
      (value) => value,
      (value) => value.withLayer(fill).withoutLayer("base-drums"),
    ],
  })).id("song")));
  const items = compiled.ir.arrangements.song?.items ?? [];
  assert.equal(Object.keys(compiled.ir.sections).length, 2);
  assert.deepEqual(items[0]?.kind === "section" ? items[0].localOverrides : [], []);
  assert.equal(items[1]?.kind, "section");
  if (items[1]?.kind === "section") {
    assert.equal(items[1].section, "verse");
    assert.equal(items[1].localOverrides.length, 1);
    assert.match(items[1].localOverrides[0]!.replacementSection, /^section-/);
  }
});

test("finite clips lower their source transforms and coordinate scope", () => {
  const base = audioClip(sample("loops/source"), {
    sourceRange: sec(0.1, 0.8),
    start: beats(1),
    duration: beats(3),
    gain: dB(-6),
  }).fade({ in: ms(5), out: ms(10) }).id("section-audio");
  const direct = audioClip(sample("loops/source"), {
    start: beats(7),
    duration: beats(2),
  }).id("direct-audio");
  const compiled = compileProjectIr(routed(arrange(
    section("verse", { length: bars(1), layers: [base] }),
    direct,
  ).id("song")), lockfile);

  assert.deepEqual(compiled.ir.sections.verse?.clips, ["section-audio"]);
  assert.deepEqual(
    { sourceKind: compiled.ir.clips["section-audio"]?.sourceKind, materialization: compiled.ir.clips["section-audio"]?.materialization },
    { sourceKind: "buffer", materialization: null },
  );
  assert.equal(compiled.ir.clips["section-audio"]?.coordinateScope, "section");
  assert.equal(compiled.ir.clips["direct-audio"]?.coordinateScope, "arrangement");
  assert.deepEqual(compiled.ir.standalone.arrangement?.durationBeats, { numerator: "9", denominator: "1" });
  assert.deepEqual(compiled.ir.arrangements.song?.items.map((item) => item.kind), ["section", "clip"]);
  const sectionGraph = compiled.ir.dspGraphs[compiled.ir.clips["section-audio"]!.graph]!;
  assert.equal(Object.values(sectionGraph.nodes).some((node) => node.type === "sample-player"), true);
  assert.deepEqual(
    Object.values(sectionGraph.nodes).find((node) => node.type === "sample-player")?.parameters.transforms,
    [],
  );
  assert.deepEqual(compiled.ir.clips["section-audio"]?.adaptation, {
    sourceRangeMs:[100,800], reverse:false, rate:1, stretch:false, transpose:0, quality:"final", fadeInMs:5, fadeOutMs:10,
  });
});

test("materialization clips lower one shared frozen dependency into ordinary timeline placement", () => {
  const frozen = sine(hz(220)).freeze({ duration: ms(80), tail: ms(20) }).id("frozen-source");
  const sectionClip = audioClip(frozen, { duration: beats(1), gain: dB(-6) }).id("frozen-section");
  const directClip = audioClip(frozen, { start: beats(2), duration: beats(1) }).id("frozen-direct");
  const compiled = compileProjectIr(routed(arrange(
    section("frozen-verse", { length: beats(1), layers: [sectionClip] }),
    directClip,
  ).id("frozen-song")));
  assert.equal(Object.keys(compiled.ir.materializations).length, 1);
  const materialization = Object.values(compiled.ir.materializations)[0]!;
  assert.equal(materialization.kind, "signal");
  assert.equal(materialization.parameters, null);
  for (const id of ["frozen-section", "frozen-direct"]) {
    const clip = compiled.ir.clips[id]!;
    assert.deepEqual(
      { sourceKind: clip.sourceKind, asset: clip.asset, materialization: clip.materialization },
      { sourceKind: "materialization", asset: null, materialization: materialization.id },
    );
    const graph = compiled.ir.dspGraphs[clip.graph]!;
    assert.equal(Object.values(graph.nodes).filter((node) => node.type === "materialization-player").length, 1);
    assert.deepEqual(graph.aliases, {});
  }

  const boundVoice = instrument((event) => sine(event.note).mul(event.param("level")), {
    parameters: [{ name: "level", default: norm(0.5), min: norm(0), max: norm(1) }],
  });
  const bound = audioClip(boundVoice.freeze(
    { level: norm(0.25) },
    { note: hz(220), duration: ms(80) },
  ), { duration: beats(1) }).id("bound-materialization");
  const boundIr = compileProjectIr(routed(arrange(bound))).ir;
  assert.deepEqual(Object.values(boundIr.materializations)[0]?.parameters, {
    kind: "parameter-binding-v1",
    values: { level: norm(0.25) },
  });
  assert.equal(Object.keys(boundIr.instruments).length, 1);
});

test("clips reject unbounded placement and section starts outside the section", () => {
  const implicit = compileProjectIr(routed(arrange(audioClip(sample("loops/source")).id("implicit"))), lockfile);
  assert.deepEqual(implicit.ir.clips.implicit?.timelineDuration, {numerator:"4",denominator:"1"});
  const outside = audioClip(sample("loops/source"), { start: beats(4), duration: beats(1) });
  assert.throws(
    () => compileProjectIr(routed(arrange(section("verse", { length: bars(1), layers: [outside] }))), lockfile),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "INVALID_CLIP_DURATION",
  );
  const frozen = sine(hz(220)).freeze({ duration: ms(20) });
  for (const operation of [
    () => audioClip(frozen, { duration: beats(1), hidden: true } as never),
  ]) {
    assert.throws(operation, (error: unknown) => error instanceof AudioCodeError && ["UNSUPPORTED_SOURCE", "UNSUPPORTED_ARCHITECTURE_OPTION", "INVALID_CLIP"].includes(error.code));
  }
});


test("millisecond offsets use authored tempo in standalone, section and ghost-pattern lowering", () => {
  for (const tempo of [88, 120, 127.5, 137]) {
    const voice = kick808().id("tempo-voice");
    const part = s(voice).pattern("~ x").nudge(ms(5)).id("tempo-part");
    const ghost = s(voice).pattern("~ x").nudge(ms(5)).id("tempo-ghost");
    const single = compileProjectIr(standalone(part, { tempo: bpm(tempo) })).ir;
    const song = arrange(section("tempo-section", { length: bars(2), layers: [part] }).repeat(2)).id("tempo-song");
    const arranged = compileProjectIr(project({ arrangement: song, tempo: bpm(tempo),
      master: master({ input: bus({ id: "tempo-main", input: song }).duck(ghost, { amount: dB(-6) }) }),
    })).ir;
    for (const [ir, id] of [[single, "tempo-part"], [arranged, "tempo-part"], [arranged, "tempo-ghost"]] as const) {
      const onset = ir.patterns[id]!.events[0]!.onset;
      const beatsValue = Number(onset.numerator) / Number(onset.denominator);
      assert.ok(Math.abs((beatsValue - 2) * 60000 / tempo - 5) < 1e-9, `${id}/${tempo}: millisecond duration changed`);
    }
  }
});


test("musical clock integrates tempo changes and shifts across them without frame rounding", () => {
  const clock = tempoMap([
    { at: beats(0), bpm: bpm(120) },
    { at: beats(4), bpm: bpm(60) },
    { at: beats(7), bpm: bpm(90) },
  ]);
  assert.deepEqual(clock.secondsAtBeat(rational(4)), rational(2));
  assert.deepEqual(clock.secondsAtBeat(rational(7)), rational(5));
  assert.deepEqual(clock.secondsAtBeat(rational(10)), rational(7));
  assert.deepEqual(clock.beatAtSeconds(rational(6)), rational(17, 2));
  assert.deepEqual(clock.shiftMilliseconds(rational(3), rational(1000)), rational(9, 2));
  assert.deepEqual(clock.shiftMilliseconds(rational(9, 2), rational(-1000)), rational(3));
  assert.deepEqual(clock.secondsAtBeat(rational(-1)), rational(-1, 2));
});

test("musical clock walks fractional bars through legal meter changes", () => {
  const clock = meterMap([
    { at: beats(0), numerator: 4, denominator: 4 },
    { at: beats(8), numerator: 3, denominator: 4 },
    { at: beats(14), numerator: 7, denominator: 8 },
  ]);
  assert.deepEqual(clock.beatAtBar(rational(3)), rational(11));
  assert.deepEqual(clock.beatAtBar(rational(5)), rational(35, 2));
  assert.deepEqual(clock.barAtBeat(rational(63, 4)), rational(9, 2));
  assert.deepEqual(clock.spanAt(rational(6), bars(2)), rational(13, 2));
  assert.deepEqual(clock.spanAt(rational(6), beats(2)), rational(2));
});

test("musical clock refuses malformed maps and snapshots authored values", () => {
  for (const input of [null, [], [{ at: beats(1), bpm: bpm(120) }],
    [{ at: beats(0), bpm: bpm(120), curve: "linear" }],
    [{ at: beats(0), bpm: bpm(120), hidden: true }]]) {
    assert.throws(() => tempoMap(input as never), (error: unknown) => error instanceof AudioCodeError);
  }
  for (const at of [0, 7]) {
    assert.throws(() => meterMap([{ at: beats(0), numerator: 4, denominator: 4 },
      { at: beats(at), numerator: 3, denominator: 4 }]), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_METER_MAP");
  }
  const points = [{ at: beats(0), bpm: bpm(120) }];
  const clock = tempoMap(points);
  points[0] = { at: beats(0), bpm: bpm(60) };
  assert.equal(clock.points[0]!.bpm.value, 120);
  assert.ok(Object.isFrozen(clock.points[0]!.bpm));
});

test("musical clock lowers repeated sections and pattern cycles at their own meter positions", () => {
  const meter = meterMap([{at: beats(0), numerator: 4, denominator: 4}, {at: beats(8), numerator: 3, denominator: 4}]);
  const part = s(kick808()).pattern("x x").id("mapped-drums");
  const song = arrange(section("mapped-verse", {length: bars(1), layers: [part]}).repeat(3));
  const ir = compileProjectIr(project({arrangement: song, meterMap: meter, master: master({input: bus({id: "main", input: song})})})).ir;
  const timeline = ir.arrangements[ir.roots.arrangement]!;
  const definitions = timeline.items.map(item => {
    assert.equal(item.kind, "section");
    if (item.kind !== "section") throw new Error("expected section");
    return ir.sections[item.localOverrides[0]?.replacementSection ?? item.section]!;
  });
  assert.deepEqual(definitions.map(value => value.lengthBeats), [4, 4, 3].map(value => ({numerator: String(value), denominator: "1"})));
  const third = ir.patterns[definitions[2]!.sources[0]!.pattern]!;
  assert.deepEqual(third.events.map(event => event.onset), [{numerator:"0",denominator:"1"},{numerator:"3",denominator:"2"}]);
  assert.deepEqual(ir.standalone.arrangement!.durationBeats, {numerator:"11",denominator:"1"});
  const extended = arrange(section("through-meter", {length: bars(4), layers: [s(kick808()).pattern("x").id("one-per-bar")]}));
  const long = compileProjectIr(project({arrangement: extended, meterMap: meter, master: master({input: bus({id:"main",input:extended})})})).ir;
  const events = Object.values(long.patterns)[0]!.events;
  assert.deepEqual(events.map(event => event.onset), [0,4,8,11].map(value => ({numerator:String(value),denominator:"1"})));
  assert.deepEqual(events.map(event => event.duration), [4,4,3,3].map(value => ({numerator:String(value),denominator:"1"})));
});

test("musical clock maps clip positions and preserves explicit constant defaults", () => {
  const meter = meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(8),numerator:3,denominator:4}]);
  const clip = audioClip(sample("loops/source"), {duration: bars(2)}).at(bars(1)).id("mapped-clip");
  const song = arrange(clip);
  const ir = compileProjectIr(project({arrangement:song,meterMap:meter,master:master({input:bus({id:"main",input:song})})}),lockfile).ir;
  assert.deepEqual(ir.clips["mapped-clip"]!.timelineStart,{numerator:"4",denominator:"1"});
  assert.deepEqual(ir.clips["mapped-clip"]!.timelineDuration,{numerator:"7",denominator:"1"});
  const source = s(kick808()).pattern("x ~ x ~");
  const defaults = standalone(source);
  const explicit = standalone(source,{tempoMap:tempoMap([{at:beats(0),bpm:bpm(120)}]),meterMap:meterMap([{at:beats(0),numerator:4,denominator:4}])});
  assert.equal(compileProjectIr(defaults).canonicalJson,compileProjectIr(explicit).canonicalJson);
  assert.throws(() => standalone(source,{tempo:bpm(120),tempoMap:explicit.tempoMap}), (e: unknown) => e instanceof AudioCodeError && e.code === "INVALID_TEMPO_MAP");
  assert.throws(() => standalone(source,{meter:[4,4],meterMap:explicit.meterMap}), (e: unknown) => e instanceof AudioCodeError && e.code === "INVALID_METER_MAP");
});

test("musical clock applies millisecond offsets across tempo changes", () => {
  const clock = tempoMap([{at:beats(0),bpm:bpm(120)},{at:beats(4),bpm:bpm(60)}]);
  const source = s(kick808()).pattern("~ ~ ~ x").nudge(ms(1000)).cycles(2).id("shifted");
  const ir = compileProjectIr(standalone(source,{tempoMap:clock})).ir;
  assert.deepEqual(ir.patterns.shifted!.events.map(event => event.onset), [{numerator:"1",denominator:"1"},{numerator:"9",denominator:"2"}]);
  // The inner second cycle's onset is beat 7 at 5s; its +1s shift
  // reaches beat 8, outside this half-open two-cycle query.
  // The preceding cycle is pulled into the query at beat 1 by the same shift.
  assert.deepEqual(source.layerEvents(0,120,{tempoMap:clock,meterMap:meterMap([{at:beats(0),numerator:4,denominator:4}]),origin:rational(0)})[1]!.onsetBeats,rational(9,2));
});

test("Canvas pattern reuse preserves current instruments, timing, note identities and provenance", () => {
  const cache = new PatternCache();
  const build = (tune: number, gain: number, tempo: number, seed: number, pitch: string) => {
    const voice = kick808({ tune: hz(tune) }).id("voice");
    const kit = bank({ hi: voice, lo: kick808().id("second") });
    const layers = [
      notes([pitch], { duration: beats(1) }).sound(voice).id("melody").gain(dB(gain)),
      s(kit).pattern("x:hi x:lo").nudge(ms(4)).humanize({ velocity: norm(.2), seed }).id("beat"),
    ];
    const arrangement = arrange(section("verse", { length: bars(2), layers }));
    const song = project({ arrangement, tempo: bpm(tempo), master: master({ input: bus({ id: "main", input: arrangement }) }) });
    const actual = compileProjectIr(song, undefined, undefined, undefined, cache);
    const fresh = compileProjectIr(song);
    assert.deepEqual(actual, fresh);
    assert.deepEqual(compilerProvenance(actual), compilerProvenance(fresh));
    return actual.ir.patterns;
  };
  const initial = build(48, -1, 120, 11, "C4");
  const changed = build(62, -3, 120, 11, "C4");
  assert.ok(Object.values(initial).some(pattern => changed[pattern.id] === pattern));
  build(62, -3, 133, 11, "C4");
  build(62, -3, 133, 12, "D4");
  build(48, -1, 120, 11, "C4");
});
