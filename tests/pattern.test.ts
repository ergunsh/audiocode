import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  AudioCodeError,
  Pattern,
  RAT_ZERO,
  assertRationalLimits,
  bars,
  beats,
  cat,
  cycleRange,
  cycles,
  ms,
  norm,
  pure,
  ratAdd,
  ratCmp,
  ratDiv,
  ratEq,
  ratFloor,
  ratFromNumber,
  ratLt,
  ratMul,
  ratNum,
  rational,
  seq,
  silence,
  stack,
  standalone,
} from "../packages/sdk/src/index.js";
import type { QueryContext, Rational } from "../packages/sdk/src/index.js";
import { PatternClock, tempoMap, meterMap } from "../packages/sdk/src/musical-time.js";
import { bpm } from "../packages/sdk/src/units.js";

test("mapped musical timing remains independent of query partitions through transforms", () => {
  const clock = new PatternClock({origin:rational(0),
    tempoMap:tempoMap([{at:beats(0),bpm:bpm(120)},{at:beats(4),bpm:bpm(60)},{at:beats(9),bpm:bpm(150)}]),
    meterMap:meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(8),numerator:3,denominator:4}])},"bars",1);
  const context = {clock,rootSeed:31,cycleBeats:rational(4),bpm:120};
  const source = seq(0,1,2,3);
  for (const pattern of [source.nudge(ms(700)),source.humanize({timing:ms(25),seed:17}),
    source.humanize({timing:ms(25),seed:17}).fast(2),source.nudge(ms(20)).rev(),
    source.nudge(beats(1)),source.swing(norm(.6)),source.swing(norm(.6)).slow(2),
    source.swing(norm(.6)).humanize({timing:ms(20),seed:7}).rev(),
    seq(source.humanize({timing:ms(17)}),source.nudge(ms(-21)))]) {
    const whole = pattern.query(cycleRange(-1,5),context);
    for (const split of [rational(1,3),rational(1),rational(5,2),rational(11,3)]) {
      assert.deepEqual([...pattern.query(cycleRange(-1,split),context),...pattern.query(cycleRange(split,5),context)],whole);
    }
  }
  assert.deepEqual(source.humanize({timing:ms(0)}).query(cycleRange(0,2),context).map(e => e.start),source.query(cycleRange(0,2),context).map(e => e.start));
});

test("mapped groove matches independent piecewise wall-clock offsets", () => {
  const clock = new PatternClock({origin:rational(0),
    tempoMap:tempoMap([{at:beats(0),bpm:bpm(120)},{at:beats(4),bpm:bpm(60)},{at:beats(9),bpm:bpm(150)}]),
    meterMap:meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(8),numerator:3,denominator:4}])},"bars",1);
  // These formulas do not call the SDK clock integrator or inverse.
  const beatAtBar = (bar: number) => bar < 2 ? bar*4 : 8+(bar-2)*3;
  const barAtBeat = (beat: number) => beat < 8 ? beat/4 : 2+(beat-8)/3;
  const secondsAtBeat = (beat: number) => beat < 4 ? beat*.5 : beat < 9 ? 2+(beat-4) : 7+(beat-9)*.4;
  const beatAtSeconds = (time: number) => time < 2 ? time*2 : time < 7 ? 4+(time-2) : 9+(time-7)/.4;
  for (const scale of [.5,1,2]) for (const seed of [0,7,-31]) {
    let pattern = seq(...Array.from({length:16},(_,i)=>i)).swing(norm(.58),{subdivision:4}).humanize({timing:ms(6),seed});
    let path = "root.humanize";
    if (scale < 1) {pattern=pattern.fast(1/scale);path="root.fast.humanize";}
    if (scale > 1) {pattern=pattern.slow(scale);path="root.slow.humanize";}
    const actual = pattern.query(cycleRange(-scale,4*scale),{clock});
    const expected: {time:number;slot:number}[] = [];
    for(let cycle=-2;cycle<5;cycle++) for(let slot=0;slot<16;slot++) {
      const beat=beatAtBar((cycle+slot/16)*scale);
      const odd = ((Math.floor(beat/scale*4)%2)+2)%2 === 1;
      const swung = beat+(odd?.58/8*scale:0);
      const time=secondsAtBeat(swung)+(2*grooveDraw(path,cycle,slot,seed)-1)*.006*scale;
      const bar=barAtBeat(beatAtSeconds(time));
      if(bar>=-scale&&bar<4*scale)expected.push({time,slot});
    }
    expected.sort((a,b)=>a.time-b.time);
    assert.equal(actual.length,expected.length);
    for(const [index,event] of actual.entries()) {
      assert.equal(event.value,expected[index]!.slot);
      const error=Math.abs(secondsAtBeat(beatAtBar(ratNum(event.start)))-expected[index]!.time);
      assert.ok(error<=.000001,`${scale}/${seed}/${index}: ${error}s error`);
    }
  }
});

// Shorthand exact-rational constructor for the test suite.
function r(n: number | bigint, d: number | bigint = 1): Rational {
  return rational(typeof n === "bigint" ? n : BigInt(n), typeof d === "bigint" ? d : BigInt(d));
}

