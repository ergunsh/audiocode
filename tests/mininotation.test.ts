import assert from "node:assert/strict";
import test from "node:test";
import {
  AudioCodeError, bank, cycleRange, dB, hat, hz, instrument, kick808, ms, parseMiniNotation, rational, s, sine, standalone,
} from "../packages/sdk/src/index.js";
import { DEGREE_ATOM } from "../packages/sdk/src/mininotation.js";
import { compileProjectIr } from "../packages/sdk/src/ir.js";

/** Onsets of one cycle, as `numerator/denominator` in cycle coordinates. */
function onsets(text: string, cycles = 1, rootSeed = 0): string[] {
  return parseMiniNotation(text)
    .query(cycleRange(rational(0n), rational(BigInt(cycles))), { rootSeed })
    .map((event) => `${event.start.n}/${event.start.d}`);
}

test("mini-notation lowers onto the pattern algebra", () => {
  assert.deepEqual(onsets("x ~ x ~"), ["0/1", "1/2"]);
  assert.deepEqual(onsets("x ~ ~ x ~ ~ x ~"), ["0/1", "3/8", "3/4"]);
  // `[a b]` subdivides one slot; `<a b>` alternates one item per cycle.
  assert.deepEqual(onsets("[x x] ~"), ["0/1", "1/4"]);
  assert.deepEqual(onsets("<x ~>", 2), ["0/1"]);
  assert.deepEqual(onsets("<~ x>", 2), ["1/1"]);
  // `*` repeats within the slot and `/` stretches across cycles.
  assert.deepEqual(onsets("x*4"), ["0/1", "1/4", "1/2", "3/4"]);
  assert.deepEqual(onsets("x/2", 2), ["0/1"]);
  // Euclidean rhythms, with and without rotation.
  assert.deepEqual(onsets("x(3,8)"), ["0/1", "3/8", "3/4"]);
  assert.deepEqual(onsets("x(3,8,2)"), ["1/8", "1/2"].concat(["3/4"]));
  // Nesting and suffix binding: the suffix applies to the group.
  // `*2` compresses the whole group into half a cycle and repeats it.
  assert.deepEqual(onsets("[x x]*2"), ["0/1", "1/4", "1/2", "3/4"]);
  // A rest alone is silent rather than an error.
  assert.deepEqual(onsets("~ ~"), []);
});

test("polymeter uses the first group's exact step rate and wraps every group independently", () => {
  const pattern = parseMiniNotation("{0 1, 2 3 4}", DEGREE_ATOM);
  const values = pattern.query(cycleRange(0, 2)).map((event) => `${event.value}@${event.start.n}/${event.start.d}`).sort();
  assert.deepEqual(values, [
    "0@0/1", "2@0/1", "1@1/2", "3@1/2",
    "0@1/1", "4@1/1", "1@3/2", "2@3/2",
  ].sort());
  const whole = pattern.query(cycleRange(-1, 2));
  const split = [
    ...pattern.query(cycleRange(-1, rational(1n, 3n))),
    ...pattern.query(cycleRange(rational(1n, 3n), 2)),
  ];
  assert.deepEqual(split, whole, "polymeter must preserve adjacent-query equivalence");
});

test("mini-notation is deterministic and probabilistic events follow the seed", () => {
  assert.deepEqual(onsets("x*8?", 1, 3), onsets("x*8?", 1, 3));
  const a = onsets("x*8?", 1, 3);
  const b = onsets("x*8?", 1, 11);
  assert(a.length < 8 || b.length < 8, "`?` must drop some events at some seed");
  assert.notDeepEqual(a, b);
});

test("invalid notation is refused rather than mis-parsed", () => {
  const rejects = (text: string) => assert.throws(
    () => parseMiniNotation(text),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_MINI_NOTATION",
    `expected ${text} to be rejected`,
  );
  rejects("{x x,");          // unterminated polymeter
  rejects("{x x, }");        // empty polymeter group
  rejects("x:");             // empty selector
  rejects("y");             // unknown atom
  rejects("[x");            // unterminated group
  rejects("<x");            // unterminated alternation
  rejects("x(");            // truncated euclid
  rejects("x(3)");          // euclid needs pulses and steps
  rejects("[]");            // empty group
  rejects("");              // empty notation
});

