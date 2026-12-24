import { digestFile } from '#utils/file-digest';
import {
  isInsideNodeModules,
  isPathInsideDirectory,
  normalizeAbsolutePath,
} from '#utils/path';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type FSWatcher,
  lstatSync,
  opendirSync,
  realpathSync,
  watch,
} from 'node:fs';
import path from 'pathe';
import { ChangeJournal, type WorkspaceChangeKind } from './change-journal';

import {
  areFileMetadataStampsEqual,
  type FileMetadataStamp,
  readFileMetadataStamp,
} from './endpoint';

type Invalidate = (file: string | undefined) => void;

interface SourceIdentity {
  readonly binding: string;
  readonly hash: string;
}

function ordinaryIdentity(file: string): SourceIdentity | undefined {
  if (
    !/\.(?:tsx?|mts|cts|vue|astro|svelte)$/u.test(file) ||
    /\.d\.(?:ts|mts|cts)$/u.test(file)
  )
    return undefined;
  try {
    const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!before?.isFile() || before.nlink !== 1n || !before.ino)
      return undefined;
    const { hash } = digestFile(file);
    const after = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (
      !after ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs
    )
      return undefined;
    return {
      binding: [
        before.dev,
        before.ino,
        before.birthtimeNs,
        before.mode,
        before.uid,
        before.gid,
      ].join('/'),
      hash,
    };
  } catch {
    return undefined;
  }
}

class Subscriptions {
  readonly shouldRefresh: boolean;
  readonly newHints = new Set<string>();
  lostCoverage = false;
  isLookup?: (file: string) => boolean;
  readonly observed = new Set<string>();
  readonly sources = new Set<string>();
  identities = new Map<string, SourceIdentity>();
  readonly extendedDependents = new Map<string, Set<string>>();
  readonly dependentBases = new Map<string, Set<string>>();
  readonly required = new Set<string>();
  sourceDirectories = new Set<string>();
  constructor(shouldRefresh = false) {
    this.shouldRefresh = shouldRefresh;
  }
}

interface DirectoryWatch {
  readonly watcher: FSWatcher;
  isRequired: boolean;
  origin?: string;
}

const optionalLimit = 512;
const ignoredChanges = new Set(['.git', '.limina', '.tsbuild']);
// Avoid recursive watches in installed dependencies while retaining explicit
// notifications about external evidence in the change journal.
const ignoredDirectories = new Set([...ignoredChanges, 'node_modules']);
const extensions = new Set([
  '.astro',
  '.cjs',
  '.cts',
  '.js',
  '.json',
  '.jsonc',
  '.jsx',
  '.mjs',
  '.mts',
  '.svelte',
  '.ts',
  '.tsx',
  '.vue',
  '.yaml',
  '.yml',
]);

// Directory notifications are eviction hints. Missed events cannot bypass
// content, membership, negative lookup or physical publication checks.
export class WorkspaceSession {
  readonly #directories = new Map<string, DirectoryWatch>();
  readonly #onInvalidate?: Invalidate;
  #current = new Subscriptions();
  #draft?: Subscriptions;
  #root?: string;
  #clientInputs = new Set<string>();
  readonly #latest = new Map<string, SourceIdentity | undefined>();
  #lastStructuralChange = 0;
  #closed = false;
  #degraded = false;
  #limited = false;
  #incomplete = false;
  readonly #unwatched = new Map<string, FileMetadataStamp>();
  // An FSWatcher outlives its subscribing request. Create it in the session's
  // async context so it cannot pin a client's config, socket or analysis scopes.
  readonly #inSession = AsyncLocalStorage.snapshot();
  readonly cache: ResidentAnalysis;
  readonly changes: ChangeJournal = new ChangeJournal();

  constructor(onInvalidate?: Invalidate) {
    this.#onInvalidate = onInvalidate;
    this.cache = new ResidentAnalysis((file) =>
      this.#watch(path.dirname(file)),
    );
  }