function throwsCode(code: string) {
  return (error: unknown) => error instanceof AudioCodeError && error.code === code;
}

// ---------------------------------------------------------------------------
// Adjacency property helper (item 2 — the headline requirement).

// Every query result must have pairwise-distinct event ids: PatternEvent
// ids become note ids downstream, and a schedule with two notes sharing an
// id cannot pair NoteOn with NoteOff.
function assertUniqueIds(events: readonly { readonly id: string }[], label: string): void {
  const ids = events.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, `${label}: duplicate event id within one query result`);
}

function assertAdjacency(
  pattern: Pattern<unknown>,
  a: Rational,
  b: Rational,
  splits: readonly Rational[],
  context: Partial<QueryContext> | undefined,
  label: string,
): void {
  const full = pattern.query(cycleRange(a, b), context);
  assertUniqueIds(full, `${label} over [${a.n}/${a.d}, ${b.n}/${b.d})`);
  for (const m of splits) {
    if (!(ratLt(a, m) && ratLt(m, b))) continue;
    const left = pattern.query(cycleRange(a, m), context);
    const right = pattern.query(cycleRange(m, b), context);
    assertUniqueIds(left, `${label} over [${a.n}/${a.d}, ${m.n}/${m.d})`);
    assertUniqueIds(right, `${label} over [${m.n}/${m.d}, ${b.n}/${b.d})`);
    assert.deepStrictEqual(
      [...left, ...right],
      full,
      `${label}: split at ${m.n}/${m.d} over [${a.n}/${a.d}, ${b.n}/${b.d}) did not match the unsplit query`,
    );
  }
}

const SPLITS: readonly Rational[] = [
  r(-2), r(-5, 3), r(-1), r(-2, 3), r(-1, 3), r(0), r(1, 4), r(1, 3),
  r(1, 2), r(2, 3), r(7, 8), r(1), r(3, 2), r(2), r(5, 2), r(8, 3),
];

test("adjacency property: query(a,m) ++ query(m,b) === query(a,b) exactly", () => {
  const notes = "abcdefgh".split("").map((note) => ({ note, velocity: norm(0.5) }));

  const table: Array<{ name: string; pattern: Pattern<any> }> = [
    { name: "nested seq", pattern: seq(seq("a", "b"), "c", seq("d", "e", "f")) },
    { name: "stack of seqs", pattern: stack(seq("a", "b", "c", "d"), seq("x", "y")) },
    { name: "cat of seqs", pattern: cat(seq("a", "b"), seq("c", "d", "e"), pure("f")) },
    { name: "fast", pattern: seq("a", "b").fast(3) },
    { name: "slow", pattern: seq("a", "b", "c", "d").slow(2) },
    { name: "rev", pattern: seq("a", "b", "c").rev() },
    { name: "every", pattern: seq("a", "b", "c", "d").every(3, (p) => p.rev()) },
    { name: "sometimes", pattern: seq("a", "b", "c", "d", "e", "f").sometimes((p) => p.fast(2), norm(0.5)) },
    { name: "iter", pattern: seq("a", "b", "c", "d").iter(4) },
    { name: "off", pattern: seq("a", "b").off(beats(0.5), (p) => p.fast(2)) },
    { name: "degrade", pattern: seq("a", "b", "c", "d", "e", "f", "g", "h").degrade(norm(0.35)) },
    { name: "euclid", pattern: pure("x").euclid(3, 8) },
    { name: "euclid with rotation", pattern: pure("x").euclid(5, 8, 2) },
    { name: "swing", pattern: seq("a", "b", "c", "d", "e", "f", "g", "h").swing(norm(2 / 3)) },
    { name: "nudge", pattern: seq("a", "b", "c", "d").nudge(beats(0.3)) },
    { name: "humanize", pattern: seq(...notes).humanize({ timing: ms(50), velocity: norm(0.2), seed: 7 }) },
    {
      name: "fast+stack+every",
      pattern: stack(seq("a", "b"), cat(pure("c"), pure("d"))).fast(2).every(2, (p) => p.rev()),
    },
    {
      name: "euclid+off+degrade",
      pattern: pure("x").euclid(3, 8).off(cycles(0.25), (p) => p.degrade(norm(0.4))),
    },
    {
      name: "iter+swing",
      pattern: seq("a", "b", "c", "d", "e", "f", "g", "h").iter(4).swing(norm(0.5), { subdivision: 4 }),
    },
    { name: "fast/slow chain + rev", pattern: seq("a", "b", "c").fast(1.5).slow(0.75).rev() },
  ];

  // Regression coverage: a child whose own recursion can legitimately
  // return events with onset outside the exact cycle span it was queried
  // with (slow(), nudge(), off()) must still be handled correctly by every
  // cycle-iterating parent (seq, cat, euclid, rev, when-cycle via every(),
  // iter) — each must restrict the child's raw results to that span before
  // mapping coordinates into its own.
  const boundaryChild = (child: Pattern<string>): Array<{ name: string; pattern: Pattern<string> }> => [
    { name: "slow child", pattern: child.slow(2) },
    { name: "nudge child", pattern: child.nudge(beats(1.2)) },
    { name: "off child", pattern: child.off(cycles(0.3), (p) => p) },
  ];
  const wrappers: Array<{ name: string; wrap: (c: Pattern<string>) => Pattern<string> }> = [
    { name: "seq", wrap: (c) => seq(c, "b") },
    { name: "cat", wrap: (c) => cat(c, pure("b")) },
    { name: "euclid", wrap: (c) => c.euclid(3, 8) },
    { name: "rev", wrap: (c) => c.rev() },
    { name: "when-cycle (every)", wrap: (c) => c.every(3, (p) => p) },
    { name: "iter", wrap: (c) => c.iter(4) },
  ];
  for (const wrapper of wrappers) {
    for (const { name: childName, pattern: child } of boundaryChild(pure("a"))) {
      table.push({ name: `${wrapper.name} wrapping ${childName}`, pattern: wrapper.wrap(child) });
    }
  }

  for (const { name, pattern } of table) {
    assertAdjacency(pattern, r(-3), r(3), SPLITS, undefined, name);
    assertAdjacency(pattern, r(0), r(1), [r(1, 3), r(1, 2), r(2, 3)], undefined, `${name} [0,1)`);
    assertAdjacency(pattern, r(-1, 2), r(3, 2), [r(0), r(1, 3), r(1)], undefined, `${name} [-1/2,3/2)`);
  }
});

