import assert from "node:assert/strict";
import test from "node:test";
import {
  AudioCodeError, beats, bipolar, cents, control, dB, hat, hz, instrument, kick808, lfo, note, notes,
  pitch, rel, sec, sine, standalone, subtractive, norm, perc, ms, q, env, dbtp, dbfs,
  NotePattern, Pattern, PlayablePattern, TriggerPattern, s, cycleRange, rational,
  saw, square, seq, svf12, pure, degrees, key, octaves, subBass, saturate, voiceEnvelope,
} from "../packages/sdk/src/index.js";
import type { Beats, Control, Hz, Norm, VoiceContext } from "../packages/sdk/src/index.js";
import { compileProjectIr } from "../packages/sdk/src/ir.js";

test("compound pitch and one-shot SDK boundaries reject malformed authored values", () => {
  const term = { weight: norm(1), time: ms(10) };
  const valid = { from: octaves(2), components: [term] };
  assert.doesNotThrow(() => instrument(() => sine(hz(50), { voicePitchEnvelope: valid }), { mode: "one-shot" }));
  for (const envelope of [
    { ...valid, components: [] }, { ...valid, components: [term, term, term, term] },
    { ...valid, components: [term, term] },
    { ...valid, time: ms(20) }, { ...valid, from: octaves(9) },
    { ...valid, components: [null] },
    { ...valid, components: [{ weight: norm(0), time: ms(10) }] },
    { ...valid, components: [{ weight: norm(1), time: ms(0) }] },
    { ...valid, components: [{ weight: env.exp({ from: norm(1), to: norm(.1), time: ms(10) }), time: ms(10) }] },
  ]) assert.throws(() => sine(hz(50), { voicePitchEnvelope: envelope as never }), error => error instanceof AudioCodeError);
  assert.throws(() => instrument(() => sine(hz(50)), { mode: "loop" as never }), error => error instanceof AudioCodeError);
  for (const options of [{ tune: hz(19) }, { decay: ms(2001) }, { pitchDrop: octaves(5) }]) {
    assert.throws(() => kick808(options), error => error instanceof AudioCodeError);
  }
});

