import type { PatternClock } from "./musical-time.js";
import { Control } from "./controls.js";
import { patternControlSpec, type PatternControlOptions } from "./pattern-control.js";
// Rational time + pattern algebra core (system design §13.3, §19; API
// reference §5.3, §20, §22, §23).
//
// NORMATIVE HALF-OPEN SPAN CONTRACT: every span passed to or returned from
// `query()` is half-open `[start, end)` in rational cycle coordinates. A
// query over `[a, b)` returns exactly those events whose ONSET satisfies
// `a <= start < b`. Events are never split, clipped, or duplicated — each
// carries its full `[start, end)` even when `end` exceeds `b` or `start`
// precedes `a`. This is what makes `query(a, m) ++ query(m, b) === query(a,
// b)` hold exactly for any split point `m`, including non-integer ones and
// negative spans, and it is why `query()` is independent of the caller's
// choice of query start or how a larger range was partitioned into several
// queries.
//
// Every per-node query below is implemented as a pure function of its input
// span. Node types that iterate whole integer cycles (seq, cat, euclid,
// iter, rev, when-cycle) query each child over the exact span the child was
// asked for — but a child is NOT guaranteed to only return events whose
// onset lies inside that span (slow(), shift()/nudge(), off(), swing(), and
// humanize() all legitimately hand their own child a *different*, wider or
// rescaled span and return whatever comes back, deferring their own
// trimming to this same rule one level up). So every cycle-iterating node
// MUST restrict a child's raw results to onset within the exact span it
// queried that child with, via the shared `restrictToSpan` helper, BEFORE
// applying its own coordinate mapping — otherwise a foreign-cycle event
// leaks in, gets remapped into the wrong cycle's coordinates, and a
// differently split query disagrees with an unsplit one. `rev` restricts
// twice: once on the child's raw onset (as every cycle-iterating node must)
// and again after reversal, because reversing an event whose `end` exceeds
// `c+1` produces an onset before `c`. Node types whose transform can pull an
// event's onset across the query boundary in a single pass (swing,
// humanize) instead widen the span they hand to their child by the
// transform's worst-case magnitude and rely on the single filter-and-sort
// pass in `Pattern.query()` to trim the result — that is sound for them
// specifically because they make one call to their child and apply one
// coordinate map to everything it returns, so there is no second iteration
// that could independently re-derive the same foreign event at different
// coordinates.
//
// No node keeps or mutates state across calls, and randomness is derived
// structurally (root seed, random stream id, operator path, leaf-local
// event id / cycle key) rather than from call order, so two ways of
// partitioning the same query always agree exactly. The leaf-local id used
// internally for that random-key derivation is carried unchanged through
// every transform (this is what makes `degrade-by`/`undegrade-by` partition
// exactly) and is NOT the public event id: `Pattern.query()`'s final pass
// mixes each event's final `(start, end)` into its leaf-local id to produce
// the public id, so that two events which happen to share a leaf-local id
// (a cycle-iterating node's outputs for different `c` occupy disjoint onset
// ranges, but the same underlying leaf can still be reached at different
// final coordinates through `iter`'s fractional rotation, for example) are
// still unique within any one query result — a property the timeline/note
// scheduler depends on to pair NoteOn with NoteOff.

import { createHash } from "node:crypto";
import type { Bars, Beats, Cycles, Ms, Norm } from "./units.js";
import { AudioCodeError, norm } from "./units.js";
import type { Rational, RationalJson } from "./rational.js";
import {
  RAT_ONE,
  RAT_ZERO,
  assertRationalLimits,
  ratAdd,
  ratCmp,
  ratDiv,
  ratFloor,
  ratFromJson,
  ratFromNumber,
  ratGte,
  ratIsInt,
  ratLt,
  ratMul,
  ratSub,
  ratToJson,
  rational,
} from "./rational.js";

// Reused verbatim from graph.ts's public-ID convention; not imported across
// the packages/sdk module cycle (graph.ts does not export it).
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
function validateId(name: string): void {
  if (!ID_PATTERN.test(name)) throw new AudioCodeError("INVALID_ID", `invalid public ID: ${name}`);
}

const MAX_EVENTS = 100_000;

// ---------------------------------------------------------------------------
// Canonical pattern AST — this IS the serialized pattern IR. Keep it
// JSON-serializable with only strings/numbers/booleans/arrays/objects and
// `ratToJson` rationals; later slices put it straight into the project IR
// and hash it, so object keys are always constructed in a fixed order.

export type OffsetUnit = "cycles" | "beats" | "ms";
export interface OffsetJson {
  readonly unit: OffsetUnit;
  readonly value: RationalJson;
}

export type PatternNodeIr =
  | { readonly kind: "silence" }
  | { readonly kind: "atom"; readonly value: unknown }
  | { readonly kind: "seq"; readonly children: readonly PatternNodeIr[] }
  | { readonly kind: "stack"; readonly children: readonly PatternNodeIr[] }
  | { readonly kind: "cat"; readonly children: readonly PatternNodeIr[] }
  | { readonly kind: "fast"; readonly amount: RationalJson; readonly child: PatternNodeIr }
  | { readonly kind: "slow"; readonly amount: RationalJson; readonly child: PatternNodeIr }
  | { readonly kind: "rev"; readonly child: PatternNodeIr }
  | { readonly kind: "shift"; readonly amount: OffsetJson; readonly child: PatternNodeIr }
  | { readonly kind: "when-cycle"; readonly modulus: number; readonly remainder: number; readonly base: PatternNodeIr; readonly transformed: PatternNodeIr }
  | { readonly kind: "degrade-by"; readonly probability: number; readonly child: PatternNodeIr }
  | { readonly kind: "undegrade-by"; readonly probability: number; readonly child: PatternNodeIr }
  | { readonly kind: "euclid"; readonly pulses: number; readonly steps: number; readonly rotation: number; readonly child: PatternNodeIr }
  | { readonly kind: "iter"; readonly n: number; readonly child: PatternNodeIr }
  | { readonly kind: "swing"; readonly amount: number; readonly subdivision: number; readonly child: PatternNodeIr }
  | { readonly kind: "humanize"; readonly timingMs: number; readonly velocity: number; readonly seed: number | null; readonly child: PatternNodeIr }
  | { readonly kind: "nudge"; readonly amount: OffsetJson; readonly child: PatternNodeIr }
  | { readonly kind: "seed"; readonly seed: number; readonly child: PatternNodeIr }
  | { readonly kind: "set-parameter"; readonly name: string; readonly value: PatternNodeIr; readonly child: PatternNodeIr };