// ---------------------------------------------------------------------------
// Regression: cycle-iterating nodes must restrict a child's raw results to
// the exact span the child was queried with before mapping coordinates, and
// PatternEvent ids must be unique within one query result (both filed
// against slice A1's first review round).

test("regression: seq/cat do not leak a child's foreign-cycle events across cycle boundaries", () => {
  const slowInSeq = seq(pure("a").slow(2), pure("b"));
  const full = slowInSeq.query(cycleRange(r(0), r(2)));
  const combined = [...slowInSeq.query(cycleRange(r(0), r(1))), ...slowInSeq.query(cycleRange(r(1), r(2)))];
  assert.deepStrictEqual(combined, full);
  assert.equal(full.length, 3); // not 4: no spurious event from slow()'s widened child cycle
  assertUniqueIds(full, "slowInSeq");

  // nudge() takes Ms | Beats; beats(1.2) is the same 0.3-cycle offset at the
  // default cycleBeats = 4 used by these standalone queries.
  const shifted = seq(pure("a").nudge(beats(1.2)), pure("b"));
  const fullShifted = shifted.query(cycleRange(r(0), r(2)));
  const combinedShifted = [
    ...shifted.query(cycleRange(r(0), r(1))),
    ...shifted.query(cycleRange(r(1), r(2))),
  ];
  assert.deepStrictEqual(combinedShifted, fullShifted);
  assertUniqueIds(fullShifted, "shifted seq");

  const catDup = cat(pure("a").nudge(beats(-1.2)), pure("b"));
  const catEvents = catDup.query(cycleRange(r(0), r(2)));
  assert.equal(catEvents.length, 2); // not a duplicate leaf event from both cycle 0 and cycle 1
  assertUniqueIds(catEvents, "catDup");
});

test("regression: iter produces unique public ids even when a leaf-local id repeats at different final coordinates", () => {
  const events = pure("a").iter(2).query(cycleRange(r(0), r(4)));
  assert.equal(events.length, 4);
  assertUniqueIds(events, "pure('a').iter(2)");
  // exact coordinates from the reported reproduction
  assert.deepStrictEqual(
    events.map((e) => [e.start, e.end]),
    [
      [r(0), r(1)],
      [r(3, 2), r(5, 2)],
      [r(2), r(3)],
      [r(7, 2), r(9, 2)],
    ],
  );
});

// ---------------------------------------------------------------------------
// 1. Basic coordinate exactness for pure/silence/seq/stack/cat.

test("pure emits one event filling every cycle, including negative cycles", () => {
  const events = pure("x").query(cycleRange(r(-2), r(2)));
  assert.equal(events.length, 4);
  assert.deepStrictEqual(
    events.map((e) => [e.start, e.end, e.value]),
    [
      [r(-2), r(-1), "x"],
      [r(-1), r(0), "x"],
      [r(0), r(1), "x"],
      [r(1), r(2), "x"],
    ],
  );
});

test("silence produces no events over any span", () => {
  assert.deepStrictEqual(silence.query(cycleRange(r(-5), r(5))), []);
});

test("seq divides each cycle into equal slots in declaration order", () => {
  const events = seq("a", "b", "c", "d").query(cycleRange(r(0), r(1)));
  assert.deepStrictEqual(
    events.map((e) => [e.start, e.end, e.value]),
    [
      [r(0), r(1, 4), "a"],
      [r(1, 4), r(1, 2), "b"],
      [r(1, 2), r(3, 4), "c"],
      [r(3, 4), r(1), "d"],
    ],
  );
});

