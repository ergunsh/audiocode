/** CPU-heavy JSON/projection work stays outside the playback coordinator. */
import { createReadStream } from "node:fs";
import { basename } from "node:path";
import { semanticHash } from "../canonical.js";
import type { CompilerProvenance } from "../compiler-provenance.js";
import type { ProjectIR } from "../ir.js";
import { AudioCodeError } from "../units.js";
import { projectParts } from "./parts.js";

async function readBounded(path: string, limit: number): Promise<string> {
  const chunks: Buffer[] = []; let length = 0;
  for await (const chunk of createReadStream(path, {highWaterMark: 256 * 1024})) {
    const bytes = Buffer.from(chunk); length += bytes.length;
    if (length > limit) throw new AudioCodeError("RESOURCE_LIMIT", "metadata input exceeds its byte limit");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

try {
  const request = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64url").toString("utf8")) as {
    irPath: string; provenancePath: string; projectHash: string;
  };
  const ir = JSON.parse(await readBounded(request.irPath, 64 * 1024 * 1024)) as ProjectIR;
  const provenance = JSON.parse(await readBounded(request.provenancePath, 4 * 1024 * 1024)) as CompilerProvenance;
  const provenanceHash = semanticHash(provenance);
  if (provenance.projectHash !== request.projectHash
    || basename(request.provenancePath) !== `${request.projectHash.slice(7)}.${provenanceHash.slice(7)}.provenance.json`) {
    throw new AudioCodeError("STALE_COMPANION_QUERY", "compiler provenance no longer matches its prepared identity");
  }
  const output = JSON.stringify({ok: true, provenanceHash, parts: projectParts(ir, provenance)});
  if (Buffer.byteLength(output) > 1024 * 1024) throw new AudioCodeError("RESOURCE_LIMIT", "part metadata exceeds 1 MiB");
  console.log(output);
} catch (error) {
  const failure = error instanceof AudioCodeError ? error : new AudioCodeError("INVALID_COMPANION_METADATA", error instanceof Error ? error.message : String(error));
  console.log(JSON.stringify({ok: false, error: {code: failure.code, message: failure.message}}));
  process.exitCode = 1;
}
