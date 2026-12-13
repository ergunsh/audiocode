import { semanticHash } from "./canonical.js";
import { Buffer } from "./assets.js";
import { Materialization, isRegisteredInstrument } from "./graph.js";
import type { Instrument } from "./instruments.js";
import { AudioCodeError } from "./units.js";

const SOURCE_ID = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
export type BankSource = Instrument | Buffer | Materialization;

export function isAudioSource(value: unknown): value is Buffer | Materialization {
  return value instanceof Buffer || value instanceof Materialization;
}

function isBankSource(value: unknown): value is BankSource {
  return isAudioSource(value) || isRegisteredInstrument(value);
}

/** An immutable positional or named bank of instruments and audio sources. */
export class SourceBank {
  readonly addressing: "positional" | "named";
  readonly entryNames: readonly string[];
  readonly _sources: readonly BankSource[];
  readonly explicitId?: string;

  constructor(addressing: "positional" | "named", sources: readonly BankSource[], entryNames: readonly string[] = [], explicitId?: string) {
    if (!Array.isArray(sources) || sources.length === 0 || !sources.every(isBankSource)) {
      throw new AudioCodeError("UNSUPPORTED_SOURCE", "bank() requires at least one Instrument or AudioSource");
    }
    if (!Array.isArray(entryNames) || !["positional", "named"].includes(addressing)
      || (addressing === "positional" && entryNames.length !== 0)
      || (addressing === "named" && (entryNames.length !== sources.length
        || entryNames.some((name, index) => typeof name !== "string" || !SOURCE_ID.test(name)
          || (index > 0 && entryNames[index - 1]! >= name))))) {
      throw new AudioCodeError("UNKNOWN_VARIANT_NAME", "bank addressing requires sorted unique names or unnamed positions");
    }
    if (explicitId !== undefined && (typeof explicitId !== "string" || !SOURCE_ID.test(explicitId))) {
      throw new AudioCodeError("INVALID_ID", `invalid public ID: ${String(explicitId)}`);
    }
    this.addressing = addressing;
    this.entryNames = Object.freeze([...entryNames]);
    this._sources = Object.freeze([...sources]);
    if (explicitId !== undefined) this.explicitId = explicitId;
    Object.freeze(this);
  }

  id(name: string): SourceBank { return new SourceBank(this.addressing, this._sources, this.entryNames, name); }

  structuralHash(): string {
    return semanticHash({
      addressing: this.addressing,
      entries: this._sources.map((source, index) => ({
        name: this.entryNames[index],
        ...(isRegisteredInstrument(source) ? { instrument: source.structuralHash() }
          : source instanceof Buffer ? { buffer: { logicalName: source.logicalName, transforms: source.transforms } }
          : { materialization: source.structuralHash }),
      })),
    });
  }
}

export function bank(...input: readonly BankSource[] | readonly [Readonly<Record<string, BankSource>>]): SourceBank {
  if (input.length === 1 && !isBankSource(input[0])) {
    const entries = input[0] as Readonly<Record<string, BankSource>>;
    if (entries === null || typeof entries !== "object" || Array.isArray(entries)
      || Reflect.ownKeys(entries).some((key) => typeof key !== "string")) {
      throw new AudioCodeError("UNSUPPORTED_SOURCE", "bank() requires sources or a named source map");
    }
    const names = Object.keys(entries).sort();
    return new SourceBank("named", names.map((name) => entries[name]!), names);
  }
  return new SourceBank("positional", input as readonly BankSource[]);
}