test("cat alternates one item per cycle by declaration order, floor-mod for negatives", () => {
  const events = cat(pure("a"), pure("b"), pure("c")).query(cycleRange(r(-4), r(4)));
  const expected = [-4, -3, -2, -1, 0, 1, 2, 3].map((i) => "abc"[((i % 3) + 3) % 3]);
  assert.deepStrictEqual(events.map((e) => e.value), expected);
  assert.deepStrictEqual(events.map((e) => e.start), [-4, -3, -2, -1, 0, 1, 2, 3].map((i) => r(i)));
});

test("stack unions all children over the same requested span", () => {
  const events = stack(pure("a"), pure("b"), seq("c", "d")).query(cycleRange(r(0), r(1)));
  assert.equal(events.length, 4);
  assert.deepStrictEqual(
    events.map((e) => `${e.start.n}/${e.start.d}:${String(e.value)}`).sort(),
    ["0/1:a", "0/1:b", "0/1:c", "1/2:d"].sort(),
  );
});

// ---------------------------------------------------------------------------
// 3. Query-start independence.

test("query results are independent of query start / how a range is partitioned", () => {
  const pattern = stack(seq("a", "b", "c"), cat(pure("x"), pure("y")))
    .fast(2)
    .every(3, (p) => p.rev())
    .off(beats(0.5), (p) => p.degrade(norm(0.4)));

  const whole = pattern.query(cycleRange(r(0), r(4)));
  const sub = whole.filter((e) => ratCmp(e.start, r(2)) >= 0 && ratLt(e.start, r(3)));
  const direct = pattern.query(cycleRange(r(2), r(3)));
  assert.deepStrictEqual(direct, sub);
});

// ---------------------------------------------------------------------------
// 4. Determinism.

test("determinism: repeated queries deep-equal; rootSeed changes randomized output; .seed() reproduces", () => {
  const pattern = seq("a", "b", "c", "d", "e", "f", "g", "h").degrade(norm(0.5));
  const range = cycleRange(r(0), r(4));

  const first = pattern.query(range);
  const second = pattern.query(range);
  assert.deepStrictEqual(first, second);

  const withSeed0 = pattern.query(range, { rootSeed: 0 });
  const withSeed1 = pattern.query(range, { rootSeed: 1 });
  assert.notDeepStrictEqual(withSeed0, withSeed1);

  const seededA = seq("a", "b", "c", "d", "e", "f", "g", "h").degrade(norm(0.5)).seed(42);
  const seededB = seq("a", "b", "c", "d", "e", "f", "g", "h").degrade(norm(0.5)).seed(42);
  const resultA = seededA.query(range, { rootSeed: 999 });
  const resultB = seededB.query(range, { rootSeed: 12345 });
  assert.deepStrictEqual(resultA, resultB);
});

// ---------------------------------------------------------------------------
// 5. degrade-by / undegrade-by partition the base exactly.

test("degrade-by(p) and undegrade-by(p) partition the base exactly for several p", () => {
  // A pattern whose own leaf ids are already unique within a single query
  // (fast() is a clean bijective coordinate scaling: each integer child
  // cycle is visited at most once, so there is no source of id collision to
  // confound the disjointness assertions below).
  const base = seq("a", "b", "c", "d", "e", "f", "g", "h").fast(3);
  const range = cycleRange(r(-3), r(3));
  // Sort key: (start asc, coordinates/value) — used to compare multisets of
  // events by content rather than by id. degrade-by/undegrade-by wrapping
  // `base` changes the recursion path prefix relative to querying `base`
  // directly (by design — API reference §5.3/§21: different branches never
  // collide), so ids legitimately differ from base.query()'s own ids; what
  // must match is the set of (coordinates, value) pairs.
  const key = (e: { start: Rational; end: Rational; value: unknown }) =>
    `${e.start.n}/${e.start.d}-${e.end.n}/${e.end.d}:${JSON.stringify(e.value)}`;

  const baseEvents = base.query(range);
  const baseKeys = baseEvents.map(key).sort();

  for (const p of [0.1, 0.25, 0.5, 0.75, 0.9]) {
    const kept = new Pattern<string>({ kind: "degrade-by", probability: p, child: base._node });
    const dropped = new Pattern<string>({ kind: "undegrade-by", probability: p, child: base._node });
    const keptEvents = kept.query(range);
    const droppedEvents = dropped.query(range);

    assert.equal(keptEvents.length + droppedEvents.length, baseEvents.length, `count mismatch at p=${p}`);

    // kept and dropped share the same operator path (both wrap the same
    // child at the same site), so they draw the identical uniform() value
    // per event id and must be disjoint by id.
    const keptIds = new Set(keptEvents.map((e) => e.id));
    const droppedIds = new Set(droppedEvents.map((e) => e.id));
    for (const id of keptIds) assert.ok(!droppedIds.has(id), `id ${id} kept by both at p=${p}`);
    assert.equal(keptIds.size, keptEvents.length, `duplicate id within kept at p=${p}`);
    assert.equal(droppedIds.size, droppedEvents.length, `duplicate id within dropped at p=${p}`);

    // union, by content, reconstructs the base's own event set exactly.
    const unionKeys = [...keptEvents, ...droppedEvents].map(key).sort();
    assert.deepStrictEqual(unionKeys, baseKeys, `union !== base content at p=${p}`);
  }
});

