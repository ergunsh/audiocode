import capabilities from "./voice-capabilities.json" with { type: "json" };
import type { LoweredGraph } from "./graph.js";
import { AudioCodeError } from "./units.js";

/** Code-owned node admission; Rust consumes the same manifest independently. */
export function validateVoiceCapabilities(graph: LoweredGraph): void {
  const nodes: Readonly<Record<string, { minInputs: number; maxInputs: number | null; parameters: readonly string[] }>> = capabilities.nodes;
  for (const node of Object.values(graph.nodes)) {
    const capability = nodes[node.type];
    if (!capability) {
      if (capabilities.specializedOnly.includes(node.type)) continue;
      throw new AudioCodeError("UNSUPPORTED_NODE", `unsupported voice node: ${node.type}`, { node: node.id, context: "voice" });
    }
    if (node.inputs.length < capability.minInputs || (capability.maxInputs !== null && node.inputs.length > capability.maxInputs)) {
      throw new AudioCodeError("INVALID_VOICE_TEMPLATE", `invalid ${node.type} input count`, { node: node.id, context: "voice" });
    }
    for (const key of Object.keys(node.parameters)) {
      if (!capability.parameters.includes(key)) throw new AudioCodeError("UNKNOWN_PARAM", `unknown ${node.type} parameter: ${key}`, { node: node.id, context: "voice" });
    }
  }
}
