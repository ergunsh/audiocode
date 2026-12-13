// Mini-notation parser (API reference §21). The notation is parsed entirely in
// the TypeScript SDK and lowered onto the pattern algebra in `pattern.ts`;
// nothing new crosses the IR boundary, because every construct below is an
// existing algebra operation.
//
// Supported: sequence, `~` rest, `[a b]` subdivision, `<a b>` alternation,
// `a*n` repetition, `a/n` stretch, `a(p,s)` and `a(p,s,r)` Euclidean rhythm,
// `a?` probabilistic events, `{a, b}` polymeter, and `:` source selectors.

import { cat, Pattern, pure, seq, silence } from "./pattern.js";
import { rational, ratToJson } from "./rational.js";
import { AudioCodeError, norm } from "./units.js";

export type NotationSelector =
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "name"; readonly name: string };

/**
 * Reads one atom. The grammar is shared; only the vocabulary of atoms differs
 * between a rhythm (`x`) and a melody (scale degrees), so each caller supplies
 * its own reader rather than the notation being parsed twice.
 *
 * Returns the atom's value, or `null` if this reader does not accept the token,
 * which the caller reports as an unexpected character.
 */
export interface AtomReader<T> {
  /** Characters that can begin an atom, so the scanner knows where one ends. */
  readonly matches: (character: string) => boolean;
  readonly read: (token: string) => T | null;
  /** Applies a `:` suffix to every atom under the suffixed term. */
  readonly select?: (value: T, selector: NotationSelector) => T;
  /** Named in the error when a token is not accepted. */
  readonly expected: string;
}

/** The rhythm vocabulary: `x` is a hit. */
export const TRIGGER_ATOM: AtomReader<{ readonly sourceIndex: number; readonly sourceName?: string }> = Object.freeze({
  matches: (character: string) => character === "x",
  read: (token: string) => (token === "x" ? Object.freeze({ sourceIndex: 0 }) : null),
  select: (_value: { readonly sourceIndex: number; readonly sourceName?: string }, selector: NotationSelector) => selector.kind === "index"
    ? Object.freeze({ sourceIndex: selector.index })
    : Object.freeze({ sourceIndex: 0, sourceName: selector.name }),
  expected: "x",
});

/** The melodic vocabulary: a signed integer scale degree, `0` being the tonic. */
export const DEGREE_ATOM: AtomReader<number> = Object.freeze({
  matches: (character: string) => character === "-" || (character >= "0" && character <= "9"),
  read: (token: string) => (/^-?[0-9]+$/.test(token) ? Number(token) : null),
  expected: "a scale degree",
});

interface Cursor {
  readonly text: string;
  index: number;
}

function fail(text: string, index: number, message: string): never {
  throw new AudioCodeError("INVALID_MINI_NOTATION", `${message} at position ${index} in "${text}"`, {
    notation: text,
    position: index,
  });
}

function skipSpace(cursor: Cursor): void {
  while (cursor.index < cursor.text.length && /\s/.test(cursor.text[cursor.index]!)) cursor.index += 1;
}

function readInteger(cursor: Cursor, what: string): number {
  const start = cursor.index;
  while (cursor.index < cursor.text.length && /[0-9]/.test(cursor.text[cursor.index]!)) cursor.index += 1;
  if (cursor.index === start) fail(cursor.text, start, `expected ${what}`);
  return Number(cursor.text.slice(start, cursor.index));
}

/** Maps the atoms below one parsed term without changing its timing algebra. */
function mapAtoms<T>(node: Pattern<T>["_node"], map: (value: T) => T): Pattern<T>["_node"] {
  switch (node.kind) {
    case "atom":
      return { ...node, value: map(node.value as T) };
    case "silence":
      return node;
    case "seq":
    case "stack":
    case "cat":
      return { ...node, children: node.children.map((child) => mapAtoms(child, map)) };
    case "when-cycle":
      return { ...node, base: mapAtoms(node.base, map), transformed: mapAtoms(node.transformed, map) };
    case "set-parameter":
      return { ...node, child: mapAtoms(node.child, map) };
    default:
      return { ...node, child: mapAtoms(node.child, map) };
  }
}