// ---------------------------------------------------------------------------
// Public query types

export interface CycleRange {
  readonly kind: "cycle-range";
  readonly start: Rational;
  readonly end: Rational;
}

export function cycleRange(start: Rational | number, end: Rational | number): CycleRange {
  const startRat = typeof start === "number" ? ratFromNumber(start) : start;
  const endRat = typeof end === "number" ? ratFromNumber(end) : end;
  if (!ratLt(startRat, endRat)) {
    throw new AudioCodeError("INVALID_TIME_RANGE", "cycle range end must be greater than start");
  }
  return Object.freeze({ kind: "cycle-range" as const, start: startRat, end: endRat });
}

export interface PatternEvent<T> {
  readonly id: string;
  readonly start: Rational;
  readonly end: Rational;
  readonly value: T;
}

export interface QueryContext {
  readonly rootSeed: number;
  readonly cycleBeats: Rational;
  readonly bpm: number;
  /** Internal placement clock supplied by project lowering. */
  readonly clock?: PatternClock;
}

const DEFAULT_CYCLE_BEATS: Rational = rational(4n);

function resolveContext(context: Partial<QueryContext> | undefined): QueryContext {
  const rootSeed = context?.rootSeed ?? 0;
  if (!Number.isSafeInteger(rootSeed)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "rootSeed must be a safe integer", { rootSeed });
  }
  const cycleBeats = context?.cycleBeats ?? DEFAULT_CYCLE_BEATS;
  const bpm = context?.bpm ?? 120;
  if (!Number.isFinite(bpm) || bpm <= 0) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "bpm must be a positive finite number", { bpm });
  }
  return { rootSeed, cycleBeats, bpm, ...(context?.clock ? { clock: context.clock } : {}) };
}

// ---------------------------------------------------------------------------
// Internal query engine

interface RSpan {
  readonly start: Rational;
  readonly end: Rational;
}

interface RawEvent {
  readonly id: string;
  readonly start: Rational;
  readonly end: Rational;
  readonly value: unknown;
}

interface Budget {
  count: number;
}

function chargeBudget(budget: Budget): void {
  budget.count += 1;
  if (budget.count > MAX_EVENTS) {
    throw new AudioCodeError("PATTERN_RESOURCE_LIMIT", `pattern query exceeded ${MAX_EVENTS} events`, { limit: MAX_EVENTS });
  }
}

interface RecurCtx {
  readonly ctx: QueryContext;
  readonly randomStreamId: string;
  readonly budget: Budget;
  // Magnitude of this node's local-cycle -> root-cycle affine mapping.
  // Only the jitter quantum uses this; authored timing remains exact.
  readonly timeScale: Rational;
  readonly timeDirection: 1 | -1;
  readonly rootCycle: (local: Rational) => Rational;
  readonly localCycle: (root: Rational) => Rational;
}

// Compose the clock mapping alongside the ordinary pattern transforms. This
// changes no legacy arithmetic: it is consulted only for authored map timing.
function affineClock(rc: RecurCtx, scale: Rational, offset = RAT_ZERO): RecurCtx {
  const magnitude = scale.n < 0n ? rational(-scale.n, scale.d) : scale;
  return {...rc, timeScale: ratMul(rc.timeScale, magnitude), timeDirection: scale.n < 0n ? (rc.timeDirection === 1 ? -1 : 1) : rc.timeDirection,
    rootCycle: local => rc.rootCycle(ratAdd(ratMul(local, scale), offset)),
    localCycle: root => ratDiv(ratSub(rc.localCycle(root), offset), scale)};
}
function mappedMilliseconds(rc: RecurCtx, start: Rational, milliseconds: Rational): Rational {
  const clock = rc.ctx.clock!;
  const scaled = ratMul(milliseconds, ratMul(rc.timeScale, rational(rc.timeDirection)));
  return rc.localCycle(clock.shiftMilliseconds(rc.rootCycle(start), scaled));
}
function mappedBeats(rc: RecurCtx, start: Rational, beats: Rational): Rational {
  const clock = rc.ctx.clock!;
  const at = clock.beatAtCycle(rc.rootCycle(start));
  const scaled = ratMul(beats, ratMul(rc.timeScale, rational(rc.timeDirection)));
  return rc.localCycle(clock.cycleAtBeat(ratAdd(at, scaled)));
}
function mappedJitter(rc: RecurCtx, start: Rational, milliseconds: Rational, draw: number, quantum: bigint): Rational {
  if (milliseconds.n === 0n) return start;
  const target = mappedMilliseconds(rc, start, ratMul(milliseconds, ratSub(ratMul(ratFromNumber(draw), rational(2)), RAT_ONE)));
  const lower = mappedMilliseconds(rc, start, rational(-milliseconds.n, milliseconds.d));
  const upper = mappedMilliseconds(rc, start, milliseconds);
  const scaled = ratMul(target, rational(quantum));
  const floor = ratFloor(scaled), twice = 2n * (scaled.n - floor * scaled.d);
  const nearest = twice > scaled.d || (twice === scaled.d && floor % 2n !== 0n) ? floor + 1n : floor;
  const first = -ratFloor(ratMul(rational(-lower.n, lower.d), rational(quantum)));
  const last = ratFloor(ratMul(upper, rational(quantum)));
  if (first > last) return start;
  return rational(nearest < first ? first : nearest > last ? last : nearest, quantum);
}

