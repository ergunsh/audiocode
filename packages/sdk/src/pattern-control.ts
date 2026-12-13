import { Pattern, cycleRange, type PatternNodeIr } from "./pattern.js";
import { AudioCodeError, type Hz } from "./units.js";
import { ratCmp, ratDiv, ratFromNumber, ratMul, type Rational } from "./rational.js";
import { PatternClock, type TempoMap, type MeterMap } from "./musical-time.js";
import { beatRationalFrom } from "./notes.js";
import { rational } from "./rational.js";
import { canonicalNumber } from "./canonical.js";

export interface PatternControlOptions {
  readonly interpolation: "step" | "linear";
  readonly rate?: Hz;
}

export interface PatternControlContext {
  readonly durationBeats: Rational;
  readonly bpm: number;
  readonly tempoMap?: TempoMap;
  readonly meterMap?: MeterMap;
}

const UNITS = new Set(["scalar", "db-gain", "bipolar", "norm"]);

function scalar(value: unknown): { unit: string; value: number } {
  if (typeof value === "number" && Number.isFinite(value)) return { unit: "scalar", value };
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as { unit?: unknown; value?: unknown };
    if (typeof record.unit === "string" && UNITS.has(record.unit) && record.unit !== "scalar"
      && typeof record.value === "number" && Number.isFinite(record.value)
      && Object.getOwnPropertySymbols(value).length === 0
      && Object.keys(value).every(key => key === "unit" || key === "value")
      && (record.unit !== "norm" || (record.value >= 0 && record.value <= 1))
      && (record.unit !== "bipolar" || (record.value >= -1 && record.value <= 1))) {
      return { unit: record.unit, value: record.value };
    }
  }
  throw new AudioCodeError("INVALID_CONTROL", "pattern controls require finite numbers, DbGain, Bipolar or Norm values");
}

function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

/** Snapshot the ordinary pattern expression, including its query metadata. */
export function patternControlSpec<T>(source: Pattern<T>, options: PatternControlOptions): {
  readonly unit: string; readonly parameters: Readonly<Record<string, unknown>>;
} {
  if (options === null || typeof options !== "object" || Array.isArray(options)
    || Reflect.ownKeys(options).some(key => key !== "interpolation" && key !== "rate")
    || !["step", "linear"].includes(options.interpolation)
    || (options.rate !== undefined && (options.rate?.unit !== "hz"
      || !Number.isFinite(options.rate.value) || options.rate.value <= 0 || options.rate.value > 96_000))) {
    throw new AudioCodeError("INVALID_CONTROL", "pattern conversion requires step/linear interpolation and an optional positive rate up to 96000 Hz");
  }
  let unit: string | undefined;
  let nodes = 0;
  const active = new Set<PatternNodeIr>();
  const visit = (node: PatternNodeIr, depth = 0): void => {
    if (++nodes > 100_000 || depth > 128) {
      throw new AudioCodeError("PATTERN_RESOURCE_LIMIT", "pattern control expression exceeds its node or depth bound");
    }
    if (node === null || typeof node !== "object" || typeof node.kind !== "string" || active.has(node)) {
      throw new AudioCodeError("INVALID_CONTROL", "pattern control expression must be an acyclic pattern");
    }
    active.add(node);
    if (node.kind === "atom") {
      const next = scalar(node.value).unit;
      if (unit !== undefined && unit !== next) throw new AudioCodeError("UNIT_MISMATCH", "pattern control values must share one unit");
      unit = next;
    }
    if ("children" in node) {
      if (!Array.isArray(node.children)) throw new AudioCodeError("INVALID_CONTROL", "pattern children must be an array");
      node.children.forEach(child => visit(child, depth + 1));
    }
    if ("child" in node) visit(node.child, depth + 1);
    if ("base" in node) { visit(node.base, depth + 1); visit(node.transformed, depth + 1); }
    if (node.kind === "set-parameter") {
      throw new AudioCodeError("INVALID_CONTROL", "instrument parameter binding patterns cannot become scalar controls");
    }
    active.delete(node);
  };
  visit(source._node);
  if (unit === undefined) throw new AudioCodeError("INVALID_CONTROL", "an empty pattern has no control value");
  return Object.freeze({ unit, parameters: freezeTree({
    node: structuredClone(source._node), cycleLength: { ...source._cycleLength },
    ...(source._explicitId === undefined ? {} : { explicitId: source._explicitId }),
    ...(source._randomStreamId === undefined ? {} : { randomStreamId: source._randomStreamId }),
    ...(source._seed === undefined ? {} : { seed: source._seed }),
    interpolation: options.interpolation, rateHz: options.rate?.value ?? null,
  }) });
}