  get #writing(): Subscriptions {
    return this.#draft ?? this.#current;
  }

  #watch(directory: string, isRequired = false, origin?: string): void {
    if (this.#closed || isInsideNodeModules(directory)) return;
    if (isRequired) this.#writing.required.add(directory);
    const current = this.#directories.get(directory);
    if (current) {
      current.isRequired ||= isRequired;
      if (origin) current.origin = origin;
      return;
    }
    // Optional resolution and discovery hints share the same directory budget.
    if (!isRequired && this.#directories.size >= optionalLimit) {
      this.#limited = true;
      return;
    }
    try {
      const watcher = this.#inSession(() =>
        watch(directory, { persistent: false }, (event, leaf) => {
          if (this.#directories.get(directory)?.watcher !== watcher) return;
          if (
            !leaf ||
            leaf === '.' ||
            leaf === '..' ||
            path.basename(leaf) !== leaf
          ) {
            this.recordChange(undefined, 'unknown');
            return;
          }
          const file = path.join(directory, leaf);
          if (event === 'rename') this.#rename(directory, file);
          else this.recordChange(file);
        }),
      );
      watcher.once('error', () => {
        if (this.#directories.get(directory)?.watcher !== watcher) return;
        this.#unwatch(directory);
        if (this.#draft) this.#draft.lostCoverage = true;
        this.#degraded = true;
        this.recordChange(undefined, 'unknown');
      });
      this.#directories.set(directory, { watcher, isRequired, origin });
      if (!isRequired && !origin) this.#draft?.newHints.add(directory);
      this.#unwatched.delete(directory);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A missing lookup candidate has no directory to watch yet. Track its
      // nearest existing ancestor and still qualify the lookup on every use.
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = path.dirname(directory);
        if (parent !== directory) this.#watch(parent, isRequired);
        return;
      }
      if (this.#draft) this.#draft.lostCoverage = true;
      if (!this.#degraded) {
        // Observation can be installed while a new cache row is being linked.
        // Mark the gap without re-entering the cache during insertion.
        this.#degraded = true;
        this.changes.record(undefined, 'unknown');
        this.#onInvalidate?.(undefined);
      }
    }
  }

  #unwatch(directory: string): void {
    this.#directories.get(directory)?.watcher.close();
    this.#directories.delete(directory);
  }

  #rename(parent: string, file: string): void {
    let entry;
    try {
      entry = lstatSync(file, { throwIfNoEntry: false });
    } catch {
      this.recordChange(undefined, 'unknown');
      return;
    }
    // A replacement may reuse the name while the old handle follows the
    // original inode. Even an unwatched ancestor can have watched children.
    const prefix = `${file}/`;
    const restore: string[] = [];
    let hasRetired = false;
    for (const [directory, item] of this.#directories) {
      if (directory !== file && !directory.startsWith(prefix)) continue;
      if (item.isRequired) restore.push(directory);
      hasRetired = true;
      this.#unwatch(directory);
    }
    if (!hasRetired && (!entry || entry.isFile())) {
      this.recordChange(file, entry ? 'created' : 'deleted');
      return;
    }
    this.recordChange(
      file,
      entry === undefined || entry.isDirectory() ? 'directory' : 'unknown',
    );
    if (!entry?.isDirectory()) return;
    for (const directory of restore) this.#watch(directory, true);
    const origin =
      this.#current.sourceDirectories.has(parent) ||
      this.#draft?.sourceDirectories.has(parent)
        ? parent
        : this.#directories.get(parent)?.origin;
    if (origin && !ignoredDirectories.has(path.basename(file))) {
      this.#discover(file, origin);
    }
  }

  #discover(directory: string, origin: string, shouldNotify = true): void {
    // A directory rename already marked the journal incomplete. Bound both
    // new handles and synchronous work, even for a single huge directory.
    const pending = [directory];
    let remaining = shouldNotify ? optionalLimit : optionalLimit * 64;
    while (pending.length > 0) {
      const current = pending.pop()!;
      try {
        const before = lstatSync(current);
        if (
          !before.isDirectory() ||
          normalizeAbsolutePath(realpathSync.native(current)) !== current
        )
          continue;
        this.#watch(current, false, origin);
        if (!this.#directories.has(current))
          this.#unwatched.set(current, readFileMetadataStamp(current, false));
        const after = lstatSync(current, { throwIfNoEntry: false });
        if (
          !after?.isDirectory() ||
          after.dev !== before.dev ||
          after.ino !== before.ino
        ) {
          this.#unwatch(current);
          continue;
        }
        const entries = opendirSync(current);
        try {
          for (
            let entry = entries.readSync();
            entry;
            entry = entries.readSync()
          ) {
            if (remaining === 0) {
              this.#limited = true;
              this.#incomplete = true;
              return;
            }
            remaining--;
            if (path.basename(entry.name) !== entry.name) continue;
            const child = path.join(current, entry.name);
            if (entry.isDirectory() && !ignoredDirectories.has(entry.name))
              pending.push(child);
            else if (shouldNotify && entry.isFile())
              this.recordChange(child, 'created');
          }
        } finally {
          entries.closeSync();
        }
      } catch {
        this.#unwatch(current);
        if (this.#draft) this.#draft.lostCoverage = true;
        if (!this.#degraded) {
          this.#degraded = true;
          this.recordChange(undefined, 'unknown');
        }
        return;
      }
    }
  }

  // A failed lookup can leave a hint on an ancestor of the workspace.
  // Its unrelated children cannot become workspace members.
  #isLookupAncestor(directory: string): boolean {
    const watch = this.#directories.get(directory);
    return (
      this.#root !== undefined &&
      this.#root !== directory &&
      watch?.isRequired === false &&
      watch.origin === undefined &&
      isPathInsideDirectory(this.#root, directory)
    );
  }

  #isRelevant(file: string, kind: WorkspaceChangeKind): boolean {
    if (
      this.#current.observed.has(file) ||
      this.#current.sources.has(file) ||
      this.#draft?.observed.has(file) ||
      this.#draft?.sources.has(file)
    )
      return true;
    const segments = new Set(file.split('/'));
    if (
      !ignoredChanges.isDisjointFrom(segments) ||
      path.basename(file) === 'node_modules'
    )
      return false;
    // A rename can refer to a directory. Do not mistake a profile directory
    // under an optional ancestor for a JSON file or Knip's scratch directory
    // for a new source root. Explicitly observed inputs won above.
    if (kind === 'unknown' || kind === 'directory') {
      const parent = this.#directories.get(path.dirname(file));
      return (
        (parent?.isRequired || parent?.origin !== undefined) &&
        path.basename(file) !== '.tsbuild'
      );
    }
    return (
      (kind === 'deleted' &&
        this.#directories.get(file)?.isRequired === true) ||
      (extensions.has(path.extname(file).toLowerCase()) &&
        (!this.#isLookupAncestor(path.dirname(file)) ||
          this.cache.tracks(file))) ||
      Boolean(this.#current.isLookup?.(file)) ||
      Boolean(this.#draft?.isLookup?.(file))
    );
  }

  // Install hints before the first discovery, including empty directories.
  // Existing entries belong to the baseline. Only a later rename emits them.
  observeWorkspace(root: string, clientInputs: Iterable<string> = []): void {
    this.#clientInputs = new Set(clientInputs);
    if (this.#closed) return;
    if (this.#root === root) {
      if (this.#incomplete || this.#degraded || this.discoveryChanged()) {
        this.recordChange(undefined, 'unknown');
      }
      return;
    }
    this.#root = root;
    this.#watch(root, true, root);
    this.#discover(root, root, false);
  }

  // A missing optional handle must not make a previously empty directory
  // invisible. Recheck just those directories at admission and publication.
  discoveryChanged(): boolean {
    for (const [directory, stamp] of this.#unwatched) {
      if (
        !areFileMetadataStampsEqual(
          stamp,
          readFileMetadataStamp(directory, false),
        )
      )
        return true;
    }
    return false;
  }

  observeLookups(
    paths: Iterable<ReadonlySet<string>>,
    key: (file: string) => string,
  ): void {
    const sets = Array.from(paths);
    this.#writing.isLookup = (file) => {
      const candidate = key(file);
      return sets.some((set) => set.has(candidate));
    };
  }

  beginBatch(shouldRefresh = false): { commit(): void; discard(): void } {
    if (this.#draft) throw new Error('Concurrent workspace analysis.');
    const draft = new Subscriptions(shouldRefresh);
    this.#draft = draft;
    if (
      shouldRefresh &&
      this.#root &&
      (this.#incomplete || this.#unwatched.size > 0 || this.#degraded)
    ) {
      this.#unwatched.clear();
      this.#incomplete = false;
      this.#watch(this.#root, true, this.#root);
      this.#discover(this.#root, this.#root, false);
    }
    const finish = (shouldCommit: boolean) => {
      if (this.#draft !== draft) return;
      this.#draft = undefined;
      if (shouldCommit) {
        this.#current = draft;
        this.#latest.clear();
        // Do not re-emit the same gap while a watch keeps failing. Only a
        // committed scan with working handles can restore full coverage.
        if (shouldRefresh && this.#root && !draft.lostCoverage)
          this.#degraded = false;
      }
      const { required, sourceDirectories } = this.#current;
      for (const [directory, item] of this.#directories) {
        if (!item.isRequired && !item.origin) {
          if (!shouldCommit && draft.newHints.has(directory))
            this.#unwatch(directory);
          continue;
        }
        item.isRequired = required.has(directory) || directory === this.#root;
        if (
          item.origin &&
          item.origin !== this.#root &&
          !sourceDirectories.has(item.origin)
        )
          item.origin = undefined;
        if (!item.isRequired && !item.origin) this.#unwatch(directory);
      }
      draft.newHints.clear();
    };
    return { commit: () => finish(true), discard: () => finish(false) };
  }

  batchChanges(
    version: number,
  ): ReturnType<ChangeJournal['batchSince']> & { contentOnly: boolean } {
    const changes = this.changes.batchSince(version);
    return {
      ...changes,
      contentOnly:
        !changes.overflow &&
        version >= this.#lastStructuralChange &&
        changes.files.every(
          (file) =>
            this.#current.identities.has(file) && this.#latest.has(file),
        ),
    };
  }

  recordChange(
    input: string | undefined,
    kind: WorkspaceChangeKind = 'updated',
  ): void {
    if (this.#closed) return;
    const file = input === undefined ? undefined : normalizeAbsolutePath(input);
    if (file === undefined) {
      this.cache.clear();
      this.changes.record(undefined, 'unknown');
    } else {
      if (
        this.#clientInputs.has(file) &&
        !this.#current.sources.has(file) &&
        !this.#current.observed.has(file) &&
        !this.#draft?.observed.has(file)
      )
        return;
      const isRelevant = this.#isRelevant(file, kind);
      const known = this.#current.identities.get(file);
      let isContentOnly = false;
      if (
        known &&
        kind !== 'unknown' &&
        kind !== 'directory' &&
        !this.#writing.observed.has(file)
      ) {
        const prior = this.#latest.has(file) ? this.#latest.get(file) : known;
        const next = kind === 'deleted' ? undefined : ordinaryIdentity(file);
        if (next && next.binding === prior?.binding && next.hash === prior.hash)
          return;
        isContentOnly =
          next !== undefined &&
          next.binding === known.binding &&
          prior?.binding === known.binding &&
          kind !== 'deleted';
        this.#latest.set(file, next);
      }
      this.cache.invalidate(file, isRelevant);
      if (!isRelevant) return;
      this.changes.record(
        file,
        kind,
        this.#current.observed.has(file) || this.#current.sources.has(file),
      );
      if (!isContentOnly) this.#lastStructuralChange = this.changes.version;
      const dependents = new Set(this.#current.extendedDependents.get(file));
      const added = this.#draft?.extendedDependents.get(file) ?? [];
      for (const dependent of added) dependents.add(dependent);
      for (const dependent of dependents) {
        this.cache.invalidate(dependent, true);
        this.changes.record(dependent, 'updated', true);
      }
    }
    this.#onInvalidate?.(file);
  }

  // A missed second edit can leave a newer file behind the journal entry.
  // Only adopt the identity whose bytes were observed in this batch.
  hasCurrentSourceChanges(files: readonly string[]): boolean {
    return files.every((file) => {
      const expected = this.#latest.get(file);
      if (!expected) return false;
      const current = ordinaryIdentity(file);
      return (
        current?.binding === expected.binding && current.hash === expected.hash
      );
    });
  }

  // An equivalent Source update keeps the existing subscriptions. Advance
  // only identities covered by the committed change journal.
  commitSourceChanges(files: readonly string[]): void {
    for (const file of files) {
      const latest = this.#latest.get(file);
      if (latest) this.#current.identities.set(file, latest);
      this.#latest.delete(file);
    }
  }

  matchesOrdinarySource(file: string): boolean {
    const expected = this.#writing.identities.get(file);
    if (!expected) return false;
    const current = ordinaryIdentity(file);
    return (
      current?.binding === expected.binding && current.hash === expected.hash
    );
  }

  observePaths(files: Iterable<string>): void {
    if (this.#closed) return;
    for (const file of files) {
      this.#writing.sources.delete(file);
      this.#writing.identities.delete(file);
      this.#writing.observed.add(file);
      this.#watch(path.dirname(file), true);
    }
  }

  /**
  Watch local `tsconfig` `extends` closure entries (including symlinked local
  workspace config packages) while skipping external packages whose `realpath`
  lives inside `node_modules` (aligned with `tsc -b`). Maintains a reverse index
  `baseConfig -> Set<dependentConfig>` for targeted invalidation, and tracks the
  nearest existing ancestor directory when an `extends` target is missing.
  */
  observeExtendedConfigs(
    dependentConfig: string,
    extendedFiles: Iterable<string>,
    unresolvedFiles: Iterable<string> = [],
  ): void {
    if (this.#closed) return;
    const dependent = normalizeAbsolutePath(dependentConfig);
    const previousBases = this.#writing.dependentBases.get(dependent);
    if (previousBases !== undefined) {
      for (const base of previousBases) {
        const dependents = this.#writing.extendedDependents.get(base);
        dependents?.delete(dependent);
        if (dependents !== undefined && dependents.size === 0) {
          this.#writing.extendedDependents.delete(base);
        }
      }
      this.#writing.dependentBases.delete(dependent);
    }
    const nextBases = new Set<string>();
    const link = (basePath: string) => {
      if (basePath === dependent) return;
      nextBases.add(basePath);
      const dependents =
        this.#writing.extendedDependents.get(basePath) ?? new Set<string>();
      dependents.add(dependent);
      this.#writing.extendedDependents.set(basePath, dependents);
      this.#writing.sources.delete(basePath);
      this.#writing.observed.add(basePath);
      this.#watch(path.dirname(basePath), true);
    };
    for (const rawFile of extendedFiles) {
      const normalized = normalizeAbsolutePath(rawFile);
      let realPath: string;
      try {
        realPath = normalizeAbsolutePath(realpathSync.native(normalized));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          (code === 'ENOENT' || code === 'ENOTDIR') &&
          !isInsideNodeModules(normalized)
        ) {
          link(normalized);
        }
        continue;
      }
      if (isInsideNodeModules(realPath)) continue;
      link(realPath);
      if (realPath !== normalized && !isInsideNodeModules(normalized)) {
        link(normalized);
      }
    }
    for (const rawMissing of unresolvedFiles) {
      const missing = normalizeAbsolutePath(rawMissing);
      if (isInsideNodeModules(missing)) continue;
      link(missing);
    }
    if (nextBases.size > 0) {
      this.#writing.dependentBases.set(dependent, nextBases);
    }
  }

  getExtendedDependents(baseConfig: string): readonly string[] {
    return [
      ...(this.#current.extendedDependents.get(
        normalizeAbsolutePath(baseConfig),
      ) ?? []),
    ];
  }

  watchedDirectories(): readonly string[] {
    return this.#directories.keys().toArray();
  }

  membershipDirectories(): readonly string[] {
    return this.#directories
      .keys()
      .filter((directory) => !this.#isLookupAncestor(directory))
      .toArray();
  }

  /**
  Clear all watchers, observed sets, reverse `extends` indexes, and resident
  cache entries when the daemon's bound `configHash` changes, without closing
  the session.
  */
  resetForConfigChange(): void {
    if (this.#closed) return;
    for (const { watcher } of this.#directories.values()) watcher.close();
    this.#directories.clear();
    this.#draft = undefined;
    this.#current = new Subscriptions();
    this.#root = undefined;
    this.#clientInputs.clear();
    this.#unwatched.clear();
    this.#incomplete = false;
    this.#latest.clear();
    this.#degraded = false;
    this.#limited = false;
    this.cache.clear();
    this.changes.record(undefined, 'unknown');
  }

  observeSources(root: string, files: Iterable<string>): void {
    if (this.#closed) return;
    // Only the current graph's workspace parents can authorize discovery.
    // Config dependencies outside this scope keep their own explicit watches.
    const priorIdentities = this.#writing.identities;
    this.#writing.sources.clear();
    this.#writing.identities = new Map();
    const directories = new Set<string>();
    for (const file of files) {
      if (!this.#writing.observed.has(file)) {
        this.#writing.sources.add(file);
        const identity = this.#writing.shouldRefresh
          ? ordinaryIdentity(file)
          : this.#latest.has(file)
            ? this.#latest.get(file)
            : ((this.#draft ? this.#current.identities : priorIdentities).get(
                file,
              ) ?? ordinaryIdentity(file));
        if (identity) this.#writing.identities.set(file, identity);
      }
      const directory = path.dirname(file);
      this.#watch(directory, true);
      if (
        !directories.has(directory) &&
        isPathInsideDirectory(directory, root) &&
        directory
          .split('/')
          .every((segment) => !ignoredDirectories.has(segment))
      ) {
        directories.add(directory);
      }
    }
    const vacated = this.#writing.sourceDirectories.difference(directories);
    this.#writing.sourceDirectories = directories;
    if (this.#draft) return;
    this.#latest.clear();
    for (const [directory, item] of this.#directories) {
      // A move can lose the old name's event. Only a shrinking graph needs
      // to revisit vacated parents and optional descendants on disk.
      if (
        vacated.size > 0 &&
        (vacated.has(directory) || (item.origin && !directories.has(directory)))
      ) {
        let isPresent = false;
        try {
          isPresent =
            lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ===
            true;
        } catch {
          this.#degraded = true;
        }
        if (!isPresent) {
          this.#unwatch(directory);
          this.changes.record(directory, 'unknown');
          this.#onInvalidate?.(directory);
          continue;
        }
      }
      if (
        !item.origin ||
        directories.has(item.origin) ||
        item.origin === this.#root
      )
        continue;
      if (item.isRequired) item.origin = undefined;
      else this.#unwatch(directory);
    }
  }

  get isDegraded(): boolean {
    return this.#degraded;
  }

  close(): void {
    this.#closed = true;
    for (const { watcher } of this.#directories.values()) watcher.close();
    this.#directories.clear();
    this.#draft = undefined;
    this.#current = new Subscriptions();
    this.#root = undefined;
    this.#clientInputs.clear();
    this.#unwatched.clear();
    this.#incomplete = false;
    this.#latest.clear();
    this.cache.clear();
  }
  status(): Record<string, unknown> {
    return {
      cache: this.cache.status(),
      journal: this.changes.status(),
      watch: {
        directories: this.#directories.size,
        degraded: this.#degraded,
        limited: this.#limited,
        observedFiles: this.#current.observed.size + this.#current.sources.size,
      },
    };
  }
}
