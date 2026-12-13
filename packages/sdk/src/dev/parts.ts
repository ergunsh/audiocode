/** Factual routing projection of already native-validated canonical IR.
 * Musical placement remains owned by the native companion queries. */
import { semanticHash } from "../canonical.js";
import type { CompilerProvenance, IdentityKind, IdentityOrigin } from "../compiler-provenance.js";
import type { BusInputIR, ProjectIR } from "../ir.js";
import { AudioCodeError } from "../units.js";

export type PartNodeKind = "master" | "bus" | "pattern" | "clip" | "graph";
export interface PartNode {
  readonly key: string;
  readonly kind: PartNodeKind;
  readonly id: string;
  readonly origins: readonly IdentityOrigin[];
  readonly audiblePath: boolean;
  readonly directToMaster: boolean;
  readonly instrumentId?: string;
  readonly rootId?: string;
  readonly rootOrigins?: readonly IdentityOrigin[];
}
export interface PartEdge {
  readonly from: string;
  readonly to: string;
  readonly role: "input" | "send" | "detector";
  readonly preFader?: boolean;
}
export interface PartLane {
  readonly key: string;
  readonly role: "part" | "return";
  readonly sources: readonly string[];
  readonly noteData: "available" | "unavailable";
}
export interface PartsProjection {
  readonly version: "companion-parts-v1";
  readonly projectHash: string;
  readonly nodes: readonly PartNode[];
  readonly edges: readonly PartEdge[];
  readonly lanes: readonly PartLane[];
}
export const PART_LIMITS = Object.freeze({nodes: 4096, edges: 16384, depth: 64});
export const partKey = (kind: PartNodeKind, id: string): string => JSON.stringify([kind, id]);

