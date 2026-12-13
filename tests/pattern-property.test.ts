// Randomized property tests for the pattern algebra. The table-driven cases in
// `pattern.test.ts` pin specific semantics; this file attacks the same
// invariants with deeply nested random compositions, which is how the two
// original boundary bugs (a cycle-iterating node remapping a child event whose
// onset lay outside the queried cycle, and `iter` emitting one leaf identity at
// two coordinates) were found. The generator is a fixed-seed LCG, so a failure
// here is exactly reproducible.
import assert from "node:assert/strict";
import test from "node:test";
import type { Pattern, PatternEvent } from "../packages/sdk/src/pattern.js";
import { cat, cycleRange, pure, seq, silence, stack } from "../packages/sdk/src/pattern.js";
import { beats, cycles, ms, norm } from "../packages/sdk/src/units.js";
import { AudioCodeError } from "../packages/sdk/src/units.js";

const MASK = (1n << 64n) - 1n;

class Lcg {
  private state: bigint;
  constructor(seed: bigint) { this.state = seed; }
  next(): number {
    this.state = (this.state * 6364136223846793005n + 1442695040888963407n) & MASK;
    return Number(this.state >> 11n) / 2 ** 53;
  }
  pick<T>(items: readonly T[]): T { return items[Math.floor(this.next() * items.length)]!; }
}

type Built = Pattern<unknown>;

function build(rng: Lcg, depth: number): Built {
  if (depth <= 0) return rng.next() < 0.12 ? (silence as Built) : (pure(`v${Math.floor(rng.next() * 4)}`) as Built);
  const child = (): Built => build(rng, depth - 1);
  switch (rng.pick(["seq", "cat", "stack", "fast", "slow", "rev", "every", "sometimes", "iter", "off", "degrade", "euclid", "swing", "humanize", "nudge", "seed"] as const)) {
    case "seq": return seq(child(), child(), ...(rng.next() < 0.5 ? [child()] : []));
    case "cat": return cat(child(), child());
    case "stack": return stack(child(), child());
    case "fast": return child().fast(rng.pick([2, 3, 1.5, 4]));
    case "slow": return child().slow(rng.pick([2, 3, 1.5]));
    case "rev": return child().rev();
    case "every": return child().every(rng.pick([2, 3, 4]), (p) => p.fast(2));
    case "sometimes": return child().sometimes((p) => p.fast(2), norm(rng.pick([0.3, 0.5, 0.7])));
    case "iter": return child().iter(rng.pick([2, 3, 4]));
    case "off": return child().off(rng.pick([cycles(0.25), cycles(-0.125), beats(1), beats(-0.5)]), (p) => p.rev());
    case "degrade": return child().degrade(norm(rng.pick([0.25, 0.5, 0.75])));
    case "euclid": { const [p, s, r] = rng.pick([[3, 8, 0], [5, 8, 2], [2, 5, 1], [7, 12, 0]] as const); return child().euclid(p, s, r); }
    case "swing": return child().swing(norm(rng.pick([0.2, 2 / 3, 1])), { subdivision: rng.pick([2, 4]) });
    case "humanize": return child().humanize({ timing: ms(rng.pick([2, 10])), velocity: norm(0.1), ...(rng.next() < 0.5 ? { seed: 7 } : {}) });
    case "nudge": return child().nudge(rng.pick([ms(5), ms(-12), beats(0.125), beats(-0.25)]));
    case "seed": return child().seed(Math.floor(rng.next() * 1000));
  }
}

const key = (event: PatternEvent<unknown>): string =>
  `${event.id}@${event.start.n}/${event.start.d}..${event.end.n}/${event.end.d}=${JSON.stringify(event.value)}`;

/** A query that legitimately exceeds the event budget is not a counterexample. */
function tryQuery(pattern: Built, from: number, to: number): PatternEvent<unknown>[] | null {
  try { return pattern.query(cycleRange(from, to)); }
  catch (error) {
    if (error instanceof AudioCodeError && error.code === "PATTERN_RESOURCE_LIMIT") return null;
    throw error;
  }
}

const SPLITS: readonly (readonly [number, number, number])[] = [
  [0, 1, 2], [0, 0.5, 1], [-2, -0.5, 1], [1, 7 / 3, 4], [-1, 1 / 8, 3], [0, 3, 3.75],
];

test("adjacent queries concatenate exactly, over 900 random nested patterns", () => {
  const rng = new Lcg(12345n);
  let checked = 0;
  for (let iteration = 0; iteration < 900; iteration += 1) {
    const pattern = build(rng, 1 + Math.floor(rng.next() * 3));
    const [from, middle, to] = rng.pick(SPLITS);
    const whole = tryQuery(pattern, from, to);
    const left = tryQuery(pattern, from, middle);
    const right = tryQuery(pattern, middle, to);
    if (!whole || !left || !right) continue;
    assert.deepEqual(whole.map(key), [...left, ...right].map(key), `split [${from}, ${middle}, ${to})`);
    for (const set of [whole, left, right]) {
      assert.equal(new Set(set.map((event) => event.id)).size, set.length, "event IDs must be pairwise distinct");
    }
    checked += 1;
  }
  assert(checked > 850, `expected most generated patterns to be checkable, got ${checked}`);
});

test("query results never depend on the query start, over 200 random nested patterns", () => {
  const rng = new Lcg(999n);
  let checked = 0;
  for (let iteration = 0; iteration < 200; iteration += 1) {
    const pattern = build(rng, 2);
    const wide = tryQuery(pattern, 0, 4);
    const narrow = tryQuery(pattern, 1, 2);
    if (!wide || !narrow) continue;
    const restricted = wide.filter((event) => {
      const position = Number(event.start.n) / Number(event.start.d);
      return position >= 1 && position < 2;
    });
    assert.deepEqual(restricted.map(key), narrow.map(key));
    checked += 1;
  }
  assert(checked > 180, `expected most generated patterns to be checkable, got ${checked}`);
});
