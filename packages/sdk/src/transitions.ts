import { AudioCodeError, bars, beats, type Bars, type Beats } from "./units.js";
import { clockRational, type MeterMap } from "./musical-time.js";
import { rational, ratAdd, ratCmp, ratSub, type Rational } from "./rational.js";
import type { SectionInstance } from "./arrangement.js";

export class Transition {
  readonly kind: "cut" | "fade" | "overlap";
  readonly duration?: Beats | Bars;
  constructor(kind: "cut" | "fade" | "overlap", duration?: Beats | Bars) {
    if (!["cut", "fade", "overlap"].includes(kind)
      || (kind === "cut" ? duration !== undefined : !duration
        || !["beats", "bars"].includes(duration.unit)
        || !Number.isFinite(duration.value) || duration.value <= 0)) {
      throw new AudioCodeError("INVALID_TRANSITION", "transition requires cut or a positive Beats/Bars fade or overlap");
    }
    this.kind = kind;
    if (duration) this.duration = duration.unit === "beats" ? beats(duration.value) : bars(duration.value);
    Object.freeze(this);
  }
}

function timed(kind: "fade" | "overlap", options: { duration: Beats | Bars }): Transition {
  if (!options || typeof options !== "object" || Array.isArray(options)
    || Reflect.ownKeys(options).some(key => key !== "duration")) {
    throw new AudioCodeError("INVALID_TRANSITION", "transition requires only a duration option");
  }
  return new Transition(kind, options.duration);
}
export const transition = Object.freeze({
  cut: (): Transition => new Transition("cut"),
  fade: (options: { duration: Beats | Bars }): Transition => timed("fade", options),
  overlap: (options: { duration: Beats | Bars }): Transition => timed("overlap", options),
});

/** Clock-aware layout before pattern/clip lowering. Direct clips never enter this sequence. */
export function sectionLayout(instances: readonly SectionInstance[], meter: MeterMap): readonly {
  start: Rational; end: Rational; transitionIn?: Transition; transitionOut?: Transition;
}[] {
  const selected = instances.map(({ base, effective }) => ({
    transitionIn: effective.transitionIn ?? base.transitionIn,
    transitionOut: effective.transitionOut ?? base.transitionOut,
  }));
  const fail = (message: string): never => { throw new AudioCodeError("INVALID_TRANSITION", message); };
  const shift = (at: Rational, value: Transition, backward: boolean): Rational => {
    const duration = value.duration!;
    const amount = clockRational(duration.value), signed = backward ? ratSub(rational(0), amount) : amount;
    return duration.unit === "beats" ? ratAdd(at, signed) : meter.beatAtBar(ratAdd(meter.barAtBeat(at), signed));
  };
  const output: { start: Rational; end: Rational; transitionIn?: Transition; transitionOut?: Transition }[] = [];
  for (const [index, instance] of instances.entries()) {
    const current = selected[index]!, previous = output.at(-1);
    const left = selected[index - 1]?.transitionOut, right = current.transitionIn;
    if (previous && left && right) throw new AudioCodeError("AMBIGUOUS_TRANSITION", "adjacent sections declare both transitionOut and transitionIn");
    if ((!previous && right?.kind === "overlap") || (index === instances.length - 1 && current.transitionOut?.kind === "overlap")) {
      fail("overlap requires two adjacent sections");
    }
    const boundary = previous ? left ?? right : undefined;
    const start = previous ? boundary?.kind === "overlap" ? shift(previous.end, boundary, true) : previous.end : rational(0);
    const end = ratAdd(start, meter.spanAt(start, instance.effective.length));
    if (previous && boundary?.kind === "overlap" && (ratCmp(start, previous.start) < 0 || ratCmp(end, previous.end) < 0)) {
      fail("overlap cannot exceed either adjacent section's length");
    }
    if (right?.kind === "fade" && ratCmp(shift(start, right, false), end) > 0
      || current.transitionOut?.kind === "fade" && ratCmp(shift(end, current.transitionOut, true), start) < 0) {
      fail("fade duration exceeds its section");
    }
    output.push({start, end, ...(current.transitionIn ? {transitionIn: current.transitionIn} : {}), ...(current.transitionOut ? {transitionOut: current.transitionOut} : {})});
  }
  return output;
}