// The integer cycles c such that [c, c+1) overlaps the given span (i.e. the
// smallest possible set of whole cycles that could contain any event with
// onset in the span), or null if the span touches no integer cycle.
function overlappingCycles(span: RSpan): { from: bigint; to: bigint } | null {
  const from = ratFloor(span.start);
  const to = ratIsInt(span.end) ? span.end.n / span.end.d - 1n : ratFloor(span.end);
  return to < from ? null : { from, to };
}

function shortHash(input: string): string {
  return `e${createHash("sha256").update(input).digest("hex").slice(0, 16)}`;
}

function leafEventId(leafPath: string, start: Rational, end: Rational): string {
  return shortHash(`${leafPath}|${start.n}/${start.d}|${end.n}/${end.d}`);
}

// Public event id (used on PatternEvent<T>.id, never internally): mixes the
// leaf-local id with the event's FINAL coordinates so that two events which
// happen to share a leaf-local id (see the module comment) still get
// distinct public ids. Final coordinates don't depend on how a range was
// split, so this preserves query-partition independence.
function derivePublicId(leafId: string, start: Rational, end: Rational): string {
  return shortHash(`${leafId}|${start.n}/${start.d}|${end.n}/${end.d}`);
}

// Restricts a child's raw results to events whose onset lies within the
// exact span that child was queried with. Required before a cycle-iterating
// node (seq, cat, euclid, rev, when-cycle, iter) maps a child's coordinates
// into its own — see the module comment for why.
function restrictToSpan(events: readonly RawEvent[], span: RSpan): RawEvent[] {
  return events.filter((e) => ratGte(e.start, span.start) && ratLt(e.start, span.end));
}

function uniform(seed: number, randomStreamId: string, operatorPath: string, key: string, salt: string): number {
  const canonical = `${seed}|${randomStreamId}|${operatorPath}|${key}|${salt}`;
  const digest = createHash("sha256").update(canonical).digest();
  let value = 0n;
  for (let i = 0; i < 8; i += 1) {
    const byte = digest[i];
    value = (value << 8n) | BigInt(byte ?? 0);
  }
  return Number(value) / 18446744073709551616; // 2^64
}

// Compiler 0.1.1: dyadic-cycle-microsecond-v2. Quantize the jittered onset,
// not the random draw: multiplying a dyadic draw by milliseconds introduced
// odd denominator factors that overflowed when added to exact swing times.
// An offset-only grid also retained swing's fine denominator in long native
// timelines. Anchoring the jittered onset keeps the result compact while the
// same bounded offset moves its end, preserving exact authored duration.
// A tick is <= 1 us after enclosing affine transforms. Nearest ties-to-even
// rounding has <= half-tick error; clamping to the authored jitter bounds
// can increase it to less than one tick. No other timing arithmetic rounds.
function timingQuantum(rc: RecurCtx): bigint {
  const micros = rc.ctx.clock ? ratMul(ratMul(rc.ctx.clock.maxCycleSeconds(), rc.timeScale), rational(1_000_000))
    : ratDiv(ratMul(ratMul(rc.ctx.cycleBeats, rc.timeScale), rational(60_000_000n)), ratFromNumber(rc.ctx.bpm));
  if (micros.n <= 0n) throw new AudioCodeError("INVALID_UNIT_VALUE", "humanize requires a positive cycle duration");
  let quantum = 1n;
  while (quantum * micros.d < micros.n) {
    quantum <<= 1n;
    assertRationalLimits(rational(1n, quantum), "pattern.humanize.quantum");
  }
  return quantum;
}

function timingOffset(draw: number, timingCycles: Rational, quantum: bigint, start: Rational): Rational {
  if (timingCycles.n === 0n) return RAT_ZERO;
  const bipolar = ratSub(ratMul(ratFromNumber(draw), rational(2n)), RAT_ONE);
  const scaled = ratMul(ratAdd(start, ratMul(bipolar, timingCycles)), rational(quantum));
  const lower = ratFloor(scaled);
  const twiceRemainder = 2n * (scaled.n - lower * scaled.d);
  const rounded = twiceRemainder > scaled.d || (twiceRemainder === scaled.d && lower % 2n !== 0n)
    ? lower + 1n : lower;
  const first = -ratFloor(ratMul(ratSub(timingCycles, start), rational(quantum)));
  const last = ratFloor(ratMul(ratAdd(start, timingCycles), rational(quantum)));
  // A sub-tick authored bound may contain no grid point. Zero jitter is then
  // the only safe fallback; it cannot exceed either that bound or one tick.
  if (first > last) return RAT_ZERO;
  const ticks = rounded < first ? first : rounded > last ? last : rounded;
  return ratSub(rational(ticks, quantum), start);
}

function floorModBig(a: bigint, m: bigint): bigint {
  const r = a % m;
  return r < 0n ? r + m : r;
}

function beatsToCycles(beatsValue: Rational, ctx: QueryContext): Rational {
  return ratDiv(beatsValue, ctx.cycleBeats);
}

function msToCycles(msValue: Rational, ctx: QueryContext): Rational {
  const beatsValue = ratDiv(ratMul(msValue, ratFromNumber(ctx.bpm)), rational(60000n));
  return beatsToCycles(beatsValue, ctx);
}

function resolveOffsetCycles(offset: OffsetJson, ctx: QueryContext): Rational {
  const value = ratFromJson(offset.value);
  switch (offset.unit) {
    case "cycles":
      return value;
    case "beats":
      return beatsToCycles(value, ctx);
    case "ms":
      return msToCycles(value, ctx);
    default: {
      const exhaustive: never = offset.unit;
      throw new AudioCodeError("INVALID_PATTERN", `unknown offset unit: ${String(exhaustive)}`);
    }
  }
}