export function projectParts(ir: ProjectIR, provenance: CompilerProvenance): PartsProjection {
  const hash = semanticHash(ir);
  if (provenance.version !== "compiler-provenance-v1" || provenance.projectHash !== hash) {
    throw new AudioCodeError("STALE_COMPANION_QUERY", "identity provenance belongs to another canonical project");
  }
  const origins = new Map(provenance.identities.map(row => [JSON.stringify([row.kind, row.id]), row.origins]));
  const identities = (kind: IdentityKind, id: string): readonly IdentityOrigin[] => {
    const value = origins.get(JSON.stringify([kind, id]));
    if (!value) throw new AudioCodeError("INVALID_COMPANION_METADATA", `missing compiler provenance for ${kind}:${id}`);
    return value;
  };
  const nodes = new Map<string, Omit<PartNode, "audiblePath" | "directToMaster">>();
  const edges: PartEdge[] = [];
  const node = (kind: PartNodeKind, id: string): string => {
    const key = partKey(kind, id);
    if (!nodes.has(key)) {
      if (nodes.size === PART_LIMITS.nodes) throw new AudioCodeError("RESOURCE_LIMIT", "part projection exceeds 4096 nodes");
      const pattern = kind === "pattern" ? ir.patterns[id] : undefined;
      const graph = kind === "graph" ? ir.dspGraphs[id] : undefined;
      if ((kind === "pattern" && !pattern) || (kind === "graph" && !graph)
        || (kind === "clip" && !ir.clips[id]) || (kind === "bus" && !ir.buses[id]) || (kind === "master" && !ir.masters[id])) {
        throw new AudioCodeError("INVALID_COMPANION_METADATA", `missing routing target ${key}`);
      }
      nodes.set(key, {key, kind, id, origins: identities(kind, id),
        ...(pattern ? {instrumentId: pattern.instrument} : {}), ...(graph ? {rootId: graph.root, rootOrigins: identities("node", graph.root)} : {})});
    }
    return key;
  };
  const edge = (from: string, to: string, role: PartEdge["role"], preFader?: boolean): void => {
    if (edges.length === PART_LIMITS.edges) throw new AudioCodeError("RESOURCE_LIMIT", "part projection exceeds 16384 routing edges");
    edges.push(Object.freeze({from, to, role, ...(preFader === undefined ? {} : {preFader})}));
  };
  const arrangementSources = (id: string): string[] => {
    const arrangement = ir.arrangements[id];
    if (!arrangement) throw new AudioCodeError("INVALID_COMPANION_METADATA", "arrangement input is missing");
    const sources = new Set<string>();
    for (const item of arrangement.items) {
      if (item.kind === "clip") sources.add(node("clip", item.clip));
      else {
        const section = ir.sections[item.localOverrides[0]?.replacementSection ?? item.section];
        if (!section) throw new AudioCodeError("INVALID_COMPANION_METADATA", "effective section is missing");
        for (const source of section.sources) sources.add(node("pattern", source.pattern));
        for (const clip of section.clips) sources.add(node("clip", clip));
      }
    }
    return [...sources];
  };
  const inputKeys = (input: BusInputIR): string[] => {
    switch (input.kind) {
      case "bus": return [node("bus", input.bus)];
      case "send": return [node("bus", input.source)];
      case "playable": return input.patterns.map(id => node("pattern", id));
      case "clip": return [node("clip", input.clip)];
      case "graph": return [node("graph", input.graph)];
      case "arrangement": return arrangementSources(input.arrangement);
    }
  };
  for (const bus of Object.values(ir.buses)) {
    const key = node("bus", bus.id);
    for (const input of bus.inputs) {
      for (const source of inputKeys(input)) edge(source, key, input.kind === "send" ? "send" : "input", input.kind === "send" ? input.preFader : undefined);
    }
    const detector = bus.duck?.source;
    if (detector?.kind === "bus") edge(node("bus", detector.bus), key, "detector");
    else if (detector) {
      const patterns = detector.kind === "placed-pattern" ? detector.patterns : detector.sources.map(source => source.pattern);
      for (const id of patterns) edge(node("pattern", id), key, "detector");
    }
  }
  const master = ir.masters[ir.roots.master];
  if (!master) throw new AudioCodeError("INVALID_COMPANION_METADATA", "master routing target is missing");
  const root = node("master", master.id);
  edge(node("bus", master.input), root, "input");
  const incoming = new Map<string, PartEdge[]>();
  const outgoing = new Map<string, PartEdge[]>();
  for (const item of edges) {
    const inputs = incoming.get(item.to) ?? []; inputs.push(item); incoming.set(item.to, inputs);
    const outputs = outgoing.get(item.from) ?? []; outputs.push(item); outgoing.set(item.from, outputs);
  }
  const walk = (start: string, includeSends: boolean): Set<string> => {
    const reached = new Set<string>();
    const visit = (key: string, depth: number): void => {
      if (depth > PART_LIMITS.depth) throw new AudioCodeError("RESOURCE_LIMIT", "part routing exceeds 64 levels");
      if (reached.has(key)) return;
      reached.add(key);
      for (const input of incoming.get(key) ?? []) {
        if (input.role === "input" || (includeSends && input.role === "send")) visit(input.from, depth + 1);
      }
    };
    visit(start, 0);
    return reached;
  };
  const audible = walk(root, true), direct = walk(root, false);
  const returnKinds = new Map<string, boolean>();
  const isReturn = (id: string, depth = 0): boolean => {
    if (depth > PART_LIMITS.depth) throw new AudioCodeError("RESOURCE_LIMIT", "return routing exceeds 64 levels");
    if (returnKinds.has(id)) return returnKinds.get(id)!;
    const result = ir.buses[id]!.inputs.every(input => input.kind === "send" || (input.kind === "bus" && isReturn(input.bus, depth + 1)));
    returnKinds.set(id, result);
    return result;
  };
  const lanes = new Map<string, PartLane>();
  const lane = (key: string, role: PartLane["role"]): void => {
    const sources = [...walk(key, true)].filter(source => ["pattern", "clip", "graph"].includes(nodes.get(source)!.kind)).sort();
    lanes.set(key, Object.freeze({key, role, sources: Object.freeze(sources),
      noteData: sources.some(source => nodes.get(source)!.kind === "pattern") ? "available" : "unavailable"}));
  };
  for (const bus of Object.values(ir.buses)) {
    const key = partKey("bus", bus.id);
    if (!audible.has(key)) continue;
    if (isReturn(bus.id)) {
      // A shared return containing send buses is one return, with all exact
      // intermediate IDs and pre/post feed edges retained in the graph.
      const parents = (outgoing.get(key) ?? []).filter(item => item.role !== "detector");
      if (parents.some(item => nodes.get(item.to)!.kind === "master"
        || (nodes.get(item.to)!.kind === "bus" && !isReturn(nodes.get(item.to)!.id)))) lane(key, "return");
      continue;
    }
    const hasBusInput = bus.inputs.some(input => input.kind === "bus" || input.kind === "send");
    const hasArrangementInput = bus.inputs.some(input => input.kind === "arrangement");
    const implicit = identities("bus", bus.id).every(origin => origin.kind === "implicit");
    if (!hasBusInput && !hasArrangementInput && !implicit) lane(key, "part");
    else {
      // Aggregates remain graph nodes. Only their direct sound sources become
      // additional lanes; child buses keep their own independent part rows.
      for (const input of incoming.get(key) ?? []) {
        if (input.role === "input" && nodes.get(input.from)!.kind !== "bus") lane(input.from, "part");
      }
    }
  }
  const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
  edges.sort((a, b) => compare(a.to, b.to) || compare(a.from, b.from) || compare(a.role, b.role)
    || Number(a.preFader ?? false) - Number(b.preFader ?? false));
  const sortedNodes = [...nodes.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .map(value => Object.freeze({...value, audiblePath: audible.has(value.key), directToMaster: direct.has(value.key)}));
  return Object.freeze({version: "companion-parts-v1", projectHash: hash,
    nodes: Object.freeze(sortedNodes), edges: Object.freeze(edges),
    lanes: Object.freeze([...lanes.values()].sort((a, b) => compare(a.role, b.role) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)))});
}
