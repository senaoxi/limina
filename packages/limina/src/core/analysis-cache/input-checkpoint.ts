import { normalizedParentDirectory } from '#utils/path';
import { PathBindingReplay } from '#utils/path-binding';
import { type BigIntStats, lstatSync, statSync } from 'node:fs';
import { emptyMetrics } from './cache-metrics';
import type { AnalysisInput } from './contracts';
import { readInput } from './input-state';
import type { NativeAnalysisCache } from './native-cache';
import { typePackageInventory } from './package-inputs';

// A file guard alone cannot observe a retargeted ancestor, and a directory
// timestamp alone cannot observe a nested package.json or a linked type root.
function physical(stat: BigIntStats, shouldCheckContents: boolean): string {
  const id = `${stat.dev}:${stat.ino}:${stat.mode}`;
  return !shouldCheckContents && !stat.isSymbolicLink()
    ? id
    : `${id}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function stamp(
  file: string,
  shouldCheckContents: boolean,
  isUnobservedAncestor = false,
): string | undefined {
  try {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    // A missing leaf can stay missing when a build creates a parent.
    // If the parent itself was never queried, only a new link or other
    // non-directory can change the path binding. The leaf remains guarded.
    if (isUnobservedAncestor && (!stat || stat.isDirectory()))
      return 'absent-ancestor';
    if (!stat) return 'missing';
    const identity = physical(stat, shouldCheckContents);
    if (!stat.isSymbolicLink()) return identity;
    const target = statSync(file, { bigint: true, throwIfNoEntry: false });
    return target
      ? `${identity}>${physical(target, shouldCheckContents)}`
      : identity;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : undefined;
  }
}

export class InputCheckpoint {
  static capture(
    cache: NativeAnalysisCache,
    covered: ReadonlyMap<string, string>,
    ownedArtifacts?: ReadonlySet<string>,
  ): InputCheckpoint | undefined {
    const checkpoint = new InputCheckpoint();
    const paths = new Set(cache.epoch.paths);
    // A build may have probed its own planned outputs before materializing
    // them. Match snapshot stamp collection for those probes only. Always
    // keep content observations and explicit input records, even if owned.
    if (ownedArtifacts) for (const path of ownedArtifacts) paths.delete(path);
    for (const path of cache.epoch.contentPaths()) {
      paths.add(path);
      checkpoint.#contents.add(path);
    }
    for (const input of Object.values(cache.inputs.records)) {
      const { kind, path } = input;
      paths.add(path);
      // Probe-only aliases follow membership and path binding. A change to
      // the target's body does not change a consumer's file-exists result.
      if (
        ![
          'file',
          'binding',
          'directory',
          'realpath',
          'missing-child',
          'directory-identity',
        ].includes(kind)
      )
        checkpoint.#contents.add(path);
      if (kind === 'type-packages')
        typePackageInventory(path, (file, shouldCheckContents) => {
          paths.add(file);
          if (shouldCheckContents) checkpoint.#contents.add(file);
        });
      if (
        kind === 'tree' ||
        kind === 'directories' ||
        ((kind === 'content' || kind === 'bytes') && !input.contentStamp)
      )
        checkpoint.#inventory.push(input);
    }
    // A lexical ancestor can itself be a symlink. Follow each chain once.
    const ancestors = new Set<string>();
    for (const file of paths) {
      if (!file) continue;
      let parent = normalizedParentDirectory(file);
      while (!paths.has(parent) && !ancestors.has(parent)) {
        ancestors.add(parent);
        parent = normalizedParentDirectory(parent);
      }
    }
    for (const file of paths.union(ancestors)) {
      if (!file) continue;
      const prior = covered.get(file);
      if (prior && !(prior.startsWith('b:') && checkpoint.#contents.has(file)))
        continue;
      const current = stamp(file, checkpoint.#contents.has(file));
      if (current === undefined) return undefined;
      checkpoint.#paths.set(
        file,
        current === 'missing' && ancestors.has(file)
          ? 'absent-ancestor'
          : current,
      );
    }
    return checkpoint;
  }

  readonly #paths = new Map<string, string>();
  readonly #contents = new Set<string>();
  readonly #inventory: AnalysisInput[] = [];

  private constructor() {
    // Only capture() can publish a complete guard.
  }

  get size(): number {
    return this.#paths.size;
  }

  current(): boolean {
    for (const [file, expected] of this.#paths)
      if (
        stamp(
          file,
          this.#contents.has(file),
          expected === 'absent-ancestor',
        ) !== expected
      )
        return false;
    if (this.#inventory.length === 0) return true;
    const metrics = emptyMetrics();
    return new PathBindingReplay().run(() =>
      this.#inventory.every(
        (input) =>
          readInput({ kind: input.kind, path: input.path, metrics }).version ===
          input.version,
      ),
    );
  }
}
