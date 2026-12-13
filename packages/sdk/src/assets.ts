import { semanticHash } from "./canonical.js";
import type { AssetIR } from "./ir.js";

import type { DbFS, Ms, TimeRange } from "./units.js";
import { AudioCodeError, dbfs, ms } from "./units.js";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

export type BufferTransform =
  | Readonly<{ type: "slice"; range: TimeRange }>
  | Readonly<{ type: "reverse" }>
  | Readonly<{ type: "fade"; in: Ms; out: Ms; curve: "linear" | "exponential" | "logarithmic" | "step" }>
  | Readonly<{ type: "trim"; threshold: DbFS; head: boolean; tail: boolean }>;

export class Buffer {
  readonly logicalName: string;
  readonly transforms: readonly BufferTransform[];
  readonly explicitId?: string;
  constructor(logicalName: string, transforms: readonly BufferTransform[] = [], explicitId?: string) {
    if (!NAME.test(logicalName) || logicalName.includes("..") || logicalName.startsWith("/")) throw new AudioCodeError("MISSING_SAMPLE", `invalid logical sample name: ${logicalName}`);
    this.logicalName = logicalName;
    this.transforms = Object.freeze([...transforms]);
    if (explicitId !== undefined) this.explicitId = explicitId;
    Object.freeze(this);
  }
  id(name: string): Buffer {
    if (!/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(name)) throw new AudioCodeError("INVALID_ID", `invalid public ID: ${name}`);
    return new Buffer(this.logicalName, this.transforms, name);
  }
  slice(range: TimeRange): Buffer { return new Buffer(this.logicalName, [...this.transforms, { type: "slice", range }]); }
  reverse(): Buffer { return new Buffer(this.logicalName, [...this.transforms, { type: "reverse" }]); }
  fade(options: { in?: Ms; out?: Ms; curve?: "linear" | "exponential" | "logarithmic" | "step" }): Buffer {
    return new Buffer(this.logicalName, [...this.transforms, { type: "fade", in: options.in ?? ms(0), out: options.out ?? ms(0), curve: options.curve ?? "linear" }]);
  }
  trim(options: { threshold?: DbFS; head?: boolean; tail?: boolean } = {}): Buffer {
    return new Buffer(this.logicalName, [...this.transforms, { type: "trim", threshold: options.threshold ?? dbfs(-60), head: options.head ?? true, tail: options.tail ?? true }]);
  }
}

export function sample(logicalName: string): Buffer { return new Buffer(logicalName); }

/** @internal Asset interpretation identity, separate from raw planar PCM. */
export function assetObjectHash(asset: Pick<AssetIR, "pcmHash" | "sampleRate" | "channels" | "frames">): string {
  return semanticHash({ kind: "asset-pcm-shape-v1", pcmHash: asset.pcmHash,
    sampleRate: asset.sampleRate, channels: asset.channels, frames: asset.frames });
}
