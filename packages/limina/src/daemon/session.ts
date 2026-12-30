import { formatConfigFileStamp } from '#utils/config-file-stamp';
import { digestFile, verifiedCheckFileDigest } from '#utils/file-digest';
import { isInsideNodeModules, normalizeAbsolutePath } from '#utils/path';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { type BigIntStats, lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'pathe';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import {
  isIgnoredWatchPath,
  type ValidatedWorkspaceContext,
  type WorkspaceRegionPathIndex,
  WorkspaceWatchScope,
} from '../core/workspace/validated-context';
import { ChangeJournal, type WorkspaceChangeKind } from './change-journal';
import {
  checkCommandInputs,
  type CommandNotifications,
  type PublishedInputs,
} from './command-inputs';
import { DirectoryWatches, type WatchEvent } from './directory-watches';
import { SourceLinks } from './source-links';
import { type SourceIdentity, WatchInputs } from './watch-inputs';

type Invalidate = (file: string | undefined) => void;
type SourceObservation =
  | SourceIdentity
  | { readonly binding: string; hash?: never };

function isRootAvailable(logical: string): boolean {
  try {
    return statSync(logical, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    // Keep the gap sealed until the package path is accessible again.
    return false;
  }
}

function isOrdinarySourceFile(file: string): boolean {
  return (
    /\.(?:tsx?|mts|cts|vue|astro|svelte)$/u.test(file) &&
    !/\.d\.(?:ts|mts|cts)$/u.test(file)
  );
}

function sourceBinding(stat: BigIntStats): string {
  return [
    stat.dev,
    stat.ino,
    stat.birthtimeNs,
    stat.mode,
    stat.uid,
    stat.gid,
  ].join('/');
}

function ordinaryObservation(
  file: string,
  canReuseCheckDigest = false,
): SourceObservation | undefined {
  if (!isOrdinarySourceFile(file)) return undefined;
  try {
    const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!before?.isFile() || before.nlink !== 1n || !before.ino)
      return undefined;
    const binding = sourceBinding(before);
    const stamp = formatConfigFileStamp(before);
    const reusedHash =
      canReuseCheckDigest && stamp !== undefined
        ? verifiedCheckFileDigest(file, stamp)
        : undefined;
    const hash = reusedHash ?? digestFile(file).hash;
    const after = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (
      !after?.isFile() ||
      after.nlink !== 1n ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.birthtimeNs !== before.birthtimeNs ||
      after.mode !== before.mode ||
      after.uid !== before.uid ||
      after.gid !== before.gid
    )
      return undefined;
    // A concurrent write can race the digest without changing source ownership.
    // Keep that binding, but never use the unstable bytes as content evidence.
    return after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs
      ? { binding, hash, ...(stamp !== undefined && { stamp }) }
      : { binding };
  } catch {
    return undefined;
  }
}

function ordinaryIdentity(
  file: string,
  expectedBinding?: string,
  canReuseCheckDigest = false,
): SourceIdentity | undefined {
  const observation = ordinaryObservation(file, canReuseCheckDigest);
  return observation?.hash === undefined ||
    (expectedBinding !== undefined && observation.binding !== expectedBinding)
    ? undefined
    : observation;
}

function revalidateOrdinaryIdentity(
  file: string,
  prior: SourceIdentity | undefined,
  canReuseCheckDigest = false,
): SourceIdentity | undefined {
  if (prior?.stamp !== undefined && isOrdinarySourceFile(file)) {
    try {
      const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1n || !stat.ino) return undefined;
      if (
        sourceBinding(stat) === prior.binding &&
        formatConfigFileStamp(stat) === prior.stamp
      ) {
        return prior;
      }
    } catch {
      return undefined;
    }
  }
  return ordinaryIdentity(file, undefined, canReuseCheckDigest);
}

const maxKnownSourceIdentities = 65_536;