/**
 * A polymeter's first group fixes the pulse. Every other group advances at the
 * same step rate and wraps after its own number of steps. `fast(a/b)` is the
 * exact algebraic spelling of that rule, but constructing its rational here
 * avoids rounding ratios such as 2/3 through a JavaScript decimal.
 */
function polymeter<T>(groups: readonly { readonly pattern: Pattern<T>; readonly slots: number }[]): Pattern<T> {
  const pulse = groups[0]!.slots;
  const adjusted = groups.map(({ pattern, slots }) => pulse === slots
    ? pattern
    : new Pattern<T>({
      kind: "fast",
      amount: ratToJson(rational(BigInt(pulse), BigInt(slots))),
      child: pattern._node,
    }));
  return adjusted.length === 1 ? adjusted[0]! : new Pattern<T>({ kind: "stack", children: adjusted.map((entry) => entry._node) });
}

function parsePolymeter<T>(cursor: Cursor, atom: AtomReader<T>): Pattern<T> {
  const groups: { pattern: Pattern<T>; slots: number }[] = [];
  const start = cursor.index;
  cursor.index += 1;
  for (;;) {
    const items: Pattern<T>[] = [];
    for (;;) {
      skipSpace(cursor);
      const character = cursor.text[cursor.index];
      if (character === "," || character === "}") break;
      if (character === undefined) fail(cursor.text, start, 'unterminated "{"');
      items.push(parseTerm(cursor, atom));
    }
    if (items.length === 0) fail(cursor.text, cursor.index, "empty polymeter group");
    groups.push({ pattern: items.length === 1 ? items[0]! : seq(...items), slots: items.length });
    if (cursor.text[cursor.index] === "}") {
      cursor.index += 1;
      break;
    }
    cursor.index += 1;
  }
  return polymeter(groups);
}

/** A sequence of terms up to `closer` (or end of input), divided equally over one cycle. */
function parseSequence<T>(cursor: Cursor, closer: string | undefined, atom: AtomReader<T>): Pattern<T> {
  const items: Pattern<T>[] = [];
  for (;;) {
    skipSpace(cursor);
    if (cursor.index >= cursor.text.length) {
      if (closer !== undefined) fail(cursor.text, cursor.index, `unterminated "${closer === "]" ? "[" : "<"}"`);
      break;
    }
    if (closer !== undefined && cursor.text[cursor.index] === closer) {
      cursor.index += 1;
      break;
    }
    items.push(parseTerm(cursor, atom));
  }
  if (items.length === 0) {
    if (closer !== undefined) fail(cursor.text, cursor.index, "empty group");
    return silence;
  }
  return items.length === 1 ? items[0]! : seq(...items);
}

/** One atom plus any suffixes bound to it. */
function parseTerm<T>(cursor: Cursor, atom: AtomReader<T>): Pattern<T> {
  const { text } = cursor;
  const character = text[cursor.index]!;
  let value: Pattern<T>;
  if (character === "[") {
    cursor.index += 1;
    value = parseSequence(cursor, "]", atom);
  } else if (character === "<") {
    cursor.index += 1;
    // `<a b>` alternates one item per cycle, which is exactly `cat`.
    const start = cursor.index;
    const items: Pattern<T>[] = [];
    for (;;) {
      skipSpace(cursor);
      if (cursor.index >= text.length) fail(text, start, 'unterminated "<"');
      if (text[cursor.index] === ">") { cursor.index += 1; break; }
      items.push(parseTerm(cursor, atom));
    }
    if (items.length === 0) fail(text, start, "empty alternation");
    value = items.length === 1 ? items[0]! : cat(...items);
  } else if (character === "{") {
    value = parsePolymeter(cursor, atom);
  } else if (character === "~") {
    cursor.index += 1;
    value = silence as Pattern<T>;
  } else if (atom.matches(character)) {
    const start = cursor.index;
    while (cursor.index < text.length && atom.matches(text[cursor.index]!)) cursor.index += 1;
    const token = text.slice(start, cursor.index);
    const read = atom.read(token);
    if (read === null) fail(text, start, `"${token}" is not ${atom.expected}`);
    value = pure(read);
  } else {
    fail(text, cursor.index, `unexpected "${character}" (expected ${atom.expected}, ~, [], <>, or a suffix)`);
  }
  return parseSuffixes(cursor, value, atom);
}