test("archetype variants are stable presets selected per event", () => {
  assert.deepEqual(kick808.variants().map((variant) => variant.name), ["tight-club", "long-boom"]);
  assert.deepEqual(kick808.variant("tight-club").parameters().find((parameter) => parameter.name === "tune")!.default, hz(58));
  const layer = s(kick808().id("kick")).pattern("x ~ x:tight-club ~").id("variant-part");
  const pattern = compileProjectIr(standalone(layer)).ir.patterns["variant-part"]!;
  assert.equal(pattern.events[0]!.parameters, undefined);
  assert.deepEqual(pattern.events[1]!.parameters, { kind: "parameter-binding-v1", variant: "tight-club", values: {} });
  const overridden = compileProjectIr(standalone(
    s(kick808().id("kick")).pattern("x:tight-club").set("tune", hz(90)).id("override"),
  )).ir.patterns.override!.events[0]!.parameters;
  assert.deepEqual(overridden, { kind: "parameter-binding-v1", variant: "tight-club", values: { tune: hz(90) } });
  assert.throws(() => s(kick808()).pattern("x:missing"), (error: unknown) => error instanceof AudioCodeError && error.code === "UNKNOWN_VARIANT_NAME");
  assert.throws(() => s(kick808()).pattern("x:9"), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_VARIANT_INDEX");
  const scalar = instrument((context) => sine(context.note));
  assert.throws(() => s(scalar).pattern("x:0"), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_VARIANT_INDEX");
});

test("source banks enforce one addressing mode and lower selected entries to canonical layers", () => {
  const kick = kick808().id("bank-kick");
  const hats = hat().id("bank-hat");
  const named = bank({ kick, hats });
  assert.equal(named.addressing, "named");
  assert.deepEqual(named.entryNames, ["hats", "kick"]);
  const project = compileProjectIr(standalone(s(named).pattern("x:kick x:hats").id("bank-part")));
  assert.deepEqual(project.ir.standalone.playable!.sources.map((source) => source.pattern), ["bank-part.hats", "bank-part.kick"]);
  assert.deepEqual(Object.keys(project.ir.instruments), ["bank-hat", "bank-kick"]);

  const positional = bank(kick, hats);
  assert.deepEqual(positional.entryNames, []);
  assert.equal(compileProjectIr(standalone(s(positional).pattern("x:0 x:1"))).ir.standalone.playable!.sources.length, 2);
  assert.throws(() => s(named).pattern("x:0"), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_VARIANT_INDEX");
  assert.throws(() => s(positional).pattern("x:kick"), (error: unknown) => error instanceof AudioCodeError && error.code === "UNKNOWN_VARIANT_NAME");
  assert.throws(() => s(named).pattern("x:missing"), (error: unknown) => error instanceof AudioCodeError && error.code === "UNKNOWN_VARIANT_NAME");

  const reversed = bank({ hats, kick });
  assert.equal(
    compileProjectIr(standalone(s(reversed).pattern("x:kick x:hats").id("bank-part"))).projectHash,
    project.projectHash,
    "object insertion order is not semantic for a named bank",
  );
});

test("a trigger pattern keeps its instrument through every transform", () => {
  const layer = s(kick808().id("kick")).pattern("x ~ x ~").gain(dB(-6)).cycles(2).id("kick-part");
  const transformed = layer.fast(2).rev();
  assert.equal(transformed.instrument, layer.instrument);
  assert.equal(transformed.gainDb, -6);
  assert.equal(transformed.cycleCount, 2);
  assert.equal(layer.cycles(3).cycleCount, 3);
  assert.equal(layer.gain(dB(-2)).gainDb, -2);
  assert.throws(() => layer.cycles(0), (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_PATTERN");
  assert.throws(() => s({} as never), (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SOURCE");
});

test("a trigger pattern lowers to exact rational note onsets", () => {
  const layer = s(kick808().id("kick")).pattern("x ~ ~ x ~ ~ x ~").cycles(2).id("kick-part");
  const ir = compileProjectIr(standalone([layer])).ir;
  const pattern = ir.patterns["kick-part"]!;
  // One cycle is one bar = four beats, so the eight slots are half-beats.
  assert.deepEqual(
    pattern.events.map((event) => `${event.onset.numerator}/${event.onset.denominator}`),
    ["0/1", "3/2", "3/1", "4/1", "11/2", "7/1"],
  );
  assert.deepEqual(pattern.events.map((event) => event.occurrenceIndex), [0, 1, 2, 3, 4, 5]);
  assert(pattern.events.every((event) => event.duration.numerator === "1" && event.duration.denominator === "2"));
  // Two bars of a one-bar pattern is eight beats.
  assert.equal(ir.standalone.playable!.durationBeats.numerator, "8");

  // Lowering is deterministic, and the pattern text is semantic.
  assert.equal(compileProjectIr(standalone([layer])).projectHash, compileProjectIr(standalone([layer])).projectHash);
  assert.notEqual(
    compileProjectIr(standalone([layer])).projectHash,
    compileProjectIr(standalone([layer.pattern("x ~ x ~")])).projectHash,
  );
  // A layer that emits nothing is refused rather than rendering silence.
  assert.throws(
    () => compileProjectIr(standalone([s(hat({ decay: ms(50) }).id("h")).pattern("~ ~").id("empty")])),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_PATTERN",
  );
});

test("trigger layers and note layers mix in one project", () => {
  const drums = s(kick808().id("kick")).pattern("x ~ x ~").id("drum-part");
  const hats = s(hat({ decay: ms(40) }).id("hats")).pattern("x*4").id("hat-part");
  const ir = compileProjectIr(standalone([drums, hats])).ir;
  assert.deepEqual(Object.keys(ir.patterns).sort(), ["drum-part", "hat-part"]);
  assert.deepEqual(ir.standalone.playable!.sources.map((source) => source.pattern), ["drum-part", "hat-part"]);
});