test("beats and pitches are immutable, validated musical values", () => {
  const duration = beats(0.5);
  assert.equal(duration.times(2).value, 1);
  assert(Object.isFrozen(duration));
  assert.deepEqual(pitch("A4"), { midi: 69, frequency: hz(440) });
  assert.throws(() => pitch("H4" as "C4"), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_PITCH");
  assert.throws(() => note("C4", { duration: beats(0) }), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_NOTE");
  assert.throws(() => note({ midi: 69, frequency: hz(441) }, { duration: beats(1) }), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_PITCH");
  assert.throws(() => note("C4", { duration: { unit: "beats", value: Number.NaN } as unknown as Beats }), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_NOTE");
});

test("instruments are immutable and expose deterministic metadata and template graphs", () => {
  const base = subtractive({ oscillators: [{ wave: "saw", detune: cents(7), level: dB(-6) }] });
  const configured = base.id("bass").randomStream("bass-stream").voices(4, { steal: "quietest" }).chokeGroup("bass");
  assert.equal(base.explicitId, undefined);
  assert.equal(configured.explicitId, "bass");
  assert.equal(configured._spec.maxVoices, 4);
  assert.equal(configured._spec.steal, "quietest");
  assert.equal(configured._spec.chokeGroup, "bass");
  assert(Object.isFrozen(configured));
  const graph = configured.expand();
  const root = graph.nodes[graph.root]!;
  assert.equal(root.type, "voice-gate");
  assert.equal((root.parameters.velocity as { control: { type: string } }).control.type, "rel-velocity");
  assert.equal((root.parameters.velocity as { control: { scope: string } }).control.scope, "voice");
  assert.throws(() => configured.voices(0), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_VOICE_COUNT");
  assert.throws(() => configured.chokeGroup("not valid"), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_CHOKE_GROUP");
  assert.notEqual(base.structuralHash(), configured.structuralHash());
});

test("instrument factories bind only explicit relative pitch values", () => {
  const lead = instrument((context) => sine(context.note.transpose(cents(3))), {
    articulations: ["legato", "staccato", "legato"],
  });
  assert.deepEqual(lead.articulations(), ["legato", "staccato"]);
  assert.deepEqual(lead.parameters(), []);
  const oscillators = Object.values(lead.expand().nodes).filter((node) => node.type === "oscillator");
  const frequency = oscillators[0]!.parameters.frequency as { kind: string; control: { type: string; scope: string; parameters: { offset: unknown }; inputs: readonly { type: string }[] } };
  assert.equal(frequency.kind, "control-v1");
  assert.equal(frequency.control.type, "transpose");
  assert.equal(frequency.control.scope, "voice");
  assert.deepEqual(frequency.control.parameters.offset, cents(3));
  assert.equal(frequency.control.inputs[0]!.type, "rel-note");
});

test("typed controls lower with canonical units, scope, composition, and identity", () => {
  const sweep = control.map(lfo.sine(hz(2)), {
    input: [bipolar(-1), bipolar(1)],
    output: [hz(220), hz(880)],
    curve: "exponential",
  }).clamp(hz(200), hz(1_000));
  const first = compileProjectIr(standalone(sine(sweep), { duration: sec(1) }));
  const second = compileProjectIr(standalone(sine(sweep), { duration: sec(1) }));
  assert.equal(first.projectHash, second.projectHash);
  const oscillator = Object.values(first.ir.dspGraphs.main!.nodes).find((node) => node.type === "oscillator")!;
  const frequency = oscillator.parameters.frequency as { kind: string; control: { type: string; unit: string; scope: string; inputs: readonly { type: string; scope: string }[] } };
  assert.equal(frequency.kind, "control-v1");
  assert.equal(frequency.control.type, "clamp");
  assert.equal(frequency.control.unit, "hz");
  assert.equal(frequency.control.scope, "project");
  assert.equal(frequency.control.inputs[0]!.type, "map");
  assert(Object.isFrozen(sweep));

  assert.throws(
    () => compileProjectIr(standalone(sine(rel.note), { duration: sec(1) })),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNBOUND_RELATIVE_CONTROL",
  );
  assert.throws(
    () => compileProjectIr(standalone(sine(hz(440)).pan(lfo.sine(hz(1)).scope("voice")), { duration: sec(1) })),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNBOUND_VOICE_CONTROL",
  );
  assert.throws(
    () => compileProjectIr(standalone(sine(hz(440)).pan(lfo.sine(hz(1)).scope("project").plus(lfo.sine(hz(2)).scope("voice"))), { duration: sec(1) })),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_CONTROL_SCOPE",
  );
  assert.throws(
    () => control.map(lfo.sine(hz(1)), { input: [norm(0), norm(1)], output: [hz(100), hz(200)] } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNIT_MISMATCH",
  );
});

test("simultaneous notes preserve gate semantics and reject unknown articulation on binding", () => {
  const synth = instrument((context) => sine(context.note), { articulations: ["accent"] }).id("synth");
  const playable = notes(["C4", "E4", "G4"], { duration: beats(2), gate: norm(0.5) }).sound(synth);
  const ir = compileProjectIr(standalone(playable)).ir;
  const pattern = ir.patterns[Object.keys(ir.patterns)[0]!]!;
  assert.equal(pattern.events.length, 3);
  assert(pattern.events.every((event) => event.onset.numerator === "0" && event.onset.denominator === "1"));
  assert(pattern.events.every((event) => event.gate === 0.5 && event.duration.numerator === "2"));
  assert.throws(() => note("C4", { articulation: "tenuto" }).sound(synth), (error: unknown) => error instanceof AudioCodeError && error.code === "UNKNOWN_ARTICULATION");
  assert.throws(() => standalone(playable, { duration: sec(1) }), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE");
});

test("duplicate pitches retain their original occurrence order in canonical events", () => {
  const synth = instrument((context) => sine(context.note));
  const events = Object.values(compileProjectIr(standalone(notes(["C4", "C4", "C4"]).sound(synth))).ir.patterns)[0]!.events;
  assert.deepEqual(events.map((event) => event.id), [
    "note-0fb83e6e6173d22c17462d38",
    "note-11e34b2d3a65555387934fd1",
    "note-99c2e60ffbecbdb42356f3a1",
  ]);
  assert.deepEqual(events.map((event) => event.occurrenceIndex), [0, 1, 2]);
});

test("percussion archetypes lower every declared parameter into an executable control", () => {
  const graph = kick808().expand();
  const nodes = Object.values(graph.nodes);
  // Each archetype slot is a `rel-parameter` read, not a frozen number, so the
  // value an event binds is the value the renderer uses.
  const read = (value: unknown): { name: string; default: unknown } | undefined =>
    ((value as { kind?: string; control?: { type: string; parameters: { name: string; default: unknown } } }).kind === "control-v1"
      ? (value as { control: { type: string; parameters: { name: string; default: unknown } } }).control.parameters
      : undefined);
  const envelope = nodes.find((node) => node.type === "voice-envelope")!;
  assert.deepEqual(read(envelope.parameters.decay), { name: "decay", default: ms(220) });
  const oscillator = nodes.find((node) => node.type === "oscillator")!;
  assert.equal(read(oscillator.parameters.frequency)?.name, "tune");
  const pitchEnvelope = oscillator.parameters.voicePitchEnvelope as { kind: string; from: unknown; components: { weight: unknown; time: unknown }[] };
  assert.equal(pitchEnvelope.kind, "voice-pitch-components-v1");
  assert.equal(read(pitchEnvelope.from)?.name, "pitchDrop");
  assert.equal(pitchEnvelope.components.length, 3);
  assert.match(JSON.stringify(pitchEnvelope.components), /"name":"decay"/);
  assert.equal(read(nodes.find((node) => node.type === "saturate")!.parameters.amount)?.name, "drive");
  assert.equal(read(nodes.find((node) => node.type === "gain")!.parameters.amount)?.name, "level");
  const hatNodes = Object.values(hat().expand().nodes);
  assert.equal(hatNodes.filter((node) => node.type === "oscillator").length, 6);
  assert(hatNodes.filter((node) => node.type === "noise").every((node) => node.parameters.kind === "white"));
  assert.equal(hatNodes.find((node) => node.type === "voice-gate")?.parameters.mode, "one-shot");
});

test("an archetype option that selects a shape is not reported as a parameter", () => {
  // `open` only picks this hat's default decay/tone, and `wave` picks a graph
  // shape. Neither is a value the renderer reads, so neither is declared.
  assert.deepEqual(hat({ open: true }).parameters().map((parameter) => parameter.name), ["decay", "tone"]);
  assert.deepEqual(hat({ open: true }).parameters().find((parameter) => parameter.name === "decay")?.default, ms(180));
  assert.deepEqual(subBass().parameters().map((parameter) => parameter.name), ["drive", "octave"]);
});

test("an archetype parameter can be rebound per event, and a shape option cannot", () => {
  const refuses = (code: string, build: () => unknown) =>
    assert.throws(build, (error: unknown) => error instanceof AudioCodeError && error.code === code, code);
  const drum = kick808().id("drum");
  const bound = s(drum).pattern("x ~ x ~").set("tune", hz(60)).id("drum-part");
  const events = compileProjectIr(standalone([bound])).ir.patterns["drum-part"]!.events;
  assert.deepEqual(events[0]!.parameters, { kind: "parameter-binding-v1", values: { tune: hz(60) } });
  // The declared bounds are the archetype author's, and they hold for events.
  refuses("INVALID_UNIT_VALUE", () => s(drum).pattern("x").set("tune", hz(0)));
  refuses("UNIT_MISMATCH", () => s(drum).pattern("x").set("tune", norm(0.5)));
  // `open` picks a default decay at construction and is not a declared
  // parameter, so setting it is an unknown name rather than a silent no-op.
  refuses("UNKNOWN_PARAM", () => s(hat({ open: true }).id("h")).pattern("x").set("open", norm(1)));
});

test("a slot resolved at NoteOn refuses a control that moves during the voice", () => {
  const refuses = (build: () => unknown, name: string) =>
    assert.throws(build, (error: unknown) =>
      error instanceof AudioCodeError
      && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION"
      && error.message.includes(name), name);
  // A voice envelope decay, a saturation amount, and a pitch envelope are read
  // once at NoteOn. A control that keeps moving would contribute only its value
  // at that instant, so each is refused by the name of what moves.
  refuses(() => voiceEnvelope(sine(hz(50)), env.curve([{ at: ms(0), value: ms(40) }, { at: ms(100), value: ms(400) }])), "curve");
  refuses(() => saturate(sine(hz(50)), env.adsr({ attack: ms(1), decay: ms(1), sustain: norm(1), release: ms(1) })), "adsr");
  refuses(() => sine(hz(50), { voicePitchEnvelope: { from: octaves(2), time: env.curve([{ at: ms(0), value: ms(40) }]) } }), "curve");
  // Arithmetic over a parameter is voice-constant, so it is accepted: this is
  // how bindable archetypes derive envelope properties from their controls.
  const derived = instrument((context) => voiceEnvelope(sine(hz(50)), context.param("decay").times(1 / 3)), {
    parameters: [{ name: "decay", default: ms(300), min: ms(1) }],
  });
  assert.equal(derived.parameters().length, 1);
});

test("unsupported architecture options fail instead of silently changing their meaning", () => {
  assert.throws(
    () => subtractive({ oscillators: [{ wave: "saw" }], filter: { type: "ladder24" } as never }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
  );
  assert.throws(
    () => compileProjectIr(standalone(note("A3").sound(subtractive({ oscillators: [{ wave: "saw" }], glide: ms(5) })))),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_VOICE_COUNT",
  );
  assert.throws(
    () => perc({ body: { type: "modal", tune: hz(220) } as never }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
  );
  assert.throws(
    () => perc({ noise: { type: "white", decay: ms(20), filter: { frequency: hz(1200), q: q(1) } } as never }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
  );
  assert.throws(
    () => subtractive({ oscillators: [{ wave: "saw" }], filter: { keyTrack: norm(0.5) } }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
  );
});

test("playable lowering is canonical and leaves legacy program hashes stable", () => {
  const make = () => notes(["C4", "E4"], { duration: beats(1) }).sound(subtractive({ oscillators: [{ wave: "saw" }] }));
  const first = compileProjectIr(standalone(make())); const second = compileProjectIr(standalone(make()));
  assert.equal(first.canonicalJson, second.canonicalJson);
  assert.equal(first.projectHash, second.projectHash);
  assert.equal(first.ir.standalone.sourceKind, "playable");
  assert.equal(Object.keys(first.ir.instruments).length, 1);
  assert.equal(Object.keys(first.ir.patterns).length, 1);
  const named = compileProjectIr(standalone(make().id("bassline"))).ir;
  assert(named.patterns.bassline);
  const legacy = compileProjectIr(standalone(sine(hz(440)), { duration: sec(1) }));
  assert.equal(legacy.ir.standalone.sourceKind, "signal");
  assert.deepEqual(legacy.ir.instruments, {});
  assert.deepEqual(legacy.ir.patterns, {});
  assert.equal(kick808().parameters().length, 5);
  assert.equal(hat().parameters().length, 2);
});

test("standalone layers several instruments into one canonical project", () => {
  const drum = kick808().id("drum");
  const lead = subtractive({ oscillators: [{ wave: "saw" }] }).id("lead");
  const drumPart = note("C2", { duration: beats(1) }).sound(drum).id("drum-part");
  const leadPart = notes(["C4", "E4"], { duration: beats(2) }).sound(lead).id("lead-part");

  const compiled = compileProjectIr(standalone([drumPart, leadPart]));
  const playable = compiled.ir.standalone.playable!;
  assert.equal(playable.sources.length, 2);
  assert.deepEqual(playable.sources.map((source) => source.pattern), ["drum-part", "lead-part"]);
  assert.deepEqual(Object.keys(compiled.ir.instruments).sort(), ["drum", "lead"]);
  assert.equal(Object.keys(compiled.ir.dspGraphs).length, 2);
  // durationBeats is the maximum note end across every layer, not the first.
  assert.equal(playable.durationBeats.numerator, "2");

  // Layers are summed, so the order they were written in is not semantic.
  assert.equal(compileProjectIr(standalone([leadPart, drumPart])).projectHash, compiled.projectHash);
  // A single source still compiles to a one-element layer list.
  assert.equal(compileProjectIr(standalone(drumPart)).ir.standalone.playable!.sources.length, 1);
});

test("a timing transform that delays the last event still fits inside its layer", () => {
  // A layer's extent is its cycle span, but swing, humanize and a forward
  // nudge all push the final event past the last slot. The extent has to grow
  // to cover it, or native validation rejects the layer outright and swing is
  // unusable on anything that renders.
  const drum = kick808({ decay: ms(20) }).id("drum");
  const straight = s(drum).pattern("x*8").id("straight-part");
  const base = compileProjectIr(standalone(straight)).ir.standalone.playable!;

  for (const [name, layer] of [
    ["swing", s(drum).pattern("x*8").swing(norm(0.62), { subdivision: 4 }).id("swung-part")],
    ["humanize", s(drum).pattern("x*8").humanize({ timing: ms(9), seed: 3 }).id("humanized-part")],
    ["nudge", s(drum).pattern("x*8").nudge(beats(0.2)).id("nudged-part")],
  ] as const) {
    const ir = compileProjectIr(standalone(layer)).ir;
    const source = ir.standalone.playable!.sources[0]!;
    const extent = Number(source.durationBeats.numerator) / Number(source.durationBeats.denominator);
    const events = Object.values(ir.patterns)[0]!.events;
    const lastEnd = Math.max(...events.map((event) =>
      Number(event.onset.numerator) / Number(event.onset.denominator)
      + Number(event.duration.numerator) / Number(event.duration.denominator)));
    assert(extent >= lastEnd - 1e-12, `${name}: extent ${extent} must cover last note end ${lastEnd}`);
    assert(extent > 0, `${name}: extent must be positive`);
  }

  // A layer with no timing transform keeps exactly the cycle span it declared.
  assert.deepEqual(
    compileProjectIr(standalone(straight)).ir.standalone.playable!.sources[0]!.durationBeats,
    base.sources[0]!.durationBeats,
  );
});

test("invalid layer sets are rejected before they reach the IR", () => {
  const drum = kick808().id("drum");
  const part = note("C2", { duration: beats(1) }).sound(drum).id("drum-part");
  assert.throws(
    () => compileProjectIr(standalone([part, part])),
    (error: unknown) => error instanceof AudioCodeError && error.code === "DUPLICATE_PATTERN",
  );
  assert.throws(
    () => standalone([]),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SOURCE",
  );
  assert.throws(
    () => standalone([part, sine(hz(440)) as never]),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SOURCE",
  );
  assert.throws(
    () => standalone([part], { duration: sec(1) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE",
  );
});

test("an amp envelope lowers to a canonical voice control and declares its tail", () => {
  const shaped = subtractive({
    oscillators: [{ wave: "saw" }],
    ampEnvelope: env.adsr({ attack: ms(40), decay: ms(120), sustain: norm(0.6), release: ms(300) }),
  }).id("shaped");
  const root = shaped.expand().nodes[shaped.expand().root]!;
  const ampEnvelope = root.parameters.ampEnvelope as { kind: string; control: { type: string; unit: string; scope: string; parameters: Record<string, unknown>; structuralHash: string } };
  assert.equal(ampEnvelope.kind, "control-v1");
  assert.equal(ampEnvelope.control.type, "adsr");
  assert.equal(ampEnvelope.control.unit, "norm");
  assert.equal(ampEnvelope.control.scope, "voice");
  assert.deepEqual(ampEnvelope.control.parameters, {
    attack: ms(40), decay: ms(120), sustain: norm(0.6), release: ms(300), curve: "exponential",
  });
  assert.match(ampEnvelope.control.structuralHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(shaped.releaseSeconds(), 0.3);

  // A hard-gated instrument carries no envelope parameter and no tail.
  const gated = subtractive({ oscillators: [{ wave: "saw" }] }).id("gated");
  assert.equal(gated.expand().nodes[gated.expand().root]!.parameters.ampEnvelope, undefined);
  assert.equal(gated.releaseSeconds(), 0);

  // tailSeconds is the longest release across layers, not the first.
  const ir = compileProjectIr(standalone([
    note("C3", { duration: beats(1) }).sound(gated).id("a-part"),
    note("C4", { duration: beats(1) }).sound(shaped).id("b-part"),
  ])).ir;
  assert.equal(ir.standalone.playable!.tailSeconds, 0.3);
  assert.equal(compileProjectIr(standalone(note("C3", { duration: beats(1) }).sound(gated))).ir.standalone.playable!.tailSeconds, 0);

  // The envelope is semantic: it changes the instrument's structural identity.
  assert.notEqual(shaped.structuralHash(), gated.structuralHash());
});

test("amp envelopes accept the rendered ADSR subset and reject unsupported control shapes", () => {
  assert.throws(
    () => env.adsr({ attack: ms(-1), decay: ms(10), sustain: norm(0.5), release: ms(10) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_CONTROL",
  );
  const exponential = env.adsr({ attack: ms(1), decay: ms(10), sustain: norm(0.5), release: ms(10), curve: "exponential" });
  assert.equal(exponential._spec.parameters.curve, "exponential");
  // env.exp is a real control that can be composed in a voice graph, but the
  // ampEnvelope slot needs an ADSR so its post-NoteOff tail is statically known.
  assert.throws(
    () => subtractive({ oscillators: [{ wave: "saw" }], ampEnvelope: env.exp({ from: norm(1), to: norm(0), time: ms(20) }) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_ARCHITECTURE_OPTION",
  );
});

test("layer gain and the true-peak ceiling reach the IR as declared values", () => {
  const inst = subtractive({ oscillators: [{ wave: "saw" }] }).id("inst");
  const quiet = note("C3", { duration: beats(1) }).sound(inst).gain(dB(-9)).id("quiet");
  assert.equal(quiet.gainDb, -9);
  // `.gain()` sets rather than accumulates: the last call wins.
  assert.equal(quiet.gain(dB(-3)).gainDb, -3);
  // Gain survives `.id()`, which rebuilds the source.
  assert.equal(quiet.id("renamed").gainDb, -9);

  const ir = compileProjectIr(standalone([quiet], { ceiling: dbtp(-1) })).ir;
  assert.equal(ir.standalone.playable!.sources[0]!.gainDb, -9);
  assert.equal(ir.masters.master!.ceilingDbtp, -1);
  // An undeclared ceiling is an explicit null, not an absent key, so the
  // canonical shape does not depend on whether one was set.
  assert.equal(compileProjectIr(standalone([quiet])).ir.masters.master!.ceilingDbtp, null);
  // Signal projects carry the same field.
  assert.equal(compileProjectIr(standalone(sine(hz(440)), { duration: sec(1) })).ir.masters.master!.ceilingDbtp, null);

  // Gain is semantic: it changes the project hash.
  assert.notEqual(compileProjectIr(standalone([quiet])).projectHash, compileProjectIr(standalone([quiet.gain(dB(-3))])).projectHash);

  assert.throws(
    () => note("C3", { duration: beats(1) }).sound(inst).gain({ unit: "db-gain", value: Number.NaN } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE",
  );
  assert.throws(
    () => standalone([quiet], { ceiling: dbfs(-1) as never }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_UNIT_VALUE",
  );
});

test("the playable hierarchy follows the API reference's shape", () => {
  const inst = subtractive({ oscillators: [{ wave: "saw" }] }).id("inst");
  // `notes([...])` is a NotePattern whose one slot stacks its pitches; it is a
  // Pattern, not a special chord object, so every transform is available.
  const chord = notes(["C4", "E4", "G4"], { duration: beats(1) });
  assert(chord instanceof NotePattern);
  assert(chord instanceof Pattern);
  assert.equal(chord.query(cycleRange(rational(0n), rational(1n))).length, 3);
  assert.deepEqual(
    chord.query(cycleRange(rational(0n), rational(1n))).map((event) => event.value.pitch.midi).sort((a, b) => a - b),
    [60, 64, 67],
  );

  // `.sound()` binds an instrument, giving a PlayablePattern.
  const bound = chord.sound(inst);
  assert(bound instanceof PlayablePattern);
  assert.equal(bound.instrument, inst);
  // A trigger pattern is a PlayablePattern too, so both layer kinds share a base.
  const trigger = s(inst).pattern("x ~ x ~");
  assert(trigger instanceof PlayablePattern);
  assert(trigger instanceof TriggerPattern);

  // Transforms preserve the concrete subtype and the binding, on both kinds.
  for (const layer of [bound, trigger]) {
    const moved = layer.fast(2).rev().gain(dB(-6));
    assert(moved instanceof PlayablePattern);
    assert.equal(moved.constructor, layer.constructor);
    assert.equal(moved.instrument, inst);
    assert.equal(moved.gainDb, -6);
  }

  // A note carries its own duration; a trigger takes its slot's.
  const noteIr = compileProjectIr(standalone([notes(["C4"], { duration: beats(2) }).sound(inst).id("n")])).ir;
  assert.equal(noteIr.patterns.n!.events[0]!.duration.numerator, "2");
  const trigIr = compileProjectIr(standalone([s(inst).pattern("x ~ x ~").id("t")])).ir;
  assert.equal(trigIr.patterns.t!.events[0]!.duration.numerator, "1");

  // Notation declares its slots, so a trailing rest still belongs to the loop;
  // a note list ends where its content does.
  assert.equal(trigIr.standalone.playable!.durationBeats.numerator, "4");
  assert.equal(noteIr.standalone.playable!.durationBeats.numerator, "2");
});

// --------------------------------------------------------------------------
// Custom instrument parameters and per-event bindings.

function filterLead(): ReturnType<typeof instrument> {
  return instrument((context) => svf12(saw(context.note), { mode: "lowpass", cutoff: context.param("cutoff"), q: q(4) }), {
    parameters: [{ name: "cutoff", default: hz(500), min: hz(80), max: hz(9_000) }],
  }).id("lead");
}

test("an instrument declares typed parameters and reads them as voice controls", () => {
  const lead = filterLead();
  assert.deepEqual(lead.parameters(), [{
    name: "cutoff", unit: "hz", default: hz(500), min: hz(80), max: hz(9_000),
    path: "parameters.cutoff",
  }]);

  // The parameter is an ordinary voice-scoped control in the lowered graph, so
  // it composes with everything else the control graph carries.
  const graph = lead.expand();
  const filter = Object.values(graph.nodes).find((node) => node.type === "svf12")!;
  const cutoff = filter.parameters.cutoff as { kind: string; control: { type: string; unit: string; scope: string; parameters: Record<string, unknown> } };
  assert.equal(cutoff.kind, "control-v1");
  assert.equal(cutoff.control.type, "rel-parameter");
  assert.equal(cutoff.control.unit, "hz");
  assert.equal(cutoff.control.scope, "voice");
  assert.deepEqual(cutoff.control.parameters, { name: "cutoff", default: hz(500) });

  // `defaults` replaces a declared default without redeclaring the parameter,
  // and the control the voice reads carries the replacement.
  const raised = instrument((context) => svf12(saw(context.note), { mode: "lowpass", cutoff: context.param("cutoff"), q: q(4) }), {
    parameters: [{ name: "cutoff", default: hz(500) }],
    defaults: { cutoff: hz(1_200) },
  });
  assert.deepEqual(raised.parameters().find((parameter) => parameter.name === "cutoff")?.default, hz(1_200));
  // A different default is a different instrument.
  assert.notEqual(raised.structuralHash(), filterLead().structuralHash());
});

test("parameter declarations reject unusable names, units, ranges, and defaults", () => {
  const declare = (parameters: readonly { name: string; default: unknown; min?: unknown; max?: unknown; unit?: string }[], defaults?: Record<string, unknown>) =>
    instrument((context) => sine(context.note), { parameters: parameters as never, ...(defaults ? { defaults } : {}) });
  const refuses = (code: string, build: () => unknown) =>
    assert.throws(build, (error: unknown) => error instanceof AudioCodeError && error.code === code, code);

  refuses("INVALID_PARAMETER", () => declare([{ name: "1cutoff", default: hz(500) }]));
  refuses("DUPLICATE_PARAMETER", () => declare([{ name: "cutoff", default: hz(500) }, { name: "cutoff", default: hz(600) }]));
  refuses("INVALID_PARAMETER", () => declare([{ name: "cutoff", default: "bright" }]));
  // `octaves` is a real unit, but not one the control evaluator carries.
  refuses("INVALID_PARAMETER", () => declare([{ name: "shift", default: { unit: "octaves", value: 1 } }]));
  refuses("UNIT_MISMATCH", () => declare([{ name: "cutoff", unit: "norm", default: hz(500) }]));
  refuses("UNIT_MISMATCH", () => declare([{ name: "cutoff", default: hz(500), min: norm(0) }]));
  refuses("INVALID_PARAMETER", () => declare([{ name: "cutoff", default: hz(500), min: hz(900), max: hz(100) }]));
  refuses("INVALID_UNIT_VALUE", () => declare([{ name: "cutoff", default: hz(50), min: hz(80) }]));
  refuses("UNKNOWN_PARAM", () => declare([{ name: "cutoff", default: hz(500) }], { resonance: norm(0.5) }));
  // Reading an undeclared parameter fails where it is read, by name.
  // Reading an undeclared name does not compile (asserted below); a JavaScript
  // caller reaches the same refusal at runtime, which is what this checks.
  refuses("UNKNOWN_PARAM", () => instrument((context: VoiceContext) => sine(context.param("pitch"))));
  // A knob wired to nothing would accept a `.set()` and change no sample, so
  // declaring a parameter the voice never reads is refused at the source.
  refuses("INVALID_PARAMETER", () => declare([{ name: "cutoff", default: hz(500) }]));
  instrument((context) => svf12(saw(context.note), { mode: "lowpass", cutoff: context.param("cutoff"), q: q(1) }), {
    parameters: [{ name: "cutoff", default: hz(500) }],
  });
});

// A declared parameter names its unit once, in its default, and `param()`
// resolves the rest from the declaration. These are compile-time assertions --
// `npm run test:compile` is what runs them, and an `@ts-expect-error` that
// stops being an error fails that build. The function is never called: two of
// the reads below are deliberate mistakes that would throw at runtime.
function parameterTypingAssertions(): void {
  instrument((context) => {
    const cutoff: Control<Hz> = context.param("cutoff");
    // @ts-expect-error a declared parameter resolves to its declared unit
    const wrongUnit: Control<Norm> = context.param("cutoff");
    void wrongUnit;
    // @ts-expect-error an undeclared name is not a parameter of this instrument
    void context.param("cuttof");
    return svf12(saw(context.note), { mode: "lowpass", cutoff, q: q(1) });
  }, { parameters: [{ name: "cutoff", default: hz(500) }] });

  // An instrument that declares nothing has no parameter to read.
  instrument((context) => {
    // @ts-expect-error no parameters are declared, so no name is valid
    void context.param("cutoff");
    return sine(context.note);
  });
}
void parameterTypingAssertions;

test("a pattern rebinds a declared parameter per event and leaves the default otherwise", () => {
  const lead = filterLead();
  const layer = notes(["A3"], { duration: beats(1) }).sound(lead).fast(2)
    .set("cutoff", seq(hz(300), hz(4_000)))
    .id("two");
  const events = compileProjectIr(standalone([layer])).ir.patterns.two!.events;
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.parameters?.values.cutoff), [hz(300), hz(4_000)]);
  assert.equal(events[0]!.parameters!.kind, "parameter-binding-v1");
  // Two events differing only by their binding are two different notes.
  assert.notEqual(events[0]!.id, events[1]!.id);

  // A single value binds every event; a rest in the value pattern binds none,
  // which leaves the instrument's declared default in place.
  const flat = notes(["A3"], { duration: beats(1) }).sound(lead).fast(2).set("cutoff", hz(700)).id("flat");
  assert.deepEqual(
    compileProjectIr(standalone([flat])).ir.patterns.flat!.events.map((event) => event.parameters?.values.cutoff),
    [hz(700), hz(700)],
  );
  const sparse = notes(["A3"], { duration: beats(1) }).sound(lead).fast(2)
    .set("cutoff", seq(hz(300)).slow(2))
    .id("sparse");
  const sparseEvents = compileProjectIr(standalone([sparse])).ir.patterns.sparse!.events;
  assert.deepEqual(sparseEvents.map((event) => event.parameters?.values.cutoff), [hz(300), hz(300)]);

  // The binding is semantic: it moves the project hash and survives a later
  // transform, because `.set()` is an ordinary pattern node.
  assert.notEqual(compileProjectIr(standalone([layer])).projectHash, compileProjectIr(standalone([flat])).projectHash);
  const reversed = notes(["A3"], { duration: beats(1) }).sound(lead).fast(2)
    .set("cutoff", seq(hz(300), hz(4_000))).rev().id("rev");
  assert.deepEqual(
    compileProjectIr(standalone([reversed])).ir.patterns.rev!.events.map((event) => event.parameters?.values.cutoff),
    [hz(4_000), hz(300)],
  );
});

test("a sampled parameter value does not depend on how the pattern is queried", () => {
  const lead = filterLead();
  const layer = degrees("0 1 2 3", { key: key("A", "minor"), octave: 3 }).sound(lead)
    .set("cutoff", seq(hz(300), hz(900), hz(2_600), hz(6_000)).slow(2));
  const whole = layer.query(cycleRange(rational(0n), rational(2n)));
  const split = [
    ...layer.query(cycleRange(rational(0n), rational(1n))),
    ...layer.query(cycleRange(rational(1n), rational(2n))),
  ];
  const read = (events: readonly { value: unknown }[]) =>
    events.map((event) => (event.value as { parameters?: Record<string, unknown> }).parameters?.cutoff);
  assert.deepEqual(read(whole), read(split));
  // A value slot wider than one cycle still reaches the events inside it.
  assert.equal(read(whole).filter((value) => value !== undefined).length, whole.length);

  // There is no hidden lookback horizon: a value slot remains active for its
  // full authored duration even when that duration is many cycles.
  const verySlow = degrees("0", { key: key("A", "minor"), octave: 3 }).sound(lead)
    .set("cutoff", seq(hz(300)).slow(32));
  const distant = verySlow.query(cycleRange(rational(20n), rational(21n)));
  assert.deepEqual(read(distant), [hz(300)]);
  assert(Object.isFrozen(distant[0]!.value));
  assert(Object.isFrozen((distant[0]!.value as unknown as { parameters: object }).parameters));
});

test("a per-event binding is refused for anything the instrument did not declare", () => {
  const lead = filterLead();
  const bound = notes(["A3"], { duration: beats(1) }).sound(lead);
  const refuses = (code: string, build: () => unknown) =>
    assert.throws(build, (error: unknown) => error instanceof AudioCodeError && error.code === code, code);

  refuses("UNKNOWN_PARAM", () => bound.set("cuttof", hz(800)));
  refuses("UNIT_MISMATCH", () => bound.set("cutoff", norm(0.5)));
  refuses("INVALID_UNIT_VALUE", () => bound.set("cutoff", hz(20_000)));
  refuses("INVALID_UNIT_VALUE", () => bound.set("cutoff", hz(10)));
  // A control is a modulation, not a value: it belongs inside the instrument.
  refuses("UNSUPPORTED_ARCHITECTURE_OPTION", () => bound.set("cutoff", control.constant(hz(800))));
  // A pattern of values is only checked as it is lowered, but it is checked.
  refuses("INVALID_UNIT_VALUE", () => compileProjectIr(standalone([
    bound.fast(2).set("cutoff", seq(hz(300), hz(80_000))).id("bad"),
  ])));
  refuses("UNIT_MISMATCH", () => compileProjectIr(standalone([
    bound.set("cutoff", pure(norm(0.5) as never)).id("wrong-unit"),
  ])));
});


test("oscillator profile 2 lowers pulse-width controls and rejects malformed options", () => {
  const width = control.map(lfo.sine(hz(2)), { input: [bipolar(-1), bipolar(1)], output: [norm(0.1), norm(0.9)] });
  const graph = compileProjectIr(standalone(square(hz(1000), { width: width.scope("project") }), { duration: sec(1) }));
  const voice = compileProjectIr(standalone(note("A4").sound(instrument(() => square(hz(1000), { width: width.scope("voice") })))));
  assert.equal(graph.ir.engineProfile.dspPrimitiveVersions.oscillator, "2");
  assert.equal(voice.ir.engineProfile.dspPrimitiveVersions.oscillator, "2");
  assert.notEqual(graph.projectHash, compileProjectIr(standalone(square(hz(1000), { width: norm(0.5) }), { duration: sec(1) })).projectHash);
  assert.notEqual(compileProjectIr(standalone(saw(hz(1000)), { duration: sec(1) })).projectHash,
    compileProjectIr(standalone(saw(hz(1000), { antialias: false }), { duration: sec(1) })).projectHash);
  for (const options of [null, { antialias: 1 }, { width: hz(1) }, { width: { unit: "norm", value: 1.01 } }, { width: { unit: "norm", value: NaN } }, { width: control.constant(hz(1)) }]) {
    assert.throws(() => square(hz(440), options as never), (error: unknown) => error instanceof AudioCodeError);
  }
});
