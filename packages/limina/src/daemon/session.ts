import { ResidentAnalysis } from '#utils/resident-analysis';
import { type FSWatcher, watch } from 'node:fs';
import path from 'pathe';

// Directory notifications are eviction hints. Missed events cannot bypass
// content, membership, negative lookup or physical publication checks.
export class WorkspaceSession {
  readonly #directories = new Map<string, FSWatcher>();
  #degraded = false;
  readonly cache: ResidentAnalysis = new ResidentAnalysis((file) =>
    this.#observe(file),
  );
  #observe(file: string): void {
    const directory = path.dirname(file);
    if (this.#directories.has(directory)) return;
    if (this.#directories.size >= 256) {
      this.#degraded = true;
      return;
    }
    try {
      const watcher = watch(
        directory,
        { persistent: false },
        (_event, leaf) => {
          if (leaf) {
            this.cache.invalidate(path.join(directory, leaf));
          } else {
            this.cache.clear();
          }
        },
      );
      watcher.once('error', () => {
        watcher.close();
        this.#directories.delete(directory);
        this.#degraded = true;
        this.cache.clear();
      });
      this.#directories.set(directory, watcher);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A missing lookup candidate has no directory to watch yet. Track its
      // nearest existing ancestor and still qualify the lookup on every use.
      if (directory !== file && (code === 'ENOENT' || code === 'ENOTDIR')) {
        this.#observe(directory);
        return;
      }
      this.#degraded = true;
    }
  }
  close(): void {
    for (const watcher of this.#directories.values()) watcher.close();
    this.#directories.clear();
    this.cache.clear();
  }
  status(): Record<string, unknown> {
    return {
      cache: this.cache.status(),
      watch: { directories: this.#directories.size, degraded: this.#degraded },
    };
  }
}