// Publication, mutation and new receipts independently qualify their inputs.
export class WorkspaceSession {
  readonly #watches = new DirectoryWatches({
    tracksSource: (file): boolean =>
      this.#current.sourceLinks?.watches(file) === true ||
      this.#draft?.sourceLinks?.watches(file) === true,
    change: (directory, name, event) => this.#notify(directory, name, event),
    lost: (directory) => this.#lost(directory),
    unknown: () => {
      if (this.#failure) return;
      if (!this.#unknown || this.#draftVersion === this.changes.version)
        this.recordChange(undefined, 'unknown');
    },
  });
  readonly #onInvalidate?: Invalidate;
  #current = new WatchInputs(this.#watches);
  #draft?: WatchInputs;
  #draftVersion?: number;
  #installedVersion?: number;
  #notifications?: CommandNotifications;
  #root?: string;
  #clientInputs = new Set<string>();
  readonly #knownIdentities = new Map<string, SourceIdentity>();
  readonly #latest = new Map<string, SourceObservation | undefined>();
  readonly #missing = new Map<string, NodeJS.Timeout>();
  #sourceRetry?: NodeJS.Timeout;
  #lastStructuralChange = 0;
  #closed = false;
  #unknown = false;
  readonly #detached = new Set<string>();
  #failure?: Error;
  readonly cache: ResidentAnalysis = new ResidentAnalysis();
  readonly changes: ChangeJournal = new ChangeJournal();

  constructor(onInvalidate?: Invalidate) {
    this.#onInvalidate = onInvalidate;
  }

