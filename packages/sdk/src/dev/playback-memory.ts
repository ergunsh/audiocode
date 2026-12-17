import { totalmem } from "node:os";
import { AudioCodeError } from "../units.js";

const MiB = 1024 * 1024;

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

  reserve(limit = this.perClient, available = process.availableMemory()) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new AudioCodeError("INVALID_COMMAND", "playbackBudgetBytes must be a positive integer");
    }
    const remaining = this.capacity - this.#leased;
    // Leave room for another listener. A minimum share avoids
    // splitting the remaining pool indefinitely. Recheck OS headroom on every admission.
    const share = Math.max(Math.floor(this.capacity / 32), Math.floor(remaining / 3));
    const bytes = Math.min(limit, this.perClient, remaining, share, Math.floor(available / 2));
    if (bytes <= 0) {
      throw new AudioCodeError("RESOURCE_LIMIT", "No memory available for another live session", {
        reason: "session-state-limit", limitBytes: 0,
      });
    }
    this.#leased += bytes;
    let held = true;
    return {bytes, release: () => {
      if (held) this.#leased -= bytes;
      held = false;
    }};
  }
}

export const playbackMemory = new PlaybackMemory();