// Maps a child event queried over its own natural cycle [c, c+1) into slot
// `slot` of `slotCount` equal divisions of cycle c: t -> c + (slot + (t -
// c)) / slotCount. Used identically by `seq` (slot = child index) and
// `euclid` (slot = active step index).
function mapIntoSlot(event: RawEvent, c: bigint, slot: number, slotCount: Rational): RawEvent {
  const cRat = rational(c);
  const slotRat = rational(BigInt(slot));
  const map = (t: Rational) => ratAdd(cRat, ratDiv(ratAdd(slotRat, ratSub(t, cRat)), slotCount));
  const start = map(event.start);
  const end = map(event.end);
  assertRationalLimits(start, "pattern.slot.start");
  assertRationalLimits(end, "pattern.slot.end");
  return { id: event.id, start, end, value: event.value };
}

function bjorklundFlags(pulses: number, steps: number, rotation: number): readonly boolean[] {
  if (!Number.isInteger(steps) || steps < 1) {
    throw new AudioCodeError("INVALID_PATTERN", "euclid steps must be a positive integer", { steps });
  }
  if (!Number.isInteger(pulses) || pulses < 0 || pulses > steps) {
    throw new AudioCodeError("INVALID_PATTERN", "euclid pulses must be an integer between 0 and steps", { pulses, steps });
  }
  if (!Number.isInteger(rotation)) {
    throw new AudioCodeError("INVALID_PATTERN", "euclid rotation must be an integer", { rotation });
  }
  const base = new Array<boolean>(steps).fill(false);
  for (let i = 0; i < pulses; i += 1) {
    const pos = Math.ceil((i * steps) / pulses);
    base[pos] = true;
  }
  const r = ((rotation % steps) + steps) % steps;
  const rotated = new Array<boolean>(steps);
  for (let i = 0; i < steps; i += 1) {
    rotated[i] = base[(i + r) % steps] ?? false;
  }
  return rotated;
}

function hasVelocityField(value: unknown): value is Record<string, unknown> & { velocity: { unit: string; value: number } } {
  if (typeof value !== "object" || value === null) return false;
  const velocity = (value as Record<string, unknown>).velocity;
  if (typeof velocity !== "object" || velocity === null) return false;
  const inner = velocity as Record<string, unknown>;
  return typeof inner.value === "number" && typeof inner.unit === "string";
}