  get #writing(): WatchInputs {
    return this.#draft ?? this.#current;
  }

  #rememberIdentity(file: string, identity: SourceIdentity): void {
    if (identity.stamp === undefined) return;
    if (
      this.#knownIdentities.size >= maxKnownSourceIdentities &&
      !this.#knownIdentities.has(file)
    ) {
      this.#knownIdentities.clear();
    }
    this.#knownIdentities.set(file, identity);
  }

  #lost(directory: string): void {
    if (this.#closed) return;
    this.#watches.releaseSubtree(directory);
    const prefix = `${directory}/`;
    const scope = this.#current.scope;
    for (const child of this.#watches.directories()) {
      if (!(child === directory || child.startsWith(prefix))) {
        continue;
      }

      this.#detached.add(scope?.directories.get(child)?.logical ?? child);
      this.#current.forget(child);
      this.#draft?.forget(child);
      this.#watches.release(child);
    }
    this.#detached.add(scope?.directories.get(directory)?.logical ?? directory);
    for (const file of this.#sourceChanges(directory)) this.recordChange(file);
    this.#recoverSources();
    const roots = scope?.roots ?? [];
    for (const [root, logical] of roots) {
      if (root === directory || root.startsWith(prefix))
        this.#recoverRoot(root, logical);
    }
    this.#recordDirectory(
      scope?.directories.get(directory)?.logical ?? directory,
    );
  }

  // A detached root cannot report its own reappearance on every platform.
  // Check only that known missing binding. Never poll healthy directories or
  // promote an excluded parent into a discovery root.
  #recoverRoot(root: string, logical: string, delay = 50): void {
    if (this.#closed || this.#missing.has(root)) return;
    if (isRootAvailable(logical)) {
      if (delay !== 50) this.#recordDirectory(logical);
      return;
    }
    const timer = setTimeout(() => {
      this.#missing.delete(root);
      this.#recoverRoot(root, logical, Math.min(delay * 2, 2000));
    }, delay).unref();
    this.#missing.set(root, timer);
  }

  #recordDirectory(file: string): void {
    this.cache.invalidate(file, true);
    this.changes.record(file, 'directory');
    this.#lastStructuralChange = this.changes.version;
    this.#onInvalidate?.(file);
  }

  #sourceChanges(name: string): Set<string> {
    const changed = new Set(this.#current.sourceLinks?.changed(name));
    if (changed.size > 0) this.#recoverSources();
    const draft = this.#draft?.sourceLinks?.changed(name) ?? [];
    for (const file of draft) changed.add(file);
    return changed;
  }

  #recoverSources(delay = 50): void {
    if (process.platform !== 'linux' || this.#closed || this.#sourceRetry)
      return;
    const links = this.#current.sourceLinks;
    if (!links?.uncovered(this.isDegraded).size) return;
    this.#sourceRetry = setTimeout(() => {
      this.#sourceRetry = undefined;
      if (this.#closed || links !== this.#current.sourceLinks) return;
      for (const name of links.uncovered(this.isDegraded))
        for (const file of links.changed(name)) this.recordChange(file);
      this.#recoverSources(Math.min(delay * 2, 2000));
    }, delay).unref();
  }

  #stopSourceRetry(): void {
    clearTimeout(this.#sourceRetry);
    this.#sourceRetry = undefined;
  }

  #notify(directory: string, name: string, event: WatchEvent): void {
    const file = path.join(directory, name);
    if (isIgnoredWatchPath(file)) return;
    const targets = this.#sourceChanges(file);
    const members = new Set<string>();
    const lost = new Set<string>();
    for (const plan of [this.#current, this.#draft]) {
      if (!plan) continue;
      const parent = plan.scope?.directories.get(directory)?.logical;
      const logical =
        parent && parent !== directory ? path.join(parent, name) : file;
      const role = plan.scope?.classifyEvent(file, logical);
      if (role === 'ignored') continue;
      const matches = plan.targets(file) ?? [];
      for (const target of matches) {
        const physical = plan.linkedRoots.get(target);
        if (physical) lost.add(physical);
        else targets.add(target);
      }
      if (plan.sourceLinks?.has(logical)) continue;
      if (parent && role === 'member') members.add(logical);
      else if (plan.contains(file)) targets.add(file);
    }
    for (const root of lost) this.#lost(root);
    if (this.#watches.has(file)) {
      if (!this.#watches.isCurrent(file)) this.#lost(file);
      for (const target of targets) this.recordChange(target);
      return;
    }
    if (members.size === 0 && targets.size === 0) return;
    let kind: WorkspaceChangeKind = 'updated';
    if (event !== 'update') {
      try {
        const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (entry?.isDirectory()) {
          kind = 'directory';
          if (
            event === 'create' &&
            process.platform === 'linux' &&
            members.size > 0
          )
            this.#current.noteArrival(file, entry);
        } else kind = entry ? 'created' : 'deleted';
      } catch {
        this.recordChange(undefined, 'unknown');
        return;
      }
    }
    for (const target of targets.union(members)) {
      const change =
        kind === 'directory' && !members.has(target) ? 'updated' : kind;
      if (!this.#notifications?.matches(target))
        this.recordChange(target, change);
    }
  }

  #isRelevant(file: string, kind: WorkspaceChangeKind): boolean {
    const parent = path.dirname(file);
    for (const plan of [this.#current, this.#draft]) {
      if (!plan || plan.ignores(file)) continue;
      if (plan.contains(file)) return true;
      if (this.#clientInputs.has(file)) continue;
      const scope = plan.scope;
      if (!scope) continue;
      if (kind === 'directory' || kind === 'unknown') {
        if (
          scope.directory(parent) ||
          scope.directory(file) ||
          scope.roots.has(file)
        )
          return true;
      } else if (scope.acceptsChild(parent, path.basename(file))) return true;
    }
    return false;
  }

  #install(operation: () => void): void {
    if (this.#failure) throw this.#failure;
    try {
      operation();
    } catch (error) {
      this.#failRegistration(error);
    }
  }

  #failRegistration(error: unknown): never {
    if (error instanceof AnalysisInputDriftError) throw error;
    // A setup failure belongs to its caller. Publishing a
    // synthetic edit here would abort the command and hide the OS error.
    const recovery =
      error instanceof Error && error.message.includes('@parcel/watcher')
        ? 'Reinstall Limina with the @parcel/watcher platform binary and restart the daemon.'
        : 'Restore directory access or available handles and run limina check --force.';
    this.#failure = new Error(
      `Daemon watcher coverage is incomplete. ${recovery} ${String(error)}`,
      { cause: error },
    );
    this.cache.clear();
    throw this.#failure;
  }

  #clear(shouldPreserveWatches = false): void {
    // Forced rebinds must also refresh Parcel's native directory inventory.
    // On Windows, healthy non-forced config resets keep live handles parked
    // until the next bind's retain() re-adopts unchanged roots or drops stale
    // ones, avoiding unnecessary @parcel/watcher 2.6.0 unsubscribe teardown.
    if (shouldPreserveWatches) this.#watches.detachForRebind();
    else this.#watches.close();
    for (const timer of this.#missing.values()) clearTimeout(timer);
    this.#missing.clear();
    this.#stopSourceRetry();
    this.#draft = undefined;
    this.#draftVersion = undefined;
    this.#installedVersion = undefined;
    this.#notifications = undefined;
    this.#current = new WatchInputs(this.#watches);
    this.#root = undefined;
    this.#clientInputs.clear();
    this.#latest.clear();
    this.#failure = undefined;
    this.#unknown = false;
    this.#detached.clear();
    this.cache.clear();
  }

  assertAvailable(): void {
    if (this.#failure) throw this.#failure;
    const missing = this.#missing.keys().next().value;
    if (missing)
      throw new Error(`Missing active workspace directory: ${missing}`);
    if (this.#closed) throw new Error('Workspace session closed.');
  }

  bindWorkspaceInputs(root: string, clientInputs: Iterable<string> = []): void {
    if (this.#closed) return;
    this.#clientInputs = new Set(
      Array.from(clientInputs, normalizeAbsolutePath),
    );
    this.#root = normalizeAbsolutePath(root);
  }

  // A package boundary can move outside the old watch scope. Directory
  // invalidation retires exact reads but lets ProjectBatch qualify its peers.
  reconcileWorkspaceMembers(
    current: ReadonlySet<string>,
    previous: { directories: ReadonlySet<string>; version: number },
  ): boolean {
    // A directory-loss notification can arrive after discovery. Wait for a
    // missing source root only as long as it still belongs to this workspace.
    for (const [physical, timer] of this.#missing) {
      const logical = this.#current.scope?.roots.get(physical);
      const selected = logical && current.has(logical);
      // A replacement can reuse the same path before the retry timer fires.
      if (selected && !isRootAvailable(logical)) continue;
      clearTimeout(timer);
      this.#missing.delete(physical);
      if (selected) this.#recordDirectory(logical);
    }
    const changed = previous.directories.symmetricDifference(current);
    if (changed.size === 0) return false;
    // An observed package.json or directory change already invalidated this
    // boundary. Do not count a second changed file for the same transition.
    const changes = this.changes.batchSince(previous.version);
    if (changes.overflow) return true;
    const observed = new Set(changes.files);
    for (const directory of changed) {
      if (
        !observed.has(directory) &&
        !observed.has(path.join(directory, 'package.json'))
      )
        this.#recordDirectory(directory);
    }
    return true;
  }

  reconcileInputs(entries: readonly PublishedInputs[]): void {
    const scope = this.#current.scope;
    if (!scope || this.#installedVersion === undefined || this.isDegraded)
      return;
    const version = Math.max(
      this.#installedVersion,
      ...entries.map((entry) => entry.changeVersion),
    );
    const changes = this.batchChanges(version);
    if (changes.overflow) return;
    // A failed batch retains its pending files. A repair of the same name
    // can beat the next notification, so refresh the pending source bytes.
    for (const file of changes.files) {
      if (this.#latest.get(file)?.hash !== undefined) this.recordChange(file);
    }
    this.#notifications = checkCommandInputs(
      scope,
      entries,
      changes,
      (file, kind) => {
        this.recordChange(file, kind);
      },
    );
  }

  admitInputs(entries: readonly PublishedInputs[]): void {
    this.#notifications?.admit(entries, this.changes.version);
  }

  endCommand(): void {
    this.#notifications = undefined;
  }

  get watchGeneration(): symbol {
    return this.#writing.generation;
  }

  get hasCurrentRegions(): boolean {
    return (
      this.#installedVersion === this.changes.version &&
      this.covers(this.#installedVersion)
    );
  }

  async observeRegions(
    context: ValidatedWorkspaceContext,
    index: WorkspaceRegionPathIndex,
  ): Promise<void> {
    this.assertAvailable();
    const draft = this.#draft;
    if (draft) {
      try {
        await draft.install(
          new WorkspaceWatchScope(
            context,
            index,
            process.platform === 'linux' ? this.#current.scope : undefined,
          ),
          this.#current,
          () => this.#draft === draft,
        );
      } catch (error) {
        if (this.#draft !== draft) throw error;
        this.#failRegistration(error);
      }
      return;
    }
    // A standalone preparation can be the first operation after binding.
    // Stage subscriptions and directory identities before committing coverage.
    const batch = this.beginBatch();
    try {
      await this.observeRegions(context, index);
      const plan = this.#writing;
      if (this.#current.sourceLinks && plan.scope) {
        plan.sourceLinks = new SourceLinks(plan.scope);
        plan.sourceLinks.retain(this.#current.sourceLinks, plan.sources);
      }
      batch.commit();
    } finally {
      batch.discard();
    }
  }

  async observeLookups(
    paths: Iterable<ReadonlySet<string>>,
    key: (file: string) => string,
    role: 'project' | 'source' = 'project',
  ): Promise<void> {
    if (this.#closed) return;
    // Source can resolve a resource solely by its lexical name. Follow its
    // links without statting every speculative compiler lookup in a batch.
    this.#install(() =>
      this.#writing.observeLookups(paths, key, role === 'source'),
    );
    await this.flushWatches();
  }

  beginBatch(
    shouldRefresh = false,
    shouldDeferSubscriptions = false,
  ): {
    prepare(): Promise<void>;
    commit(admit?: () => void): void;
    discard(): void;
  } {
    this.assertAvailable();
    if (this.#draft) throw new Error('Concurrent workspace analysis.');
    const draft = new WatchInputs(
      this.#watches,
      shouldRefresh || this.#unknown,
      shouldDeferSubscriptions,
    );
    this.#draft = draft;
    this.#draftVersion = this.changes.version;
    const finish = () => {
      if (this.#draft !== draft) return;
      this.#draft = undefined;
      this.#draftVersion = undefined;
      this.#watches.retain(this.#current.required, this.#current.trees);
    };
    const root = this.#root;
    try {
      if (root)
        this.#install(() => draft.observe(path.join(root, 'knip.json')));
    } catch (error) {
      finish();
      throw error;
    }
    return {
      prepare: async () => {
        try {
          await draft.prepare(() => this.#draft === draft && !this.#closed);
        } catch (error) {
          if (this.#draft !== draft) throw error;
          this.#failRegistration(error);
        }
      },
      commit: (admit) => {
        if (!admit && this.#draft !== draft) return;
        if (
          this.#draft !== draft ||
          this.#draftVersion !== this.changes.version
        )
          throw new AnalysisInputDriftError(root!);
        this.assertAvailable();
        // All fallible watcher checks precede the scheduler's commit. A
        // rejected admission leaves the candidate available for rollback.
        draft.verify();
        admit?.();
        this.#current = draft;
        this.#installedVersion = this.changes.version;
        this.#latest.clear();
        this.#detached.clear();
        this.#unknown = false;
        this.#stopSourceRetry();
        this.#recoverSources();
        finish();
      },
      discard: finish,
    };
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

  coversMembership(
    since: number,
    stamps: ReadonlyMap<string, string>,
    readBinding: (file: string, previous: string) => string,
  ): boolean {
    if (this.isDegraded || !this.#current.scope || this.#draft) return false;
    const changes = this.changes.since(since);
    if (changes.overflow) return false;
    return changes.files.every((file) => {
      const stamp = stamps.get(file);
      // A standalone Proof run knows direct members by inode, without
      // reading source text. Qualify just the reported bindings, including
      // rename events, if Source has not already proved a body-only edit.
      return (
        stamp?.startsWith('b:') &&
        (since >= this.#lastStructuralChange ||
          readBinding(file, stamp) === stamp)
      );
    });
  }

  // Only reuse covered listings from the last committed observation. A
  // moved subtree or a new name must be enumerated at its actual location.
  listingReuse(
    changes: ReturnType<WorkspaceSession['batchChanges']>,
  ): ((directory: string) => string | undefined) | undefined {
    const scope = this.#current.scope;
    if (!scope || this.#unknown || this.#failure || changes.overflow)
      return undefined;
    const parents = new Set(changes.files.map((file) => path.dirname(file)));
    const moved = changes.directories;
    return (directory) => {
      // Creation of ignored tool state can update the root's timestamp
      // without delivering a membership event. Reuse its stamped listing.
      return directory === this.#root ||
        this.#detached.has(directory) ||
        (!changes.contentOnly &&
          (parents.has(directory) ||
            moved.some(
              (root) => root === directory || directory.startsWith(`${root}/`),
            )))
        ? undefined
        : scope.directory(directory);
    };
  }

  recordChange(
    input: string | undefined,
    kind: WorkspaceChangeKind = 'updated',
  ): void {
    if (this.#closed) return;
    const file = input === undefined ? undefined : normalizeAbsolutePath(input);
    if (file === undefined) {
      this.#unknown = true;
      this.cache.clear();
      this.changes.record(undefined, 'unknown');
    } else {
      if (!this.#isRelevant(file, kind)) return;
      const known = this.#current.identities.get(file);
      let isContentOnly = false;
      if (
        known &&
        kind !== 'unknown' &&
        kind !== 'directory' &&
        !this.#writing.sourceLinks?.has(file) &&
        !this.#writing.observed.has(file)
      ) {
        const prior = this.#latest.has(file) ? this.#latest.get(file) : known;
        const next = kind === 'deleted' ? undefined : ordinaryObservation(file);
        if (
          next?.hash !== undefined &&
          next.binding === prior?.binding &&
          next.hash === prior.hash
        )
          return;
        isContentOnly =
          next !== undefined &&
          next.binding === known.binding &&
          prior?.binding === known.binding &&
          kind !== 'deleted';
        this.#latest.set(file, next);
        if (next?.hash !== undefined && next.stamp !== undefined) {
          this.#rememberIdentity(file, next);
        } else {
          this.#knownIdentities.delete(file);
        }
      }
      this.cache.invalidate(file, true);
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
        this.changes.record(dependent, 'updated', true, file);
      }
    }
    this.#onInvalidate?.(file);
  }

  // A missed second edit can leave a newer file behind the journal entry.
  // Only adopt the identity whose bytes were observed in this batch.
  hasCurrentSourceChanges(files: readonly string[]): boolean {
    return files.every((file) => {
      const expected = this.#latest.get(file);
      if (expected?.hash === undefined) return false;
      const current = ordinaryIdentity(file);
      if (
        current?.binding === expected.binding &&
        current.hash === expected.hash
      )
        return true;
      // A second write can share the first write's timestamps. Once a
      // replay disproves the bytes, only the binding may reach a retry.
      this.#latest.set(file, { binding: expected.binding });
      this.#knownIdentities.delete(file);
      return false;
    });
  }

  // An equivalent Source update keeps the existing subscriptions. Advance
  // only identities covered by the committed change journal.
  commitSourceChanges(files: readonly string[]): void {
    this.#installedVersion = this.changes.version;
    for (const file of files) {
      const latest = this.#latest.get(file);
      if (latest?.hash !== undefined)
        this.#current.identities.set(file, latest);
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
    this.#install(() => {
      for (const file of files) this.#writing.observe(file);
    });
  }

  async flushWatches(): Promise<void> {
    const plan = this.#writing;
    if (!plan.hasPending) return;
    try {
      await plan.flush(() => !this.#closed && this.#writing === plan);
      if (plan === this.#current && !this.#draft)
        this.#watches.retainTrees(plan.trees);
    } catch (error) {
      if (plan !== this.#writing) throw error;
      this.#failRegistration(error);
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
    // Admission can find unresolved bases before the resolved graph adds
    // its closure. Both own this generation until the next batch replaces it.
    const link = (basePath: string) => {
      if (basePath === dependent || this.#writing.ignores(basePath)) return;
      const dependents =
        this.#writing.extendedDependents.get(basePath) ?? new Set<string>();
      dependents.add(dependent);
      this.#writing.extendedDependents.set(basePath, dependents);
      this.#install(() => this.#writing.observe(basePath));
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
  }

  getExtendedDependents(baseConfig: string): readonly string[] {
    return [
      ...(this.#current.extendedDependents.get(
        normalizeAbsolutePath(baseConfig),
      ) ?? []),
    ];
  }

  watchedDirectories(): readonly string[] {
    return this.#watches.directories().toArray();
  }

  membershipDirectories(): readonly string[] {
    return this.#writing.scope?.plan.membershipDirectories ?? [];
  }

  observeSources(
    files: Iterable<string>,
    index?: WorkspaceRegionPathIndex,
    version: number = this.changes.version,
  ): void {
    if (this.#closed) return;
    const plan = this.#writing;
    const previous = this.#current.identities;
    const identities = new Map<string, SourceIdentity>();
    const sources = new Set<string>();
    for (const file of files) {
      if (plan.ignores(file)) continue;
      sources.add(file);
    }
    const links = plan.scope && new SourceLinks(plan.scope);
    links?.collect(sources, index);
    for (const file of sources) {
      if (plan.observed.has(file)) {
        sources.delete(file);
        continue;
      }
      if (links?.has(file)) continue;
      const hasLatest = this.#latest.has(file);
      const latest = hasLatest ? this.#latest.get(file) : undefined;
      const existing = plan.identities.get(file) ?? previous.get(file);
      const known = hasLatest
        ? latest?.hash === undefined
          ? undefined
          : latest
        : (existing ?? this.#knownIdentities.get(file));
      const identity =
        plan.shouldRefresh ||
        (this.#detached.size > 0 && this.#detached.has(path.dirname(file)))
          ? hasLatest && latest?.hash === undefined
            ? ordinaryIdentity(file)
            : revalidateOrdinaryIdentity(file, known, true)
          : hasLatest
            ? latest &&
              (latest.hash === undefined
                ? ordinaryIdentity(file, latest.binding)
                : latest)
            : (existing ?? revalidateOrdinaryIdentity(file, known, true));
      if (identity) {
        identities.set(file, identity);
        if (identity.stamp !== undefined) {
          this.#rememberIdentity(file, identity);
        }
      } else {
        this.#knownIdentities.delete(file);
      }
    }
    if (!this.#draft && (links?.size || plan.sourceLinks)) {
      links?.verify();
      if (version !== this.changes.version)
        throw new AnalysisInputDriftError(this.#root!);
    }
    plan.sources = sources;
    plan.sourceLinks = links?.size ? links : undefined;
    plan.identities = identities;
    if (this.#draft) return;
    this.#latest.clear();
    this.#stopSourceRetry();
  }

  get isDegraded(): boolean {
    return (
      this.#closed ||
      Boolean(this.#failure) ||
      this.#unknown ||
      this.#detached.size > 0 ||
      this.#missing.size > 0
    );
  }

  isObservedInput(file: string): boolean {
    return this.#current.contains(file) || this.#draft?.contains(file) === true;
  }

  covers(version: number): boolean {
    return (
      Boolean(this.#current.scope) &&
      !this.isDegraded &&
      !this.#draft &&
      version === this.changes.version
    );
  }

  resetForConfigChange(options?: { readonly isForced?: boolean }): void {
    if (this.#closed) return;
    const shouldPreserveWatches =
      options?.isForced === false &&
      process.platform === 'win32' &&
      !this.isDegraded;
    this.#clear(shouldPreserveWatches);
    this.changes.record(undefined, 'unknown');
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#knownIdentities.clear();
    this.#clear();
  }

  status(): Record<string, unknown> {
    return {
      cache: this.cache.status(),
      journal: this.changes.status(),
      watch: {
        directories: this.#watches.size,
        regionSubscriptions: this.#watches.regionCount,
        anchorSubscriptions: this.#watches.anchorCount,
        degraded: this.isDegraded,
        limited: Boolean(this.#failure),
        missingRoots: this.#missing.size,
        releaseErrors: this.#watches.releaseErrors,
        observedFiles: this.#current.observed.size + this.#current.sources.size,
      },
    };
  }
}
