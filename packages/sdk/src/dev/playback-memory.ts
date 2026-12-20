import { execFileSync } from "node:child_process";
import { totalmem } from "node:os";
import { AudioCodeError } from "../units.js";

const MiB = 1024 * 1024;

// Node reports free pages on Darwin. Under normal pressure some file cache
// can also be reclaimed. These counters overlap, so don't sum them. With
// reserve's 50% margin a lease uses at most 1/8 of the smaller counter
// when relying on cache rather than free pages.
export function darwinHeadroom(free: number, pressure: string, stats: string): number {
  if (pressure.trim() !== "1") return free;
  const pageSize = Number(/page size of (\d+) bytes/.exec(stats)?.[1]);
  const inactive = Number(/^Pages inactive:\s*(\d+)\./m.exec(stats)?.[1]);
  const fileBacked = Number(/^File-backed pages:\s*(\d+)\./m.exec(stats)?.[1]);
  const cache = Math.min(inactive, fileBacked) * pageSize;
  return Number.isSafeInteger(cache) ? Math.max(free, Math.floor(cache / 4)) : free;
}

function availableForPlayback(): number {
  const free = process.availableMemory();
  if (process.platform !== "darwin" || process.constrainedMemory() > 0) return free;
  // Probe only when admitting a native owner. Keep the free-page fallback
  // if sandboxed, under pressure, or running on an unknown OS version.
  const options = {encoding: "utf8", timeout: 100, stdio: "pipe"} as const;
  try {
    const pressure = execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], options);
    if (pressure.trim() !== "1") return free;
    return darwinHeadroom(free, pressure, execFileSync("/usr/bin/vm_stat", [], options));
  } catch {
    return free;
  }
}

// Each live process can prepare another revision at any time. Reserve its
// entire allowance before spawn, across projects, including scope readers.
// Keep the allowance until the child closes, even on a failed open.
export class PlaybackMemory {
  readonly capacity: number;
  readonly perClient: number;
  #leased = 0;

  constructor(physical = totalmem(), constrained = process.constrainedMemory()) {
    const host = constrained > 0 ? Math.min(physical, constrained) : physical;
    this.capacity = Math.min(2048 * MiB, Math.floor(host / 8));
    this.perClient = Math.floor(this.capacity / 3);
  }

  #offer(limit: number, available: number, held = 0) {
    const remaining = this.capacity - this.#leased + held;
    // Leave room for another listener. A minimum share avoids
    // splitting the remaining pool indefinitely. Recheck OS headroom on every admission.
    const share = Math.max(Math.floor(this.capacity / 32), Math.floor(remaining / 3));
    return Math.min(limit, this.perClient, remaining, share, Math.floor(available / 2));
  }

  reserve(limit = this.perClient, available = availableForPlayback()) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new AudioCodeError("INVALID_COMMAND", "playbackBudgetBytes must be a positive integer");
    }
    let bytes = this.#offer(limit, available);
    if (bytes <= 0) {
      throw new AudioCodeError("RESOURCE_LIMIT", "No memory available for another live session", {
        reason: "session-state-limit", limitBytes: 0,
      });
    }
    this.#leased += bytes;
    let held = true;
    // A listener can outlive a pressure spike. For a replacement, reassess
    // the whole allowance under the same caps and charge only the delta.
    // The running process retains its original, immutable native limit.
    const refresh = (headroom?: number) => {
      if (!held) return 0;
      if (bytes < Math.min(limit, this.perClient)) {
        const next = this.#offer(limit, headroom ?? availableForPlayback(), bytes);
        if (next > bytes) {
          this.#leased += next - bytes;
          bytes = next;
        }
      }
      return bytes;
    };
    return {get bytes() {return bytes;}, refresh, release: () => {
      if (held) this.#leased -= bytes;
      held = false;
    }};
  }
}

export const playbackMemory = new PlaybackMemory();
