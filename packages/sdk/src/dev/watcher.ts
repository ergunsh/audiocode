import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

const POLL_MS = 350;
// Coalesce an editor's truncate/write or temporary-file rename burst.
const DEBOUNCE_MS = 12;

async function fingerprint(path: string): Promise<string> {
  try {
    const value = await stat(path);
    return `${value.dev}:${value.ino}:${value.size}:${value.mtimeMs}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : `error:${(error as Error).message}`;
  }
}

export class DevFileWatcher {
  #files = new Set<string>();
  #fingerprints = new Map<string, string>();
  #watchers = new Map<string, FSWatcher>();
  #watchingAll = false;
  #poller: NodeJS.Timeout;
  #debounce: NodeJS.Timeout | undefined;
  #closed = false;
  readonly #onChange: (paths: readonly string[]) => void;
  readonly #pending = new Set<string>();
  #version = 0;
  #inspectionSequence = 0;
  readonly #inspections = new Map<string, number>();

  constructor(onChange: (paths: readonly string[]) => void) {
    this.#onChange = onChange;
    this.#poller = setInterval(() => void this.#poll(), POLL_MS);
  }

  async replace(files: readonly string[]): Promise<void> {
    if (this.#closed) return;
    const next = new Set(files);
    // The usual save leaves imports unchanged. Keep both the subscriptions
    // and in-flight inspections alive across that handoff.
    if (this.#watchingAll && next.size === this.#files.size &&
        [...next].every(path => this.#files.has(path))) return;
    this.#watchingAll = false;
    const version = ++this.#version;
    this.#inspections.clear();
    this.#files = next;
    const observed = new Map<string, string>();
    await Promise.all([...next].filter(path => !this.#fingerprints.has(path))
      .map(async (path) => observed.set(path, await fingerprint(path))));
    if (this.#closed || version !== this.#version) return;
    // Retained paths keep their last observed version. Snapshotting a newer
    // value here could swallow a save made after evaluation read the source.
    this.#fingerprints = new Map([...this.#files].map(path =>
      [path, this.#fingerprints.get(path) ?? observed.get(path)!]));
    const directories = new Map<string, Map<string, string>>();
    for (const path of this.#files) {
      const directory = dirname(path);
      const names = directories.get(directory) ?? new Map<string, string>();
      names.set(basename(path), path);
      directories.set(directory, names);
    }
    for (const watcher of this.#watchers.values()) watcher.close();
    this.#watchers.clear();
    for (const [directory, names] of directories) {
      try {
        const watcher = watch(directory, { persistent: false }, (_event, filename) => {
          if (!filename) {
            for (const path of names.values()) void this.#inspect(path);
          } else {
            const path = names.get(filename.toString());
            if (path) void this.#inspect(path);
          }
        });
        watcher.on("error", () => {
          watcher.close();
          if (this.#watchers.get(directory) !== watcher) return;
          this.#watchers.delete(directory);
          this.#watchingAll = false;
        });
        this.#watchers.set(directory, watcher);
      } catch {
        // The always-on fingerprint poller is the cross-platform fallback.
      }
    }
    this.#watchingAll = this.#watchers.size === directories.size;
  }

  async #inspect(path: string, polling = false): Promise<void> {
    if (this.#closed || !this.#files.has(path)) return;
    const version = this.#version;
    const inspection = ++this.#inspectionSequence;
    this.#inspections.set(path, inspection);
    const next = await fingerprint(path);
    if (this.#closed || version !== this.#version
      || this.#inspections.get(path) !== inspection || !this.#files.has(path)) return;
    const previous = this.#fingerprints.get(path);
    // Both notification paths acknowledge the same file version before
    // queuing evaluation, including while an earlier evaluation is running.
    this.#fingerprints.set(path, next);
    if (previous !== undefined && next !== previous) {
      // A missed notification may mean an editor replaced a directory
      // underneath its subscription. Rebind on the next successful build.
      if (polling) this.#watchingAll = false;
      this.#queue(path);
    }
  }

  #queue(path: string): void {
    if (this.#closed) return;
    this.#pending.add(path);
    if (this.#debounce) clearTimeout(this.#debounce);
    this.#debounce = setTimeout(() => {
      this.#debounce = undefined;
      const changed = [...this.#pending].sort();
      this.#pending.clear();
      this.#onChange(changed);
    }, DEBOUNCE_MS);
  }

  async #poll(): Promise<void> {
    if (this.#closed) return;
    const files = [...this.#files];
    for (let i = 0; i < files.length && !this.#closed; i += 8) {
      await Promise.all(files.slice(i, i + 8).map(path => this.#inspect(path, true)));
    }
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#poller);
    if (this.#debounce) clearTimeout(this.#debounce);
    for (const watcher of this.#watchers.values()) watcher.close();
    this.#watchers.clear();
    this.#pending.clear();
  }
}