function parseSuffixes<T>(cursor: Cursor, initial: Pattern<T>, atom: AtomReader<T>): Pattern<T> {
  let value = initial;
  for (;;) {
    const character = cursor.text[cursor.index];
    if (character === "*") {
      cursor.index += 1;
      value = value.fast(readInteger(cursor, "a repetition count after *"));
    } else if (character === "/") {
      cursor.index += 1;
      value = value.slow(readInteger(cursor, "a stretch factor after /"));
    } else if (character === "?") {
      cursor.index += 1;
      value = value.degrade(norm(0.5));
    } else if (character === "(") {
      cursor.index += 1;
      const pulses = readInteger(cursor, "a pulse count");
      skipSpace(cursor);
      if (cursor.text[cursor.index] !== ",") fail(cursor.text, cursor.index, 'expected "," in a Euclidean rhythm');
      cursor.index += 1;
      skipSpace(cursor);
      const steps = readInteger(cursor, "a step count");
      skipSpace(cursor);
      let rotation = 0;
      if (cursor.text[cursor.index] === ",") {
        cursor.index += 1;
        skipSpace(cursor);
        rotation = readInteger(cursor, "a rotation");
        skipSpace(cursor);
      }
      if (cursor.text[cursor.index] !== ")") fail(cursor.text, cursor.index, 'expected ")" closing a Euclidean rhythm');
      cursor.index += 1;
      value = value.euclid(pulses, steps, rotation);
    } else if (character === ":") {
      const suffix = cursor.index;
      cursor.index += 1;
      const start = cursor.index;
      while (cursor.index < cursor.text.length && /[A-Za-z0-9._-]/.test(cursor.text[cursor.index]!)) cursor.index += 1;
      const token = cursor.text.slice(start, cursor.index);
      if (token === "") fail(cursor.text, suffix, "expected a source index or name after :");
      const selector: NotationSelector = /^[0-9]+$/.test(token)
        ? { kind: "index", index: Number(token) }
        : /^[A-Za-z][A-Za-z0-9._-]*$/.test(token)
          ? { kind: "name", name: token }
          : fail(cursor.text, start, `invalid source selector "${token}"`);
      if (selector.kind === "index" && !Number.isSafeInteger(selector.index)) {
        fail(cursor.text, start, "source index exceeds the safe integer range");
      }
      if (!atom.select) fail(cursor.text, suffix, `a source selector is not valid for ${atom.expected}`);
      value = new Pattern<T>(mapAtoms<T>(value._node, (entry) => atom.select!(entry, selector)));
    } else if (character === undefined) {
      return value;
    } else {
      return value;
    }
  }
}

/** Parses one mini-notation string into a pattern spanning a single cycle. */
export function parseMiniNotation<T = { readonly sourceIndex: number }>(
  text: string,
  atom: AtomReader<T> = TRIGGER_ATOM as unknown as AtomReader<T>,
): Pattern<T> {
  if (typeof text !== "string" || text.trim() === "") {
    throw new AudioCodeError("INVALID_MINI_NOTATION", "mini-notation must be a non-empty string");
  }
  return parseSequence({ text, index: 0 }, undefined, atom);
}

/** How many slots the top level of a notation string divides its cycle into. */
export function topLevelSlots(text: string): number {
  let slots = 0;
  let depth = 0;
  let inToken = false;
  for (const character of text) {
    if (character === "[" || character === "<") { if (depth === 0 && !inToken) slots += 1; depth += 1; inToken = true; continue; }
    if (character === "]" || character === ">") { depth -= 1; continue; }
    if (depth > 0) continue;
    if (/\s/.test(character)) { inToken = false; continue; }
    if (!inToken) { slots += 1; inToken = true; }
  }
  return Math.max(slots, 1);
}