// ---------------------------------------------------------------------------
// 6. Euclid onset sets.

function euclidOnsets(pulses: number, steps: number, rotation = 0): number[] {
  const events = pure("x").euclid(pulses, steps, rotation).query(cycleRange(r(0), r(1)));
  return events.map((e) => Math.round(ratNum(ratMul(e.start, r(steps)))));
}

test("euclid produces the documented onset sets, rotation, and edge cases", () => {
  assert.deepStrictEqual(euclidOnsets(3, 8), [0, 3, 6]);
  assert.deepStrictEqual(euclidOnsets(5, 8), [0, 2, 4, 5, 7]);
  assert.deepStrictEqual(euclidOnsets(0, 8), []);
  assert.deepStrictEqual(euclidOnsets(8, 8), [0, 1, 2, 3, 4, 5, 6, 7]);

  const base = euclidOnsets(3, 8, 0);
  const rotated = euclidOnsets(3, 8, 1);
  const expected = base.map((o) => (((o - 1) % 8) + 8) % 8).sort((a, b) => a - b);
  assert.deepStrictEqual(rotated, expected);

  assert.throws(() => pure("x").euclid(-1, 8), throwsCode("INVALID_PATTERN"));
  assert.throws(() => pure("x").euclid(9, 8), throwsCode("INVALID_PATTERN"));
  assert.throws(() => pure("x").euclid(1, 0), throwsCode("INVALID_PATTERN"));
});

// ---------------------------------------------------------------------------
// 7. rev is an involution on onsets; fast/slow round-trips.

test("rev is an involution on onsets within a cycle; fast(k).slow(k) round-trips coordinates", () => {
  const pattern = seq("a", "b", "c", "d", "e");
  const original = pattern.query(cycleRange(r(0), r(3)));
  const doubleRev = pattern.rev().rev().query(cycleRange(r(0), r(3)));
  assert.deepStrictEqual(
    doubleRev.map((e) => [e.start, e.end, e.value]),
    original.map((e) => [e.start, e.end, e.value]),
  );

  const roundTrip = pattern.fast(2).slow(2).query(cycleRange(r(-2), r(3)));
  const direct = pattern.query(cycleRange(r(-2), r(3)));
  assert.deepStrictEqual(
    roundTrip.map((e) => [e.start, e.end, e.value]),
    direct.map((e) => [e.start, e.end, e.value]),
  );
});

// ---------------------------------------------------------------------------
// 8. swing exactness.

test("swing(norm(0)) is identity; swing(norm(2/3)) delays every odd 8th by the documented amount", () => {
  const pattern = seq("a", "b", "c", "d", "e", "f", "g", "h");
  const base = pattern.query(cycleRange(r(0), r(1)));

  const straight = pattern.swing(norm(0)).query(cycleRange(r(0), r(1)));
  assert.deepStrictEqual(
    straight.map((e) => [e.start, e.end]),
    base.map((e) => [e.start, e.end]),
  );

  const amount = norm(2 / 3);
  const swung = pattern.swing(amount).query(cycleRange(r(0), r(1)));
  assert.equal(swung.length, base.length);

  const cycleBeats = r(4);
  const subdivision = r(2);
  const delayBeats = ratDiv(ratMul(ratFromNumber(amount.value), ratDiv(r(2), subdivision)), r(4));
  const delayCycles = ratDiv(delayBeats, cycleBeats);

  for (let i = 0; i < base.length; i += 1) {
    const baseEvent = base[i];
    const swungEvent = swung[i];
    if (!baseEvent || !swungEvent) throw new Error("unreachable");
    const beatPos = ratMul(baseEvent.start, cycleBeats);
    const stepIndex = ratFloor(ratMul(beatPos, subdivision));
    const odd = (((stepIndex % 2n) + 2n) % 2n) === 1n;
    const expectedStart = odd ? ratAdd(baseEvent.start, delayCycles) : baseEvent.start;
    const expectedEnd = odd ? ratAdd(baseEvent.end, delayCycles) : baseEvent.end;
    assert.ok(ratEq(swungEvent.start, expectedStart), `swing start mismatch at step ${i}`);
    assert.ok(ratEq(swungEvent.end, expectedEnd), `swing end mismatch at step ${i}`);
  }
});

// ---------------------------------------------------------------------------
// 9. nudge/off signed direction and exact-once boundary crossing.

test("decimal nudges and beat offsets keep their authored fractions", () => {
  const source = pure("x");
  const span = cycleRange(0, 1);
  assert.deepEqual(source.nudge(beats(.0375)).query(span)[0]!.start, r(3, 320));
  assert.deepEqual(source.off(beats(.105), p => p).query(span)[1]!.start, r(21, 800));
  assert.deepEqual(source.nudge(beats(-.0375)).query(cycleRange(-1, 0))[0]!.start, r(-3, 320));
  assert.deepEqual(source.nudge(ms(.1)).query(span)[0]!.start, r(1, 20000));
  assert.deepEqual(source.nudge(beats(1e-7)).query(span)[0]!.start, r(1, 40000000));
  assert.throws(() => source.nudge(beats(1e-20)), throwsCode("PATTERN_RESOURCE_LIMIT"));
});

