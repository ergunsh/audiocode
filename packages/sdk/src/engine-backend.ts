// Keep the build, SDK, CLI, packager and verification entry points on the
// same default. Explicit AUDIOCODE_ENGINE paths take precedence at runtime.
export type EngineBackend = "rust" | "blood";
export const defaultBackend: EngineBackend = "blood";

export function engineBackend(value = process.env.AUDIOCODE_BACKEND): EngineBackend {
  if (value === undefined || value === "") return defaultBackend;
  if (value === "rust" || value === "blood") return value;
  throw new Error("AUDIOCODE_BACKEND must be rust or blood");
}

export function localEngineFile(backend: EngineBackend): string {
  return backend === "blood" ? "blood/release/audio-engine" : "release/audio-engine";
}

export function hostEngineFile(backend: EngineBackend): string {
  return backend === "blood" ? "audio-engine-blood" : "audio-engine";
}
