import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { stat } from "node:fs/promises";
import { nativeEnginePath, type PreparedProject } from "../runtime.js";
import { AudioCodeError } from "../units.js";

const failed = () => new AudioCodeError("COMPANION_QUERY_FAILED", "metadata worker failed or exceeded its bounds");
const cancelled = () => new AudioCodeError("CANCELLED", "metadata query was cancelled");

/** One read-only worker per selected project, retired between bursts of pages.
 * The server already admits one query. No background queue or audio ownership. */
export class MetadataReader {
  #worker: {key: string; child: ChildProcessWithoutNullStreams} | undefined;
  #idle: NodeJS.Timeout | undefined;
  #active: AbortController | undefined;

  close(): void {
    this.#active?.abort();
    this.#retire();
  }

  #retire(): void {
    clearTimeout(this.#idle);
    this.#worker?.child.kill();
    this.#worker = undefined;
  }

  async read(prepared: PreparedProject, input: string, caller: AbortSignal): Promise<unknown> {
    if (caller.aborted) throw cancelled();
    if (this.#active) throw new AudioCodeError("RESOURCE_LIMIT", "one metadata page may run at a time");
    if (Buffer.byteLength(input) > 16 * 1024) throw new AudioCodeError("RESOURCE_LIMIT", "companion query exceeds 16 KiB");
    this.#active = new AbortController();
    const signal = AbortSignal.any([caller, this.#active.signal]);
    try {
      const engine = nativeEnginePath();
      // Reopen if the immutable build artifact was removed, regenerated or
      // replaced. Native validation and the project hash remain authoritative.
      const file = await stat(prepared.irPath, {bigint: true}).catch(() => undefined);
      if (signal.aborted) throw cancelled();
      if (!file?.isFile()) {
        this.#retire();
        throw new AudioCodeError("IO_ERROR", "metadata project is unavailable");
      }
      const key = JSON.stringify([engine, prepared.irPath, prepared.projectHash,
        String(file.dev), String(file.ino), String(file.size), String(file.ctimeNs), String(file.mtimeNs)]);
      clearTimeout(this.#idle);
      if (this.#worker?.key !== key) {
        this.#retire();
        const child = spawn(engine, ["companion-metadata", "--ir", prepared.irPath]);
        this.#worker = {key, child};
        const retire = () => { if (this.#worker?.child === child) this.#retire(); };
        child.once("error", retire);
        child.once("exit", retire);
        child.stdin.on("error", retire);
        child.stdout.on("error", retire);
        child.stderr.resume();
      }
      const child = this.#worker.child;
      return await new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let length = 0;
        const timeout = setTimeout(() => fail(new AudioCodeError("COMPANION_QUERY_TIMEOUT",
          "metadata worker exceeded its 5-second deadline")), 5000);
        const cleanup = () => {
          clearTimeout(timeout);
          signal.removeEventListener("abort", abort);
          child.off("close", closed);
          child.stdout.off("data", receive);
        };
        const fail = (error: AudioCodeError) => {
          cleanup();
          this.#retire();
          reject(error);
        };
        const abort = () => fail(cancelled());
        const closed = () => fail(failed());
        const receive = (chunk: Buffer) => {
          length += chunk.length;
          const end = chunk.indexOf(10);
          if (length > 1024 * 1024 + 1 || (end !== -1 && end !== chunk.length - 1)) return fail(failed());
          chunks.push(chunk);
          if (end === -1) return;
          try {
            const page = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (page?.ok === false && typeof page.error?.code === "string" && typeof page.error.message === "string") {
              return fail(new AudioCodeError(page.error.code, page.error.message));
            }
            if (page?.projectHash !== prepared.projectHash || this.#worker?.child !== child) return fail(failed());
            cleanup();
            this.#idle = setTimeout(() => this.#retire(), 1000).unref();
            resolve(page);
          } catch { fail(failed()); }
        };
        signal.addEventListener("abort", abort, {once: true});
        child.once("close", closed);
        child.stdout.on("data", receive);
        child.stdin.write(input + "\n");
      });
    } finally { this.#active = undefined; }
  }
}
