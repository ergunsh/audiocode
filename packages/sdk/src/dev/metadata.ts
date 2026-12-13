import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { nativeEnginePath, type PreparedProject } from "../runtime.js";
import { AudioCodeError } from "../units.js";
import type { MetadataReader } from "./metadata-reader.js";

export type MetadataKind = "parts" | "timeline" | "notes" | "grid" | "waveform";
function run(file: string, args: readonly string[], input: string | undefined, signal: AbortSignal, timeoutMs = 5000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {encoding: "utf8", maxBuffer: 1024 * 1024 + 1024, timeout: timeoutMs, signal}, (error, stdout) => {
      if (signal.aborted) { reject(new AudioCodeError("CANCELLED", "metadata query was cancelled")); return; }
      if (error?.killed && error.signal === "SIGTERM") {
        reject(new AudioCodeError("COMPANION_QUERY_TIMEOUT", `metadata worker exceeded its ${timeoutMs / 1000}-second deadline`));
        return;
      }
      try {
        const value = JSON.parse(stdout) as {ok?: boolean; error?: {code: string; message: string}};
        if (value.ok === false && value.error) throw new AudioCodeError(value.error.code, value.error.message);
        if (error) throw new AudioCodeError("COMPANION_QUERY_FAILED", "metadata worker failed or exceeded its bounds");
        resolve(value);
      } catch (failure) {
        reject(failure instanceof AudioCodeError ? failure : new AudioCodeError("COMPANION_QUERY_FAILED", error?.message ?? "invalid metadata worker response"));
      }
    });
    // A rejected/aborted child may close stdin before this write completes.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

export async function queryMetadata(
  kind: MetadataKind, prepared: PreparedProject, provenancePath: string,
  sampleRate: number, input: Record<string, unknown>, signal: AbortSignal,
  reader?: MetadataReader,
): Promise<unknown> {
  if (kind === "parts" || kind === "waveform") reader?.close();
  if (kind === "parts") {
    if (Object.keys(input).length) throw new AudioCodeError("INVALID_COMPANION_QUERY", "part projection takes no viewport fields");
    const request = Buffer.from(JSON.stringify({irPath: prepared.irPath, projectHash: prepared.projectHash, provenancePath})).toString("base64url");
    return run(process.execPath, [fileURLToPath(new URL("./metadata-child.js", import.meta.url)), request], undefined, signal);
  }
  const allowed = new Set(kind === "waveform" ? ["startFrame", "endFrame", "sourceId", "kind", "bins"] : ["startFrame", "endFrame", ...(kind === "grid" ? [] : ["offset", "limit"]), ...(kind === "notes" ? ["sourceId", "sourceIds"] : [])]);
  if (Object.keys(input).some(key => !allowed.has(key))) throw new AudioCodeError("INVALID_COMPANION_QUERY", "unknown metadata query field");
  const query = {...input, version: `companion-${kind}-v1`, projectHash: prepared.projectHash, sampleRate};
  if (reader && kind !== "waveform") return reader.read(prepared, JSON.stringify(query), signal);
  // Waveforms execute real source DSP, unlike parts and timing projections.
  // Native viewport/history/node-frame and memory limits bound this longer job;
  // disconnects still abort it and the server admits one worker per project.
  return run(nativeEnginePath(), [`companion-${kind}`, "--ir", prepared.irPath, "--options", "-", ...(kind === "waveform" ? ["--artifact-root", prepared.artifactRoot] : [])], JSON.stringify(query), signal, kind === "waveform" ? 60_000 : 5000);
}
