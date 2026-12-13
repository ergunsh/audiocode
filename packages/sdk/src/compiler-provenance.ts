/** Internal display sidecar. Never serialized into canonical IR or audio hashes. */
import type { CompiledArtifact, ProjectIR } from "./ir.js";

export type IdentityKind = "pattern" | "instrument" | "clip" | "section" | "arrangement" | "bus" | "master" | "effect" | "graph" | "node";
export type IdentityOrigin =
  | { readonly kind: "authored" | "derived"; readonly authoredId: string }
  | { readonly kind: "generated" | "implicit" };
export interface CompilerProvenance {
  readonly version: "compiler-provenance-v1";
  readonly projectHash: string;
  readonly identities: readonly {
    readonly kind: IdentityKind;
    readonly id: string;
    readonly origins: readonly IdentityOrigin[];
  }[];
}

const sidecars = new WeakMap<CompiledArtifact, CompilerProvenance>();
export function compilerProvenance(artifact: CompiledArtifact): CompilerProvenance | undefined {
  return sidecars.get(artifact);
}

/** More than one authored/generated object can lower to the same canonical ID. */
export class IdentityRecorder {
  private readonly entries = new Map<string, { kind: IdentityKind; id: string; origins: Map<string, IdentityOrigin> }>();
  record(kind: IdentityKind, id: string, authoredId?: string, implicit = false): void {
    const origin: IdentityOrigin = authoredId === undefined
      ? { kind: implicit ? "implicit" : "generated" }
      : { kind: authoredId === id ? "authored" : "derived", authoredId };
    const key = JSON.stringify([kind, id]);
    const entry = this.entries.get(key) ?? { kind, id, origins: new Map<string, IdentityOrigin>() };
    entry.origins.set(JSON.stringify(origin), Object.freeze(origin));
    this.entries.set(key, entry);
  }

  attach(artifact: CompiledArtifact): void {
    const tables: readonly [IdentityKind, keyof ProjectIR][] = [
      ["pattern", "patterns"], ["instrument", "instruments"], ["clip", "clips"],
      ["section", "sections"], ["arrangement", "arrangements"], ["bus", "buses"],
      ["master", "masters"], ["effect", "effects"], ["graph", "dspGraphs"],
    ];
    // Only compiler-created infrastructure lacks a recorded authored origin.
    for (const [kind, table] of tables) {
      for (const id of Object.keys(artifact.ir[table])) {
        if (!this.entries.has(JSON.stringify([kind, id]))) this.record(kind, id, undefined, true);
      }
    }
    for (const graph of Object.values(artifact.ir.dspGraphs)) {
      // Source roots and authored aliases are display candidates; internal DSP
      // implementation nodes are deliberately absent from the companion view.
      for (const id of new Set([graph.root, ...Object.values(graph.aliases)])) {
        const node = graph.nodes[id];
        if (node) this.record("node", node.id, node.explicitId);
      }
    }
    const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
    const identities = [...this.entries.values()]
      .sort((a, b) => compare(a.kind, b.kind) || compare(a.id, b.id))
      .map(({ kind, id, origins }) => Object.freeze({ kind, id,
        origins: Object.freeze([...origins].sort(([a], [b]) => compare(a, b)).map(([, value]) => value)),
      }));
    sidecars.set(artifact, Object.freeze({ version: "compiler-provenance-v1", projectHash: artifact.projectHash, identities: Object.freeze(identities) }));
  }
}