test("nudge/off are signed (positive later, negative earlier) and cross boundaries exactly once", () => {
  const positive = pure("x").nudge(beats(2)).query(cycleRange(r(0), r(1)));
  assert.equal(positive.length, 1);
  assert.ok(ratEq(positive[0]!.start, r(1, 2)));

  const negative = pure("x").nudge(beats(-2)).query(cycleRange(r(-1), r(0)));
  assert.equal(negative.length, 1);
  assert.ok(ratEq(negative[0]!.start, r(-1, 2)));

  // pure() emits an onset at every integer cycle; +0.5 cycle nudge moves each
  // onset from c to c + 0.5, which always lands in the *same* cycle's span —
  // still, verify it is captured exactly once when the two adjacent output
  // windows are queried separately and combined.
  const nudged = pure("x").nudge(beats(2));
  const spanOne = nudged.query(cycleRange(r(0), r(1)));
  const spanTwo = nudged.query(cycleRange(r(1), r(2)));
  const combinedDirect = nudged.query(cycleRange(r(0), r(2)));
  assert.deepStrictEqual([...spanOne, ...spanTwo], combinedDirect);
  assert.equal(combinedDirect.length, 2);

  // an onset nudged exactly across an integer cycle boundary appears in the
  // later span exactly once (not zero, not twice). Default cycleBeats is 4,
  // so beats(4) is exactly one full cycle.
  // pure() fires every cycle, so any window always has *some* event; track
  // the specific event whose pre-shift onset was cycle 0 (post-shift onset
  // exactly 1) by id, and confirm it appears in the later window exactly
  // once and not at all in the earlier window.
  const boundaryNudge = pure("x").nudge(beats(4)); // shifts onset c -> c + 1 exactly
  const wide = boundaryNudge.query(cycleRange(r(-1), r(3)));
  const boundaryEvent = wide.find((e) => ratEq(e.start, r(1)));
  assert.ok(boundaryEvent, "expected a nudged event with onset exactly 1");
  const before = boundaryNudge.query(cycleRange(r(0), r(1)));
  const after = boundaryNudge.query(cycleRange(r(1), r(2)));
  assert.equal(before.some((e) => e.id === boundaryEvent!.id), false);
  assert.equal(after.filter((e) => e.id === boundaryEvent!.id).length, 1);

  const off = pure("x").off(beats(2), (p) => p);
  const offEvents = off.query(cycleRange(r(0), r(1)));
  assert.equal(offEvents.length, 2);
  assert.deepStrictEqual(
    offEvents.map((e) => e.start).sort((a, b) => ratCmp(a, b)),
    [r(0), r(1, 2)],
  );
});

// ---------------------------------------------------------------------------
// 10. Rational unit tests.

test("rational: exactness, gcd reduction, sign normalization, negative floor, resource limits", () => {
  const tenth = ratFromNumber(0.1);
  assert.equal(tenth.n.toString(), "3602879701896397");
  assert.equal(tenth.d.toString(), "36028797018963968");
  assert.equal(ratNum(tenth), 0.1);

  assert.deepStrictEqual(rational(6n, 8n), r(3, 4));
  assert.deepStrictEqual(rational(-6n, 8n), r(-3, 4));
  assert.deepStrictEqual(rational(6n, -8n), r(-3, 4));
  assert.deepStrictEqual(rational(-6n, -8n), r(3, 4));
  assert.deepStrictEqual(rational(0n, 5n), RAT_ZERO);

  assert.equal(ratFloor(r(-1, 2)), -1n);
  assert.equal(ratFloor(r(1, 2)), 0n);
  assert.equal(ratFloor(r(-3)), -3n);
  assert.equal(ratFloor(r(-7, 2)), -4n);
  assert.equal(ratFloor(r(7, 2)), 3n);

  assert.throws(() => rational(1n, 0n), throwsCode("INVALID_UNIT_VALUE"));
  assert.throws(() => assertRationalLimits(rational(2n ** 100n, 1n), "test"), throwsCode("PATTERN_RESOURCE_LIMIT"));
  assert.throws(() => assertRationalLimits(rational(1n, 2n ** 100n), "test"), throwsCode("PATTERN_RESOURCE_LIMIT"));
  assert.doesNotThrow(() => assertRationalLimits(rational(1n, 1n), "test"));
});

// ---------------------------------------------------------------------------
// 11. Resource limit guards against hangs.

test("resource limit: an excessive fast() throws PATTERN_RESOURCE_LIMIT rather than hanging", () => {
  assert.throws(() => pure(1).fast(1e7).query(cycleRange(r(0), r(1))), throwsCode("PATTERN_RESOURCE_LIMIT"));
});

