import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname } from "node:path";

const POLL_MS = 350;
const DEBOUNCE_MS = 60;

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
    const version = ++this.#version;
    this.#inspections.clear();
    this.#files = new Set(files);
    const observed = new Map<string, string>();
    await Promise.all([...this.#files].map(async (path) => observed.set(path, await fingerprint(path))));
    if (this.#closed || version !== this.#version) return;
    // Retained paths keep their last observed version. Snapshotting a newer
    // value here could swallow a save made after evaluation read the source.
    this.#fingerprints = new Map([...this.#files].map(path =>
      [path, this.#fingerprints.get(path) ?? observed.get(path)!]));
    const directories = new Map<string, Set<string>>();
    for (const path of this.#files) {
      const directory = dirname(path);
      const names = directories.get(directory) ?? new Set<string>();
      names.add(basename(path));
      directories.set(directory, names);
    }
    for (const watcher of this.#watchers.values()) watcher.close();
    this.#watchers.clear();
    for (const [directory, names] of directories) {
      try {
        const watcher = watch(directory, { persistent: false }, (_event, filename) => {
          if (!filename || names.has(filename.toString())) {
            for (const path of this.#files) if (dirname(path) === directory && (!filename || basename(path) === filename.toString())) void this.#inspect(path);
          }
        });
        watcher.on("error", () => { watcher.close(); this.#watchers.delete(directory); });
        this.#watchers.set(directory, watcher);
      } catch {
        // The always-on fingerprint poller is the cross-platform fallback.
      }
    }
  }

  async #inspect(path: string): Promise<void> {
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
    if (previous !== undefined && next !== previous) this.#queue(path);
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
    for (const path of this.#files) {
      await this.#inspect(path);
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
