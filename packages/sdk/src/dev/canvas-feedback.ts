import { constants, lstatSync, readdirSync } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveProjectPath } from "../project-loader.js";
import { AudioCodeError } from "../units.js";
import { validReceipt } from "../canvas.js";

const sessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// This runs only in the single-command CLI. Capture the initial identity before
// yielding so even a Keep immediately following invocation is observable.
function latest(path: string, session?: string) {
  let directory = dirname(path);
  for (const segment of [".audio", "canvas", basename(path)]) {
    directory = join(directory, segment);
    const info = lstatSync(directory, {throwIfNoEntry: false});
    if (!info) return;
    if (!info.isDirectory()) throw new AudioCodeError("INVALID_CANVAS", "Invalid Canvas feedback directory");
  }
  const names = session ? [session + ".json"] : readdirSync(directory);
  let result;
  for (const name of names) {
    const id = name.slice(0, -5);
    if (!name.endsWith(".json") || !sessionId.test(id)) continue;
    const file = join(directory, name);
    const stat = lstatSync(file, {bigint: true, throwIfNoEntry: false});
    if (!stat?.isFile()) continue;
    if (!result || stat.ctimeNs > result.time) {
      result = { file, session: id, time: stat.ctimeNs, inode: stat.ino };
    }
  }
  return result;
}

export async function canvasFeedback(explicit?: string, session?: string, wait?: string, launchedAt?: number, finished = false, acknowledge = false) {
  if (session !== undefined && !sessionId.test(session)) {
    throw new AudioCodeError("INVALID_COMMAND", "Use a Canvas session UUID");
  }
  if (wait !== undefined && (!/^[1-9]\d{0,2}$/.test(wait) || Number(wait) > 300)) {
    throw new AudioCodeError("INVALID_COMMAND", "--wait requires 1 to 300 whole seconds");
  }
  if (acknowledge && !session) throw new AudioCodeError("INVALID_COMMAND", "--ack requires --session");
  const deadline = performance.now() + Number(wait ?? 0) * 1000;
  const path = resolve(explicit ?? "audiocode.project.ts");
  let current = latest(path, session);
  await resolveProjectPath(path);
  // Ordinary waits observe the next atomic change. A finished round is a
  // durable result, even if Finish landed just before the agent began waiting.
  let previous = wait && !finished && !acknowledge && current &&
    (launchedAt === undefined || Number(current.time) / 1e6 < launchedAt) ? current : undefined;
  for (;;) {
    if (current && (previous?.time !== current.time || previous.inode !== current.inode)) {
      const receipt = await readReceipt(current.file, path);
      if (receipt.phase === "finished" || !(finished || acknowledge)) {
        if (acknowledge) {
          // A finished session is immutable. Acknowledge only this UUID and
          // never follow or overwrite an existing destination.
          await writeFile(current.file + ".ack", "", {flag:"wx",mode:0o600}).catch(error=>{
            if (error.code !== "EEXIST" || !lstatSync(current!.file + ".ack").isFile()) throw error;
          });
        }
        return {ok:true, status:receipt.phase === "finished" ? "finished" : "kept",
          session:current.session, receipt, ...(acknowledge && {acknowledged:true})};
      }
      previous = current;
    }
    if (!wait) return {ok:true,status:current ? "pending" : "empty"};
    const remaining = deadline - performance.now();
    if (remaining <= 0) return {ok:true,status:"timeout"};
    await sleep(Math.min(200, remaining));
    current = latest(path, session);
  }
}

export function hasAcknowledgement(path:string, session:string) {
  const receipt = latest(path,session);
  return !!receipt && !!lstatSync(receipt.file + ".ack",{throwIfNoEntry:false})?.isFile();
}

async function readReceipt(file:string, path:string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (stat.isFile() && stat.size <= 32 * 1024) {
      const receipt: unknown = JSON.parse(await handle.readFile("utf8"));
      if (validReceipt(receipt, basename(path))) return receipt as Record<string,unknown>;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  } finally { await handle.close(); }
  throw new AudioCodeError("INVALID_CANVAS", "Invalid Canvas receipt");
}