// ---------------------------------------------------------------------------
// Additional coverage: humanize velocity/timing and bounds validation.

test("humanize adjusts timing within bounds and clamps/skips velocity for non-carrier values", () => {
  const notePattern = seq({ note: "a", velocity: norm(0.5) }, { note: "b", velocity: norm(0.5) })
    .humanize({ timing: ms(100), velocity: norm(1), seed: 3 });
  const events = notePattern.query(cycleRange(r(0), r(4)));
  for (const e of events) {
    const value = e.value as { note: string; velocity: { unit: string; value: number } };
    assert.ok(value.velocity.value >= 0 && value.velocity.value <= 1);
  }

  // must not crash on non-object / non-velocity-carrying values
  const scalarPattern = seq(1, 2, 3).humanize({ timing: ms(20), velocity: norm(0.5) });
  assert.doesNotThrow(() => scalarPattern.query(cycleRange(r(0), r(4))));
});

test("sometimes(fn, 0) never applies fn; sometimes(fn, 1) always applies fn", () => {
  const base = seq("a", "b", "c", "d");
  const range = cycleRange(r(0), r(3));
  const never = base.sometimes((p) => p.rev(), norm(0));
  const always = base.sometimes((p) => p.rev(), norm(1));
  assert.deepStrictEqual(
    never.query(range).map((e) => [e.start, e.end, e.value]),
    base.query(range).map((e) => [e.start, e.end, e.value]),
  );
  assert.deepStrictEqual(
    always.query(range).map((e) => [e.start, e.end, e.value]),
    base.rev().query(range).map((e) => [e.start, e.end, e.value]),
  );
});

test("invalid pattern construction is rejected with structured errors", () => {
  assert.throws(() => seq(), throwsCode("INVALID_PATTERN"));
  assert.throws(() => stack(), throwsCode("INVALID_PATTERN"));
  assert.throws(() => cat(), throwsCode("INVALID_PATTERN"));
  assert.throws(() => pure("x").fast(0), throwsCode("INVALID_PATTERN"));
  assert.throws(() => pure("x").fast(-1), throwsCode("INVALID_PATTERN"));
  assert.throws(() => pure("x").slow(0), throwsCode("INVALID_PATTERN"));
  assert.throws(() => pure("x").every(0, (p) => p), throwsCode("INVALID_PATTERN"));
  assert.throws(() => pure("x").every(1.5, (p) => p), throwsCode("INVALID_PATTERN"));
  assert.throws(() => pure("x").iter(0), throwsCode("INVALID_PATTERN"));
  assert.throws(() => pure("x").id("9bad"), throwsCode("INVALID_ID"));
  assert.throws(() => bars(1, 1), throwsCode("INVALID_TIME_RANGE"));
  assert.throws(() => beats(1, 1), throwsCode("INVALID_TIME_RANGE"));
  assert.throws(() => cycleRange(r(1), r(1)), throwsCode("INVALID_TIME_RANGE"));
});