/** Query the same rational pattern engine used for notes, once over the song. */
function queryPatternControl(
  parameters: Readonly<Record<string, unknown>>,
  expectedUnit: string,
  context: PatternControlContext,
): Readonly<Record<string, unknown>> {
  const metadata = parameters as unknown as {
    node: PatternNodeIr; cycleLength: { unit: "beats" | "bars"; value: number };
    explicitId?: string; randomStreamId?: string; seed?: number;
    interpolation: "step" | "linear"; rateHz: number | null;
  };
  const source = new Pattern(metadata.node, {
    cycleLength: metadata.cycleLength,
    ...(metadata.explicitId === undefined ? {} : { explicitId: metadata.explicitId }),
    ...(metadata.randomStreamId === undefined ? {} : { randomStreamId: metadata.randomStreamId }),
    ...(metadata.seed === undefined ? {} : { seed: metadata.seed }),
  });
  const cycleBeats = ratFromNumber(metadata.cycleLength.value * (metadata.cycleLength.unit === "bars" ? 4 : 1));
  const meter = context.meterMap?.points;
  const mapped = context.tempoMap && context.meterMap && (context.tempoMap.points.length > 1 || meter!.length > 1 || meter![0]!.numerator !== 4 || meter![0]!.denominator !== 4);
  const clock = mapped ? new PatternClock({tempoMap:context.tempoMap!,meterMap:context.meterMap!,origin:rational(0)},metadata.cycleLength.unit,metadata.cycleLength.value) : undefined;
  const events = source.query(cycleRange(0, clock ? clock.cycleAtBeat(context.durationBeats) : ratDiv(context.durationBeats, cycleBeats)), {
    rootSeed: 0, cycleBeats, bpm: context.bpm, ...(clock ? {clock} : {}),
  });
  if (!events.length) throw new AudioCodeError("INVALID_CONTROL", "pattern has no control values within the project span");
  const points: Array<{ at: Readonly<Record<string, string | number>>; value: unknown }> = [];
  let previous: typeof events[number] | undefined;
  for (const event of events) {
    const value = scalar(event.value);
    if (value.unit !== expectedUnit) throw new AudioCodeError("UNIT_MISMATCH", "pattern control value unit changed during querying");
    if (previous && ratCmp(previous.start, event.start) === 0) {
      if (scalar(previous.value).value !== value.value) {
        throw new AudioCodeError("AMBIGUOUS_CONTROL_VALUE", "simultaneous pattern control values must agree");
      }
      continue;
    }
    if (clock) {
      const beat = clock.beatAtCycle(event.start);
      points.push({at:{unit:"beats",...beatRationalFrom(beat.n,beat.d)},value:event.value});
      previous = event;
      continue;
    }
    const milliseconds = ratDiv(ratMul(ratMul(event.start, cycleBeats), ratFromNumber(60_000)), ratFromNumber(context.bpm));
    const at = Number(canonicalNumber(Number(milliseconds.n) / Number(milliseconds.d)));
    if (!Number.isFinite(at) || (points.length && at <= (points[points.length - 1]!.at.value as number))) {
      throw new AudioCodeError("PATTERN_RESOURCE_LIMIT", "pattern control points exceed representable time resolution");
    }
    points.push({ at: { unit: "ms", value: at }, value: event.value });
    previous = event;
  }
  return freezeTree({ points, interpolation: metadata.interpolation, rateHz: metadata.rateHz,
    ...(clock ? {clock:{tempoMap:context.tempoMap,meterMap:context.meterMap}} : {}) });
}

export function lowerPatternControl(parameters: Readonly<Record<string, unknown>>, expectedUnit: string,
  context: PatternControlContext): Readonly<Record<string, unknown>> {
  try { return queryPatternControl(parameters, expectedUnit, context); }
  catch (error) {
    if (error instanceof AudioCodeError) throw error;
    throw new AudioCodeError("INVALID_CONTROL", "pattern control query is malformed");
  }
}