// `.set()` samples its value pattern at each bound event's onset, never over
// the caller's query span, so the value an event receives is a pure function of
// where that event landed. That is what keeps a split query, a partial render,
// and a full render in agreement: nothing here can see how the range was cut.
//
// A value slot may be wider than one cycle (`slow(2)`, `off()`), so sampling
// must include every onset whose slot could still cover this one. Deriving the
// maximum duration from the value-pattern tree gives that bound exactly; an
// arbitrary cycle cap would make a sufficiently slow value silently disappear.
function maximumEventDuration(node: PatternNodeIr): Rational {
  const maximum = (values: readonly Rational[]): Rational => values.reduce(
    (largest, value) => ratCmp(value, largest) > 0 ? value : largest,
    rational(0n),
  );
  switch (node.kind) {
    case "silence":
      return rational(0n);
    case "atom":
      return RAT_ONE;
    case "seq":
      return node.children.length === 0
        ? rational(0n)
        : ratDiv(maximum(node.children.map(maximumEventDuration)), rational(BigInt(node.children.length)));
    case "euclid":
      return ratDiv(maximumEventDuration(node.child), rational(BigInt(node.steps)));
    case "stack":
    case "cat":
      return maximum(node.children.map(maximumEventDuration));
    case "fast":
      return ratDiv(maximumEventDuration(node.child), ratFromJson(node.amount));
    case "slow":
      return ratMul(maximumEventDuration(node.child), ratFromJson(node.amount));
    case "when-cycle":
      return maximum([maximumEventDuration(node.base), maximumEventDuration(node.transformed)]);
    case "rev":
    case "shift":
    case "degrade-by":
    case "undegrade-by":
    case "iter":
    case "swing":
    case "humanize":
    case "nudge":
    case "seed":
    case "set-parameter":
      return maximumEventDuration(node.child);
    default: {
      const exhaustive: never = node;
      throw new AudioCodeError("INVALID_PATTERN", `unknown pattern node kind: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function sampleParameterAt(node: PatternNodeIr, onset: Rational, rc: RecurCtx, path: string, seed: number): { readonly found: boolean; readonly value: unknown } {
  const duration = maximumEventDuration(node);
  if (duration.n === 0n) return { found: false, value: undefined };
  const cycle = ratFloor(onset);
  const span: RSpan = { start: ratSub(onset, duration), end: rational(cycle + 1n) };
  let chosen: RawEvent | undefined;
  for (const candidate of restrictToSpan(queryNode(node, span, rc, path, seed), span)) {
    if (ratLt(onset, candidate.start) || !ratLt(onset, candidate.end)) continue;
    // Stacked value slots can share an onset, so the tie-break is the
    // leaf-local id rather than the order the stack happened to return.
    if (chosen === undefined
      || ratCmp(candidate.start, chosen.start) > 0
      || (ratCmp(candidate.start, chosen.start) === 0 && candidate.id > chosen.id)) chosen = candidate;
  }
  return chosen === undefined ? { found: false, value: undefined } : { found: true, value: chosen.value };
}

function withParameter(value: unknown, name: string, bound: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const existing = (value as { readonly parameters?: Readonly<Record<string, unknown>> }).parameters;
  return Object.freeze({ ...value, parameters: Object.freeze({ ...existing, [name]: bound }) });
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function queryNode(node: PatternNodeIr, span: RSpan, rc: RecurCtx, path: string, seed: number): RawEvent[] {
  switch (node.kind) {
    case "silence":
      return [];

    case "atom": {
      const range = overlappingCycles(span);
      if (!range) return [];
      const leafPath = `${path}.atom`;
      const events: RawEvent[] = [];
      for (let c = range.from; c <= range.to; c += 1n) {
        chargeBudget(rc.budget);
        const start = rational(c);
        const end = rational(c + 1n);
        assertRationalLimits(start, "pattern.atom.start");
        assertRationalLimits(end, "pattern.atom.end");
        events.push({ id: leafEventId(leafPath, start, end), start, end, value: node.value });
      }
      return events;
    }

    case "seq": {
      const range = overlappingCycles(span);
      const n = node.children.length;
      if (!range || n === 0) return [];
      const nRat = rational(BigInt(n));
      const childPath = `${path}.seq`;
      const events: RawEvent[] = [];
      for (let c = range.from; c <= range.to; c += 1n) {
        chargeBudget(rc.budget);
        const cycleSpan: RSpan = { start: rational(c), end: rational(c + 1n) };
        for (let j = 0; j < n; j += 1) {
          const child = node.children[j];
          if (!child) continue;
          const raw = queryNode(child, cycleSpan, affineClock(rc, ratDiv(RAT_ONE, nRat), ratAdd(ratMul(rational(c), ratSub(RAT_ONE, ratDiv(RAT_ONE, nRat))), ratDiv(rational(j), nRat))), `${childPath}.${j}`, seed);
          for (const e of restrictToSpan(raw, cycleSpan)) events.push(mapIntoSlot(e, c, j, nRat));
        }
      }
      return events;
    }

    case "stack": {
      const childPath = `${path}.stack`;
      const events: RawEvent[] = [];
      node.children.forEach((child, i) => {
        events.push(...queryNode(child, span, rc, `${childPath}.${i}`, seed));
      });
      return events;
    }

    case "cat": {
      const range = overlappingCycles(span);
      const n = node.children.length;
      if (!range || n === 0) return [];
      const childPath = `${path}.cat`;
      const events: RawEvent[] = [];
      const nBig = BigInt(n);
      for (let c = range.from; c <= range.to; c += 1n) {
        chargeBudget(rc.budget);
        const idx = Number(floorModBig(c, nBig));
        const child = node.children[idx];
        if (!child) continue;
        const cycleSpan: RSpan = { start: rational(c), end: rational(c + 1n) };
        const raw = queryNode(child, cycleSpan, rc, `${childPath}.${idx}`, seed);
        events.push(...restrictToSpan(raw, cycleSpan));
      }
      return events;
    }

    case "fast": {
      const k = ratFromJson(node.amount);
      const childSpan: RSpan = { start: ratMul(span.start, k), end: ratMul(span.end, k) };
      const raw = queryNode(node.child, childSpan, affineClock(rc, ratDiv(RAT_ONE, k)), `${path}.fast`, seed);
      return raw.map((e) => {
        const start = ratDiv(e.start, k);
        const end = ratDiv(e.end, k);
        assertRationalLimits(start, "pattern.fast.start");
        assertRationalLimits(end, "pattern.fast.end");
        return { id: e.id, start, end, value: e.value };
      });
    }

    case "slow": {
      const k = ratFromJson(node.amount);
      const childSpan: RSpan = { start: ratDiv(span.start, k), end: ratDiv(span.end, k) };
      const raw = queryNode(node.child, childSpan, affineClock(rc, k), `${path}.slow`, seed);
      return raw.map((e) => {
        const start = ratMul(e.start, k);
        const end = ratMul(e.end, k);
        assertRationalLimits(start, "pattern.slow.start");
        assertRationalLimits(end, "pattern.slow.end");
        return { id: e.id, start, end, value: e.value };
      });
    }

    case "rev": {
      const range = overlappingCycles(span);
      if (!range) return [];
      const childPath = `${path}.rev`;
      const events: RawEvent[] = [];
      for (let c = range.from; c <= range.to; c += 1n) {
        chargeBudget(rc.budget);
        const cycleSpan: RSpan = { start: rational(c), end: rational(c + 1n) };
        const boundary = ratAdd(rational(c), rational(c + 1n));
        const raw = queryNode(node.child, cycleSpan, affineClock(rc, rational(-1), boundary), childPath, seed);
        const reversed: RawEvent[] = [];
        for (const e of restrictToSpan(raw, cycleSpan)) {
          const start = ratSub(boundary, e.end);
          const end = ratSub(boundary, e.start);
          // Reversing an event whose `end` exceeds c+1 (e.g. a child
          // widened by slow()) produces a start before c, so restrict a
          // second time on the post-reversal coordinates.
          reversed.push({ id: e.id, start, end, value: e.value });
        }
        events.push(...restrictToSpan(reversed, cycleSpan));
      }
      return events;
    }

    case "shift":
    case "nudge": {
      if (rc.ctx.clock && node.amount.unit !== "cycles") {
        const amount = ratFromJson(node.amount.value);
        const move = node.amount.unit === "ms" ? mappedMilliseconds : mappedBeats;
        const shift = (at: Rational) => move(rc, at, amount);
        const inverse = (at: Rational) => move(rc, at, rational(-amount.n, amount.d));
        const childSpan = {start: inverse(span.start), end: inverse(span.end)};
        const childContext = {...rc, rootCycle: (at: Rational) => rc.rootCycle(shift(at)), localCycle: (at: Rational) => inverse(rc.localCycle(at))};
        return queryNode(node.child, childSpan, childContext, `${path}.${node.kind}`, seed).map(e => {
          const start = shift(e.start), offset = ratSub(start, e.start);
          return {...e, start, end: ratAdd(e.end, offset)};
        });
      }
      const off = resolveOffsetCycles(node.amount, rc.ctx);
      const childSpan: RSpan = { start: ratSub(span.start, off), end: ratSub(span.end, off) };
      const raw = queryNode(node.child, childSpan, affineClock(rc, RAT_ONE, off), `${path}.${node.kind}`, seed);
      return raw.map((e) => {
        const start = ratAdd(e.start, off);
        const end = ratAdd(e.end, off);
        assertRationalLimits(start, `pattern.${node.kind}.start`);
        assertRationalLimits(end, `pattern.${node.kind}.end`);
        return { id: e.id, start, end, value: e.value };
      });
    }

    case "when-cycle": {
      const range = overlappingCycles(span);
      if (!range) return [];
      const modulus = BigInt(node.modulus);
      const remainder = BigInt(node.remainder);
      const basePath = `${path}.when-cycle.base`;
      const transformedPath = `${path}.when-cycle.transformed`;
      const events: RawEvent[] = [];
      for (let c = range.from; c <= range.to; c += 1n) {
        chargeBudget(rc.budget);
        const useTransformed = floorModBig(c, modulus) === remainder;
        const branch = useTransformed ? node.transformed : node.base;
        const branchPath = useTransformed ? transformedPath : basePath;
        const cycleSpan: RSpan = { start: rational(c), end: rational(c + 1n) };
        const raw = queryNode(branch, cycleSpan, rc, branchPath, seed);
        events.push(...restrictToSpan(raw, cycleSpan));
      }
      return events;
    }

    case "degrade-by":
    case "undegrade-by": {
      // Both kinds share the same operator-path label ("degrade", not
      // "degrade-by"/"undegrade-by") so that degrade-by(p) and
      // undegrade-by(p) applied to the same child at the same site draw the
      // IDENTICAL uniform() value for the same event id, which is what
      // makes them partition their child's events exactly.
      const opPath = `${path}.degrade`;
      const raw = queryNode(node.child, span, rc, opPath, seed);
      const keep = node.kind === "degrade-by"
        ? (r: number) => r >= node.probability
        : (r: number) => r < node.probability;
      return raw.filter((e) => keep(uniform(seed, rc.randomStreamId, opPath, e.id, "0")));
    }

    case "euclid": {
      const flags = bjorklundFlags(node.pulses, node.steps, node.rotation);
      const range = overlappingCycles(span);
      if (!range) return [];
      const childPath = `${path}.euclid`;
      const stepsRat = rational(BigInt(node.steps));
      const events: RawEvent[] = [];
      for (let c = range.from; c <= range.to; c += 1n) {
        chargeBudget(rc.budget);
        const cycleSpan: RSpan = { start: rational(c), end: rational(c + 1n) };
        for (let i = 0; i < node.steps; i += 1) {
          if (!flags[i]) continue;
          chargeBudget(rc.budget);
          const raw = queryNode(node.child, cycleSpan, affineClock(rc, ratDiv(RAT_ONE, stepsRat), ratAdd(ratMul(rational(c), ratSub(RAT_ONE, ratDiv(RAT_ONE, stepsRat))), ratDiv(rational(i), stepsRat))), `${childPath}.${i}`, seed);
          for (const e of restrictToSpan(raw, cycleSpan)) events.push(mapIntoSlot(e, c, i, stepsRat));
        }
      }
      return events;
    }

    case "iter": {
      const range = overlappingCycles(span);
      if (!range) return [];
      const childPath = `${path}.iter`;
      const nBig = BigInt(node.n);
      const nRat = rational(nBig);
      const events: RawEvent[] = [];
      for (let c = range.from; c <= range.to; c += 1n) {
        chargeBudget(rc.budget);
        const k = floorModBig(c, nBig);
        const shift = ratDiv(rational(k), nRat);
        const childSpan: RSpan = { start: ratAdd(rational(c), shift), end: ratAdd(rational(c + 1n), shift) };
        const raw = queryNode(node.child, childSpan, affineClock(rc, RAT_ONE, rational(-shift.n, shift.d)), childPath, seed);
        for (const e of restrictToSpan(raw, childSpan)) {
          const start = ratSub(e.start, shift);
          const end = ratSub(e.end, shift);
          events.push({ id: e.id, start, end, value: e.value });
        }
      }
      return events;
    }

    case "swing": {
      const subdivision = rational(BigInt(node.subdivision));
      const amountRat = ratFromNumber(node.amount);
      const delayBeats = ratDiv(ratMul(amountRat, ratDiv(rational(2n), subdivision)), rational(4n));
      const delayCycles = rc.ctx.clock ? rc.ctx.clock.maxOffsetBeats(delayBeats) : beatsToCycles(delayBeats, rc.ctx);
      const childSpan: RSpan = { start: ratSub(span.start, delayCycles), end: span.end };
      const raw = queryNode(node.child, childSpan, rc, `${path}.swing`, seed);
      return raw.map((e) => {
        const beatPos = rc.ctx.clock ? ratDiv(ratSub(rc.ctx.clock.beatAtCycle(rc.rootCycle(e.start)),rc.ctx.clock.beatAtCycle(rc.rootCycle(RAT_ZERO))),
          ratMul(rc.timeScale,rational(rc.timeDirection))) : ratMul(e.start, rc.ctx.cycleBeats);
        const stepIndex = ratFloor(ratMul(beatPos, subdivision));
        const odd = floorModBig(stepIndex, 2n) === 1n;
        if (!odd) return e;
        const start = rc.ctx.clock ? mappedBeats(rc,e.start,delayBeats) : ratAdd(e.start, delayCycles);
        const end = ratAdd(e.end, ratSub(start,e.start));
        assertRationalLimits(start, "pattern.swing.start");
        assertRationalLimits(end, "pattern.swing.end");
        return { id: e.id, start, end, value: e.value };
      });
    }

    case "humanize": {
      const timingCycles = rc.ctx.clock ? rc.ctx.clock.maxOffsetCycles(ratFromNumber(node.timingMs)) : msToCycles(ratFromNumber(node.timingMs), rc.ctx);
      const quantum = timingCycles.n === 0n ? 1n : timingQuantum(rc);
      const opPath = `${path}.humanize`;
      const childSpan: RSpan = { start: ratSub(span.start, timingCycles), end: ratAdd(span.end, timingCycles) };
      const raw = queryNode(node.child, childSpan, rc, opPath, seed);
      const effectiveSeed = node.seed ?? seed;
      return raw.map((e) => {
        const u1 = uniform(effectiveSeed, rc.randomStreamId, opPath, e.id, "0");
        const start = rc.ctx.clock ? mappedJitter(rc, e.start, ratFromNumber(node.timingMs), u1, quantum)
          : ratAdd(e.start, timingOffset(u1, timingCycles, quantum, e.start));
        const offsetCycles = ratSub(start, e.start);
        const end = ratAdd(e.end, offsetCycles);
        assertRationalLimits(start, "pattern.humanize.start");
        assertRationalLimits(end, "pattern.humanize.end");
        let value = e.value;
        if (node.velocity !== 0 && hasVelocityField(value)) {
          const u2 = uniform(effectiveSeed, rc.randomStreamId, opPath, e.id, "1");
          const delta = (2 * u2 - 1) * node.velocity;
          const nextValue = clamp01(value.velocity.value + delta);
          value = { ...value, velocity: { ...value.velocity, value: nextValue } };
        }
        return { id: e.id, start, end, value };
      });
    }

    case "set-parameter": {
      const raw = queryNode(node.child, span, rc, `${path}.set.${node.name}`, seed);
      const valuePath = `${path}.set-value.${node.name}`;
      return raw.map((e) => {
        const sampled = sampleParameterAt(node.value, e.start, rc, valuePath, seed);
        return sampled.found ? { id: e.id, start: e.start, end: e.end, value: withParameter(e.value, node.name, sampled.value) } : e;
      });
    }

    case "seed":
      return queryNode(node.child, span, rc, `${path}.seed`, node.seed);

    default: {
      const exhaustive: never = node;
      throw new AudioCodeError("INVALID_PATTERN", `unknown pattern node kind: ${JSON.stringify(exhaustive)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Pattern<T>

interface PatternMeta {
  readonly cycleLength: { readonly unit: "beats" | "bars"; readonly value: number };
  readonly explicitId?: string;
  readonly randomStreamId?: string;
  readonly seed?: number;
}

const DEFAULT_CYCLE_LENGTH: PatternMeta["cycleLength"] = Object.freeze({ unit: "bars" as const, value: 1 });

function offsetJsonFrom(value: Cycles | Beats | Ms): OffsetJson {
  const rat = ratFromNumber(value.value);
  assertRationalLimits(rat, "pattern.offset");
  return { unit: value.unit, value: ratToJson(rat) };
}

export class Pattern<T> {
  readonly _node: PatternNodeIr;
  readonly _cycleLength: PatternMeta["cycleLength"];
  readonly _explicitId?: string;
  readonly _randomStreamId?: string;
  readonly _seed?: number;

  constructor(node: PatternNodeIr, meta: Partial<PatternMeta> = {}) {
    this._node = node;
    this._cycleLength = meta.cycleLength ?? DEFAULT_CYCLE_LENGTH;
    if (meta.explicitId !== undefined) this._explicitId = meta.explicitId;
    if (meta.randomStreamId !== undefined) this._randomStreamId = meta.randomStreamId;
    if (meta.seed !== undefined) this._seed = meta.seed;
    // Subclasses (a playable pattern binds an instrument) still have their own
    // fields to install, so they freeze themselves once construction is done.
    if (new.target === Pattern) Object.freeze(this);
  }

  // Constructs a new instance of the receiver's concrete subtype (API
  // reference §22: transform/groove methods preserve the receiver's
  // pattern subtype), so a future PlayablePattern subclass keeps its own
  // methods after `.fast()`, `.swing()`, etc. Structural transforms start
  // each derived pattern with fresh metadata (only `_cycleLength` carries
  // over); `id`/`randomStream`/`seed`/`cycle` explicitly re-populate the
  // field they set via `metaOverride`. This mirrors graph.ts's `Signal`,
  // where `.gain()`/`.mul()` similarly drop the receiver's explicit ID.
  protected _derive(node: PatternNodeIr, metaOverride: Partial<PatternMeta> = {}): this {
    const Ctor = this.constructor as new (node: PatternNodeIr, meta: Partial<PatternMeta>) => this;
    return new Ctor(node, { cycleLength: this._cycleLength, ...metaOverride });
  }

  toControl(options: PatternControlOptions): Control<T> {
    try {
      const spec = patternControlSpec(this, options);
      return new Control({ type: "pattern", ...spec, scope: "project", inherentProject: true, inputs: [] });
    } catch (error) {
      if (error instanceof AudioCodeError) throw error;
      throw new AudioCodeError("INVALID_CONTROL", "pattern control source is malformed");
    }
  }

  query(span: CycleRange, context: Partial<QueryContext> = {}): PatternEvent<T>[] {
    const ctx = resolveContext(context);
    const randomStreamId = this._randomStreamId ?? this._explicitId ?? "structural";
    const initialSeed = this._seed ?? ctx.rootSeed;
    const rc: RecurCtx = { ctx, randomStreamId, budget: { count: 0 }, timeScale: RAT_ONE, timeDirection: 1, rootCycle: value => value, localCycle: value => value };
    const raw = queryNode(this._node, { start: span.start, end: span.end }, rc, "root", initialSeed);
    const filtered = raw.filter((e) => ratGte(e.start, span.start) && ratLt(e.start, span.end));
    // Public id is derived here, once, from the leaf-local id (which keeps
    // flowing unchanged through every transform for random-key purposes —
    // see the module comment) mixed with each event's FINAL coordinates, so
    // two events that happen to share a leaf-local id but land at different
    // final times still get distinct, query-partition-independent ids.
    const withPublicIds = filtered.map((e) => ({ ...e, publicId: derivePublicId(e.id, e.start, e.end) }));
    withPublicIds.sort((x, y) => {
      const c = ratCmp(x.start, y.start);
      if (c !== 0) return c;
      return x.publicId < y.publicId ? -1 : x.publicId > y.publicId ? 1 : 0;
    });
    return withPublicIds.map((e) => Object.freeze({ id: e.publicId, start: e.start, end: e.end, value: e.value as T }));
  }

  id(name: string): this {
    validateId(name);
    return this._derive(this._node, { explicitId: name });
  }

  randomStream(name: string): this {
    validateId(name);
    return this._derive(this._node, { randomStreamId: name });
  }

  seed(seedValue: number): this {
    if (!Number.isSafeInteger(seedValue)) {
      throw new AudioCodeError("INVALID_PATTERN", "seed must be a safe integer", { seed: seedValue });
    }
    return this._derive({ kind: "seed", seed: seedValue, child: this._node }, { seed: seedValue });
  }

  cycle(length: Beats | Bars): this {
    const unit = length.unit === "beats" ? ("beats" as const) : ("bars" as const);
    return this._derive(this._node, { cycleLength: Object.freeze({ unit, value: length.value }) });
  }

  fast(amount: number): this {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new AudioCodeError("INVALID_PATTERN", "fast() amount must be a positive finite number", { amount });
    }
    const amt = ratFromNumber(amount);
    assertRationalLimits(amt, "pattern.fast.amount");
    return this._derive({ kind: "fast", amount: ratToJson(amt), child: this._node });
  }

  slow(amount: number): this {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new AudioCodeError("INVALID_PATTERN", "slow() amount must be a positive finite number", { amount });
    }
    const amt = ratFromNumber(amount);
    assertRationalLimits(amt, "pattern.slow.amount");
    return this._derive({ kind: "slow", amount: ratToJson(amt), child: this._node });
  }

  rev(): this {
    return this._derive({ kind: "rev", child: this._node });
  }

  every(n: number, fn: (p: Pattern<T>) => Pattern<T>): this {
    if (!Number.isInteger(n) || n <= 0) {
      throw new AudioCodeError("INVALID_PATTERN", "every(n) requires a positive integer", { n });
    }
    const transformed = fn(this)._node;
    return this._derive({ kind: "when-cycle", modulus: n, remainder: 0, base: this._node, transformed });
  }

  sometimes(fn: (p: Pattern<T>) => Pattern<T>, probability: Norm = norm(0.5)): this {
    const p = probability.value;
    const keptAst: PatternNodeIr = { kind: "undegrade-by", probability: p, child: this._node };
    const kept = fn(this._derive(keptAst));
    return this._derive({
      kind: "stack",
      children: [{ kind: "degrade-by", probability: p, child: this._node }, kept._node],
    });
  }

  iter(n: number): this {
    if (!Number.isInteger(n) || n <= 0) {
      throw new AudioCodeError("INVALID_PATTERN", "iter(n) requires a positive integer", { n });
    }
    return this._derive({ kind: "iter", n, child: this._node });
  }

  off(shift: Cycles | Beats, fn: (p: Pattern<T>) => Pattern<T>): this {
    const amount = offsetJsonFrom(shift);
    const shifted = fn(this._derive({ kind: "shift", amount, child: this._node }));
    return this._derive({ kind: "stack", children: [this._node, shifted._node] });
  }

  degrade(amount: Norm = norm(0.5)): this {
    return this._derive({ kind: "degrade-by", probability: amount.value, child: this._node });
  }

  euclid(pulses: number, steps: number, rotation = 0): this {
    bjorklundFlags(pulses, steps, rotation); // validates and throws INVALID_PATTERN on bad arguments
    return this._derive({ kind: "euclid", pulses, steps, rotation, child: this._node });
  }

  swing(amount: Norm, o: { subdivision?: number } = {}): this {
    const subdivision = o.subdivision ?? 2;
    if (!Number.isInteger(subdivision) || subdivision <= 0) {
      throw new AudioCodeError("INVALID_PATTERN", "swing subdivision must be a positive integer", { subdivision });
    }
    return this._derive({ kind: "swing", amount: amount.value, subdivision, child: this._node });
  }

  humanize(o: { timing?: Ms; velocity?: Norm; seed?: number } = {}): this {
    const timingMs = o.timing?.value ?? 0;
    if (timingMs < 0) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", "humanize timing may not be negative", { timingMs });
    }
    const velocity = o.velocity?.value ?? 0;
    const seedValue = o.seed;
    if (seedValue !== undefined && !Number.isSafeInteger(seedValue)) {
      throw new AudioCodeError("INVALID_PATTERN", "humanize seed must be a safe integer", { seed: seedValue });
    }
    return this._derive({ kind: "humanize", timingMs, velocity, seed: seedValue ?? null, child: this._node });
  }

  nudge(offset: Ms | Beats): this {
    const amount = offsetJsonFrom(offset);
    return this._derive({ kind: "nudge", amount, child: this._node });
  }
}

// ---------------------------------------------------------------------------
// Free functions

export type Patternable<T> = T | Pattern<T>;

function toPattern<T>(item: Patternable<T>): Pattern<T> {
  return item instanceof Pattern ? item : pure(item);
}

export function pure<T>(value: T): Pattern<T> {
  return new Pattern<T>({ kind: "atom", value });
}

export const silence: Pattern<never> = new Pattern<never>({ kind: "silence" });

export function seq<T>(...items: Patternable<T>[]): Pattern<T> {
  if (items.length === 0) {
    throw new AudioCodeError("INVALID_PATTERN", "seq() requires at least one item");
  }
  return new Pattern<T>({ kind: "seq", children: items.map((item) => toPattern(item)._node) });
}

export function stack<T>(...patterns: Pattern<T>[]): Pattern<T> {
  if (patterns.length === 0) {
    throw new AudioCodeError("INVALID_PATTERN", "stack() requires at least one pattern");
  }
  return new Pattern<T>({ kind: "stack", children: patterns.map((p) => p._node) });
}

export function cat<T>(...patterns: Pattern<T>[]): Pattern<T> {
  if (patterns.length === 0) {
    throw new AudioCodeError("INVALID_PATTERN", "cat() requires at least one pattern");
  }
  return new Pattern<T>({ kind: "cat", children: patterns.map((p) => p._node) });
}