test("a pattern is not renderable yet and says so as a structured error", () => {
  assert.throws(
    () => standalone(seq(pure("a"), pure("b")) as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "UNSUPPORTED_SOURCE",
  );
});

test("query() results are frozen and immutable", () => {
  const events = seq("a", "b").query(cycleRange(r(0), r(1)));
  assert.ok(Object.isFrozen(events[0]));
});

// PR-3 reference: reconstruct the documented coordinate-keyed draw for an
// ordinary sixteen-slot program, independently of the jitter quantizer.
function grooveDraw(path: string, cycle: number, slot: number, seed: number): number {
  const leaf = `e${createHash("sha256").update(`${path}.swing.seq.${slot}.atom|${cycle}/1|${cycle + 1}/1`).digest("hex").slice(0, 16)}`;
  const bytes = createHash("sha256").update(`${seed}|structural|${path}|${leaf}|0`).digest();
  return Number(bytes.readBigUInt64BE()) / 2 ** 64;
}

test("groove timing composes with swing within one microsecond, including enclosing time scales", () => {
  for (const bpmValue of [0.125, 88, 120, 127.5, 137, 999.25]) {
    for (const scale of [0.5, 1, 4, 1024]) {
      for (const seed of [0, 7, -31]) {
        let pattern = seq(...Array.from({ length: 16 }, (_, index) => index))
          .swing(norm(0.58), { subdivision: 4 }).humanize({ timing: ms(6), seed });
        let path = "root.humanize";
        if (scale > 1) { pattern = pattern.slow(scale); path = "root.slow.humanize"; }
        if (scale < 1) { pattern = pattern.fast(1 / scale); path = "root.fast.humanize"; }
        const actual = pattern.query(cycleRange(-scale, 3 * scale), { bpm: bpmValue });
        const reference: Array<{ start: number; end: number; slot: number }> = [];
        for (let cycle = -2; cycle <= 3; cycle++) for (let slot = 0; slot < 16; slot++) {
          const offset = (2 * grooveDraw(path, cycle, slot, seed) - 1) * 0.006 * bpmValue / 240;
          const start = (cycle + slot / 16 + (slot % 2 ? 0.58 / 32 : 0) + offset) * scale;
          const end = start + scale / 16;
          if (start >= -scale && start < 3 * scale) reference.push({ start, end, slot });
        }
        reference.sort((a, b) => a.start - b.start);
        assert.equal(actual.length, reference.length, `${bpmValue}/${scale}/${seed}: reference event count`);
        for (const [index, event] of actual.entries()) {
          const expected = reference[index]!;
          assert.equal(event.value, expected.slot);
          for (const endpoint of ["start", "end"] as const) {
            const errorSeconds = Math.abs(ratNum(event[endpoint]) - expected[endpoint]) * 240 / bpmValue;
            assert.ok(errorSeconds <= 0.000001, `${bpmValue}/${scale}/${seed}/${index}: ${errorSeconds}s timing error`);
          }
          assertRationalLimits(event.start, "groove test start");
          assertRationalLimits(event.end, "groove test end");
        }
        const split = pattern.query(cycleRange(scale / 3, 3 * scale), { bpm: bpmValue });
        const first = pattern.query(cycleRange(-scale, scale / 3), { bpm: bpmValue });
        assert.deepEqual([...first, ...split], actual);
        assertUniqueIds(actual, "groove reference");
      }
    }
  }
});

test("groove keeps unaffected event identities and velocity-only data pinned to PR-2", () => {
  const pins = {
    swing: "9a1c93259392439a044fb52bb6197467e13bd1ca0004110d41d31a00b4893e32",
    velocity: "bda134bb6682a4fc01c0862f1f0e91bec1ab57c3e29f7b3197d88590edfd5bf5",
    "swing-velocity": "82abcc61313acbd2c39b869fb67e33a2fce948105c1cfd18492d9a0efaa0c18d",
  };
  // Generated by this ordinary program using committed PR-2 pattern source
  // 666330d, with its unchanged units/rational modules; hash of serialized
  // query evidence, not an alternative SDK semantic identity serializer.
  for (const [kind, hash] of Object.entries(pins)) {
    let pattern = seq(...Array.from({ length: 16 }, (_, index) => ({ index, velocity: norm(0.5) })));
    if (kind.startsWith("swing")) pattern = pattern.swing(norm(0.58), { subdivision: 4 });
    if (kind.includes("velocity")) pattern = pattern.humanize({ velocity: norm(0.22), seed: 7 });
    const events = pattern.query(cycleRange(-1, 3), { bpm: 88 });
    const serialized = JSON.stringify(events, (_, value: unknown) => typeof value === "bigint" ? value.toString() : value);
    assert.equal(createHash("sha256").update(serialized).digest("hex"), hash);
  }
});

test("groove matrix retains signed offsets, Euclidean/polymetric and half-open query invariants", () => {
  const source = seq(...Array.from({ length: 16 }, (_, index) => ({ index, velocity: norm(0.5) })));
  const groove = source.swing(norm(0.5), { subdivision: 4 }).humanize({ timing: ms(6), velocity: norm(0.22), seed: 7 });
  const euclidean = pure({ index: 0, velocity: norm(0.5) }).euclid(5, 7, 2)
    .swing(norm(0.5), { subdivision: 4 }).humanize({ timing: ms(6), velocity: norm(0.22), seed: 7 });
  const cases = [groove, groove.nudge(beats(0.125)), groove.nudge(beats(-0.125)),
    groove.nudge(ms(5)), groove.nudge(ms(-12)), groove.off(cycles(-0.25), p => p.fast(2)),
    euclidean, stack(groove, euclidean), seq(groove, euclidean),
    groove.euclid(3, 5), groove.every(3, p => p.fast(1.5)), groove.rev()];
  for (const bpmValue of [88, 120, 127.5, 137]) for (const [index, pattern] of cases.entries()) {
    assertAdjacency(pattern, r(-1), r(3), [r(-1, 3), r(0), r(1, 7), r(2)], { bpm: bpmValue }, `${index}/${bpmValue}`);
    const full = pattern.query(cycleRange(-1, 3), { bpm: bpmValue });
    const event = full[Math.floor(full.length / 2)]!;
    assert.ok(pattern.query(cycleRange(event.start, ratAdd(event.start, r(1, 1000))), { bpm: bpmValue }).some(e => e.id === event.id));
    assert.ok(!pattern.query(cycleRange(ratAdd(event.start, r(-1, 1000)), event.start), { bpm: bpmValue }).some(e => e.id === event.id));
  }
  // Very slow clocks that cannot meet the declared quantum inside signed-64
  // rationals still fail structurally; general arithmetic is never rounded.
  assert.throws(() => source.humanize({ timing: ms(6) }).query(cycleRange(0, 1), { bpm: 1e-20 }), throwsCode("PATTERN_RESOURCE_LIMIT"));
  assert.deepEqual(source.humanize({ timing: ms(0.0000001), seed: 7 }).query(cycleRange(-1, 2)),
    source.humanize({ timing: ms(0), seed: 7 }).query(cycleRange(-1, 2)),
    "sub-tick jitter clamps to zero instead of exceeding its authored bound");
});
