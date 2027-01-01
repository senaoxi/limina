import { configFileStamp } from '#utils/config-file-stamp';
import { digestFile } from '#utils/file-digest';
import { normalizeAbsolutePath } from '#utils/path';
import {
  hasActivePathBindingReplay,
  PathBindingReplay,
} from '#utils/path-binding';
import { preparePhysicalPathBatch } from '#utils/physical-file-identity';
import { workflowMode } from '#utils/workflow-mode';
import { isDeepStrictEqual } from 'node:util';
import { readAnalysisRecord } from './analysis-record-origin';
import type {
  AnalysisCacheMetrics,
  AnalysisInput,
  InputDependency,
  InputKind,
} from './contracts';
import { AnalysisInputDriftError } from './contracts';
import { analysisHash } from './identity';
import {
  inputStat,
  isRegularFile,
  observedFile,
  readInput,
} from './input-state';
import {
  DirectoryChildrenReplay,
  hasActiveDirectoryChildrenReplay,
  isAbsentMissingChildVersion,
  resolveNegativeProbe,
} from './negative-probe';
import { requiresPriorBinding } from './physical-entry';
import { analysisRecordEntries } from './record-iteration';

function retainedInput(
  previous: AnalysisInput | undefined,
  next: AnalysisInput,
): AnalysisInput {
  return previous !== undefined && isDeepStrictEqual(previous, next)
    ? previous
    : next;
}

function hasChangedBytes(
  previous: AnalysisInput | undefined,
  input: AnalysisInput,
): boolean {
  return [
    input.kind === 'bytes',
    previous !== undefined,
    previous?.version !== input.version,
  ].every(Boolean);
}

const contentInputKinds: ReadonlySet<InputKind> = new Set([
  'content',
  'bytes',
  'config-mtime',
  'affecting-mtime',
]);

export class AnalysisInputs {
  #nativeConsumed = false;
  readonly #baseline: { baselineTime: number; generation: string } | undefined;
  readonly #contentCutoff: number | undefined;
  readonly #liveConfigTimes: ReadonlyMap<string, number> | undefined;
  readonly #sourceStamps = new Map<string, string>();
  readonly #bytesStamps = new Map<string, string>();
  readonly #mtimes = new Map<string, number | undefined>();
  #drift: string | undefined;
  readonly #observations = new Map<string, unknown>();
  readonly #observedIds = new Map<InputKind, Map<string, string>>();
  readonly #dependencies = new Map<
    string,
    InputDependency | Map<string, InputDependency>
  >();
  readonly #consumed = new Map<string, string>();
  readonly records: Record<string, AnalysisInput> = {};
  toolchainChanged = false;
  needsCheckpoint = false;
  readonly changedPaths: Set<string> = new Set();
  readonly configInputs: Set<string> = new Set<string>();
  readonly previous: Record<string, AnalysisInput>;
  readonly metrics: AnalysisCacheMetrics;
  constructor(
    previous: Record<string, AnalysisInput>,
    metrics: AnalysisCacheMetrics,
    baseline?: { baselineTime: number; generation: string },
    liveConfigTimes?: ReadonlyMap<string, number>,
    residentContentCutoff?: number,
  ) {
    this.#liveConfigTimes = liveConfigTimes;
    this.#baseline = baseline;
    this.#contentCutoff = baseline?.baselineTime ?? residentContentCutoff;
    this.previous = previous;
    this.metrics = metrics;
  }

  #boundPrevious(
    path: string,
    kind: InputKind,
    previous: AnalysisInput | undefined,
  ): AnalysisInput | undefined {
    if (!requiresPriorBinding(kind)) return previous;
    const binding = this.observe(path, 'binding');
    return readAnalysisRecord(this.previous, binding.inputId)?.version ===
      binding.expectedVersion
      ? previous
      : undefined;
  }

  #read(
    path: string,
    kind: InputKind,
    previous?: AnalysisInput,
  ): AnalysisInput {
    const isPhysical = kind === 'content' || kind === 'bytes';
    const stamp = isPhysical ? configFileStamp(path) : undefined;
    const bound = this.#boundPrevious(path, kind, previous);
    // A backdated copy can precede the publication cutoff. Never certify
    // the previous bytes with a different (or unavailable) physical stamp.
    const candidate =
      isPhysical && (stamp === undefined || stamp !== bound?.contentStamp)
        ? undefined
        : bound;
    const input = this.#readInput(path, kind, candidate);
    if (stamp !== undefined) {
      if (kind === 'content') {
        this.#recordSourceStamp(path, stamp);
        if (input !== bound) input.contentStamp = stamp;
      } else if (stamp === configFileStamp(path)) {
        this.#bytesStamps.set(path, stamp);
        if (input !== bound) input.contentStamp = stamp;
      }
    }
    return retainedInput(previous, input);
  }

  #readInput(
    path: string,
    kind: InputKind,
    previous?: AnalysisInput,
  ): AnalysisInput {
    try {
      return readInput({
        path,
        kind,
        previous,
        metrics: this.metrics,
        baseline: this.#baseline,
        contentCutoff: this.#contentCutoff,
        captureTextVersions: kind === 'content',
        observeMtime: (file, mtime) => this.#observeMtime(file, mtime),
      });
    } catch (error) {
      if (error instanceof AnalysisInputDriftError) this.#rejectDrift(path);
      throw error;
    }
  }

  #rejectDrift(path: string): never {
    this.#drift = path;
    throw new AnalysisInputDriftError(path);
  }

  #assertToolchainUnused(path: string): void {
    if (this.#nativeConsumed && !this.toolchainChanged) this.#rejectDrift(path);
  }

  #assertConsumed(path: string, id: string, version: string): void {
    const consumed = this.#consumed.get(id);
    if (consumed !== undefined && consumed !== version) this.#rejectDrift(path);
  }

  #consume(dependency: InputDependency): void {
    const old = this.#consumed.get(dependency.inputId);
    if (old !== undefined && old !== dependency.expectedVersion)
      this.#rejectDrift(this.records[dependency.inputId].path);
    this.#consumed.set(dependency.inputId, dependency.expectedVersion);
  }

  #observeMtime(path: string, mtime: number | undefined): void {
    if (this.#mtimes.has(path) && this.#mtimes.get(path) !== mtime)
      this.#rejectDrift(path);
    this.#mtimes.set(path, mtime);
    if (
      mtime !== undefined &&
      this.#baseline !== undefined &&
      mtime > this.#baseline.baselineTime
    )
      this.needsCheckpoint = true;
  }

  #observeConfigEntry(entry: { filePath: string }): void {
    const binding = this.observe(entry.filePath, 'binding');
    this.configInputs.add(binding.inputId);
    const dependency = this.observe(entry.filePath, 'config-mtime');
    this.configInputs.add(dependency.inputId);
    this.consume([binding, dependency]);
  }

  #assertConsumedVersions(): void {
    for (const [id, version] of this.#consumed) {
      const input = this.records[id];
      if (input.version !== version)
        throw new AnalysisInputDriftError(input.path);
    }
  }

  #assertStoredInput(input: AnalysisInput): void {
    if (contentInputKinds.has(input.kind)) {
      this.#assertContentStable(input);
      return;
    }
    const current = readInput({
      path: input.path,
      kind: input.kind,
      previous: input,
      metrics: this.metrics,
    });
    if (current.version !== input.version)
      throw new AnalysisInputDriftError(input.path);
  }

  #assertContentStable(input: AnalysisInput): void {
    const stamp =
      input.kind === 'content'
        ? this.#sourceStamps.get(input.path)
        : input.kind === 'bytes'
          ? this.#bytesStamps.get(input.path)
          : undefined;
    if (stamp !== undefined) {
      if (stamp !== configFileStamp(input.path))
        throw new AnalysisInputDriftError(input.path);
      return;
    }
    const current = inputStat(input.path);
    const observed = isRegularFile(current) ? current.mtimeMs : undefined;
    if (observed !== this.#mtimes.get(input.path))
      throw new AnalysisInputDriftError(input.path);
    if (input.kind !== 'content' && input.kind !== 'bytes') return;
    // An unavailable stamp cannot certify bytes, even when mtime matches.
    const currentInput = readInput({
      path: input.path,
      kind: input.kind,
      metrics: this.metrics,
    });
    if (currentInput.version !== input.version)
      throw new AnalysisInputDriftError(input.path);
  }

  #recordSourceStamp(path: string, stamp: string): void {
    if (stamp !== configFileStamp(path)) this.#rejectDrift(path);
    this.#sourceStamps.set(path, stamp);
  }

  #observeFile(
    options: { bytes: Buffer; beforeMtime: number },
    path: string,
    kind: 'content' | 'bytes',
  ): AnalysisInput {
    try {
      return observedFile({
        ...options,
        path,
        kind,
        captureTextVersions: kind === 'content',
        metrics: this.metrics,
      });
    } catch (error) {
      if (error instanceof AnalysisInputDriftError) this.#rejectDrift(path);
      throw error;
    }
  }

  #checkBytes(previous: AnalysisInput | undefined, input: AnalysisInput): void {
    if (hasChangedBytes(previous, input)) this.invalidateToolchain(input.path);
  }

  #dependency(inputId: string, expectedVersion: string): InputDependency {
    const versions = this.#dependencies.get(inputId);
    const prior =
      versions instanceof Map
        ? versions.get(expectedVersion)
        : versions?.expectedVersion === expectedVersion
          ? versions
          : undefined;
    if (prior !== undefined) return prior;
    const value = Object.freeze({ expectedVersion, inputId });
    if (versions instanceof Map) versions.set(expectedVersion, value);
    else
      this.#dependencies.set(
        inputId,
        versions === undefined
          ? value
          : new Map([
              [versions.expectedVersion, versions],
              [expectedVersion, value],
            ]),
      );
    return value;
  }
  #observeInput(filePath: string, kind: InputKind): string {
    let byPath = this.#observedIds.get(kind);
    const cached = byPath?.get(filePath);
    if (cached !== undefined) return cached;
    const path = normalizeAbsolutePath(filePath);
    const cachedNormalized = path === filePath ? undefined : byPath?.get(path);
    if (cachedNormalized !== undefined) {
      byPath!.set(filePath, cachedNormalized);
      return cachedNormalized;
    }
    const inputId = JSON.stringify(['physical', kind, path]);
    this.records[inputId] ??= this.#read(
      path,
      kind,
      readAnalysisRecord(this.previous, inputId),
    );
    if (byPath === undefined) {
      byPath = new Map();
      this.#observedIds.set(kind, byPath);
    }
    byPath.set(path, inputId);
    if (filePath !== path) byPath.set(filePath, inputId);
    return inputId;
  }

  sourceStamp(
    filePath: string,
    kind: 'content' | 'bytes' = 'content',
  ): string | undefined {
    const file = normalizeAbsolutePath(filePath);
    return kind === 'content'
      ? this.#sourceStamps.get(file)
      : this.#bytesStamps.get(file);
  }

  verifiedContentDigest(filePath: string, stamp: string): string | undefined {
    const file = normalizeAbsolutePath(filePath);
    return this.#sourceStamps.get(file) === stamp
      ? this.records[JSON.stringify(['physical', 'content', file])]?.version
      : undefined;
  }

  verifiedDigest(filePath: string, stamp: string): string | undefined {
    const file = normalizeAbsolutePath(filePath);
    if (this.#sourceStamps.get(file) === stamp) {
      const content =
        this.records[JSON.stringify(['physical', 'content', file])]?.version;
      if (content !== undefined) return content;
    }
    return this.#bytesStamps.get(file) === stamp
      ? this.records[JSON.stringify(['physical', 'bytes', file])]?.version
      : undefined;
  }

  sourceDigest(filePath: string): string {
    const file = normalizeAbsolutePath(filePath);
    const dependency = this.observe(file, 'content');
    const stamp = this.#sourceStamps.get(file);
    // The published baseline admits the initial source version. Within this
    // invocation a changed or imprecise physical stamp requires a byte read.
    return stamp !== undefined && stamp === configFileStamp(file)
      ? dependency.expectedVersion
      : digestFile(file).hash;
  }

  sourceTextVersion(
    path: string,
    kind: 'content' | 'typescript-content',
  ): string | undefined {
    const file = normalizeAbsolutePath(path);
    const stamp = this.#sourceStamps.get(file);
    if (stamp === undefined || stamp !== configFileStamp(file))
      return undefined;
    const input = this.records[JSON.stringify(['physical', 'content', file])];
    const versions =
      input?.contentStamp === stamp ? input.textVersions : undefined;
    if (versions === undefined) return undefined;
    return kind === 'typescript-content'
      ? (versions.typescript ?? versions.utf8)
      : versions.utf8;
  }

  observedMtime(path: string): number | undefined {
    return this.#mtimes.get(normalizeAbsolutePath(path));
  }

  configTimes(): ReadonlyMap<string, number> {
    const times = new Map<string, number>();
    for (const id of this.configInputs) {
      const input = this.records[id];
      if (input.kind !== 'config-mtime') continue;
      const mtime = this.#mtimes.get(input.path);
      if (mtime !== undefined) times.set(input.path, mtime);
    }
    return times;
  }

  configCurrent(closurePaths: readonly string[]): boolean {
    if (
      closurePaths.length === 0 ||
      (this.#baseline === undefined && this.#liveConfigTimes === undefined)
    )
      return false;
    return closurePaths.every((path) => {
      const binding = this.observe(path, 'binding');
      const dependency = this.observe(path, 'config-mtime');
      const normalized = normalizeAbsolutePath(path);
      const mtime = this.#mtimes.get(normalized);
      return (
        mtime !== undefined &&
        (this.#baseline !== undefined ||
          this.#liveConfigTimes?.get(normalized) === mtime) &&
        readAnalysisRecord(this.previous, binding.inputId)?.version ===
          binding.expectedVersion &&
        readAnalysisRecord(this.previous, dependency.inputId)?.version ===
          dependency.expectedVersion
      );
    });
  }

  observe(filePath: string, kind: InputKind): InputDependency {
    const inputId = this.#observeInput(filePath, kind);
    const input = this.records[inputId];
    if (kind === 'bytes')
      this.#checkBytes(readAnalysisRecord(this.previous, inputId), input);
    return this.#dependency(inputId, input.version);
  }

  observeAbsent(filePath: string): InputDependency | undefined {
    const probe = resolveNegativeProbe(filePath);
    if (probe === null) return undefined;
    const dependency = this.observe(probe.childPath, 'missing-child');
    if (!isAbsentMissingChildVersion(dependency.expectedVersion))
      this.#rejectDrift(probe.childPath);
    return dependency;
  }

  observeContent(options: {
    path: string;
    bytes: Buffer;
    beforeMtime: number;
    beforeStamp?: string;
  }): InputDependency {
    const path = normalizeAbsolutePath(options.path);
    this.observe(path, 'binding');
    const inputId = JSON.stringify(['physical', 'content', path]);
    const next = this.#observeFile(options, path, 'content');
    if (options.beforeStamp === undefined) this.#sourceStamps.delete(path);
    else {
      this.#recordSourceStamp(path, options.beforeStamp);
      next.contentStamp = options.beforeStamp;
    }
    this.#observeMtime(path, options.beforeMtime);
    this.#assertConsumed(path, inputId, next.version);
    const prior =
      this.records[inputId] ?? readAnalysisRecord(this.previous, inputId);
    this.records[inputId] = retainedInput(prior, next);
    return this.#dependency(inputId, next.version);
  }

  observeToolBytes(options: {
    path: string;
    read: () => Buffer;
    beforeMtime: number;
    beforeStamp?: string;
  }): InputDependency {
    const path = normalizeAbsolutePath(options.path);
    const { beforeStamp, beforeMtime } = options;
    // Qualify only tools actually selected by Vue. An unrelated bytes row
    // in the ledger must not invalidate the active toolchain.
    const id = JSON.stringify(['physical', 'bytes', path]);
    const previous = this.#boundPrevious(
      path,
      'bytes',
      readAnalysisRecord(this.previous, id),
    );
    const version =
      beforeStamp !== undefined &&
      previous?.contentStamp === beforeStamp &&
      this.#contentCutoff !== undefined &&
      beforeMtime <= this.#contentCutoff
        ? previous.version
        : this.#observeFile(
            { bytes: options.read(), beforeMtime },
            path,
            'bytes',
          ).version;
    if (beforeStamp === undefined) this.#bytesStamps.delete(path);
    else {
      if (beforeStamp !== configFileStamp(path)) this.#rejectDrift(path);
      this.#bytesStamps.set(path, beforeStamp);
    }
    return this.adoptBytes(path, version, beforeMtime, beforeStamp);
  }

  adoptObserved(inputId: string, source: AnalysisInputs): void {
    const observed = source.records[inputId];
    const { path, kind, version } = observed;
    if (contentInputKinds.has(kind)) {
      const binding = source.observe(path, 'binding');
      this.adoptObserved(binding.inputId, source);
      this.#observeMtime(path, source.observedMtime(path));
    }
    const current = this.records[inputId];
    if (current !== undefined && current.version !== version)
      this.#rejectDrift(path);
    this.#assertConsumed(path, inputId, version);
    if (kind === 'content') {
      const stamp = source.#sourceStamps.get(path);
      if (stamp !== undefined) this.#recordSourceStamp(path, stamp);
    }
    this.#checkBytes(readAnalysisRecord(this.previous, inputId), observed);
    this.records[inputId] = retainedInput(
      current ?? readAnalysisRecord(this.previous, inputId),
      observed,
    );
  }

  adoptBytes(
    file: string,
    version: string,
    mtime: number,
    contentStamp?: string,
  ): InputDependency {
    const path = normalizeAbsolutePath(file);
    this.#observeMtime(path, mtime);
    const inputId = JSON.stringify(['physical', 'bytes', path]);
    this.#assertConsumed(path, inputId, version);
    const next: AnalysisInput = {
      path,
      kind: 'bytes',
      version,
      ...(contentStamp !== undefined && { contentStamp }),
    };
    this.#checkBytes(readAnalysisRecord(this.previous, inputId), next);
    const prior =
      this.records[inputId] ?? readAnalysisRecord(this.previous, inputId);
    this.records[inputId] = retainedInput(prior, next);
    return this.#dependency(inputId, version);
  }
  releaseMemos(): void {
    this.#dependencies.clear();
    this.#observations.clear();
    this.#observedIds.clear();
  }

  memoizeObservation<T>(key: string, observe: () => T): T {
    if (this.#observations.has(key)) return this.#observations.get(key) as T;
    const value = observe();
    this.#observations.set(key, value);
    return value;
  }
  consumeNative(): void {
    this.#nativeConsumed = true;
  }

  invalidateToolchain(path: string): void {
    this.#assertToolchainUnused(path);
    this.toolchainChanged = true;
  }

  consume(dependencies: readonly InputDependency[]): void {
    for (const dependency of dependencies) this.#consume(dependency);
  }

  observeConfig(
    closure: readonly { filePath: string }[],
    virtualFiles?: ReadonlyMap<string, string>,
  ): void {
    const physical = closure.filter(
      (entry) => !virtualFiles?.has(entry.filePath),
    );
    for (const entry of physical) {
      this.#observeConfigEntry(entry);
    }
  }

  valid(dependency: InputDependency): boolean {
    const current = this.records[dependency.inputId];
    if (current !== undefined)
      return current.version === dependency.expectedVersion;
    const input = readAnalysisRecord(this.previous, dependency.inputId);
    return (
      input !== undefined &&
      this.observe(input.path, input.kind).expectedVersion ===
        dependency.expectedVersion
    );
  }

  observedContent(file: string): string | undefined {
    const id = this.#observedIds.get('content')?.get(file);
    return id === undefined ? undefined : this.records[id]?.version;
  }

  validatePrevious(): ReadonlySet<string> {
    const changed = new Set<string>();
    const run = () => {
      const entries: [string, AnalysisInput][] = [];
      const bindingPaths: string[] = [];
      for (const [id, input] of analysisRecordEntries(this.previous)) {
        entries.push([id, input]);
        if (input.kind === 'binding') bindingPaths.push(input.path);
      }
      if (bindingPaths.length > 0) preparePhysicalPathBatch(bindingPaths);
      for (const [id, input] of entries) {
        // Refresh byte evidence for a later handoff. Only a selected tool
        // can invalidate the active toolchain, even in the ordinary workflow.
        const current =
          input.kind === 'bytes' || workflowMode() === 'active'
            ? this.#observeInput(input.path, input.kind)
            : this.observe(input.path, input.kind).inputId;
        if (current === id && this.records[current].version === input.version) {
          continue;
        }

        changed.add(id);
        this.changedPaths.add(input.path);
      }
    };
    const inBindings = () =>
      hasActivePathBindingReplay(true)
        ? run()
        : new PathBindingReplay({
            reuseLeafBindings: true,
            reuseAbsentListings: true,
          }).run(run);
    if (hasActiveDirectoryChildrenReplay()) inBindings();
    else new DirectoryChildrenReplay().run(inBindings);
    return changed;
  }

  assertStable(managedOutputs?: ReadonlySet<string>): void {
    if (this.#drift !== undefined)
      throw new AnalysisInputDriftError(this.#drift);
    this.#assertConsumedVersions();
    new DirectoryChildrenReplay().run(() =>
      new PathBindingReplay({
        reuseLeafBindings: true,
        reuseAbsentListings: true,
      }).run(() => {
        const inputs = Object.values(this.records);
        preparePhysicalPathBatch(
          inputs
            .values()
            .filter(
              (input) =>
                input.kind === 'binding' && !managedOutputs?.has(input.path),
            )
            .map((input) => input.path),
        );
        for (const input of inputs)
          if (!isManagedOutputInput(input, managedOutputs))
            this.#assertStoredInput(input);
      }),
    );
  }

  structural(
    filePath: string,
    kind: InputKind,
    value: unknown,
  ): InputDependency {
    const dependency = this.observe(filePath, kind);
    if (dependency.expectedVersion !== analysisHash(value))
      this.#rejectDrift(filePath);
    return dependency;
  }
}

function isManagedOutputInput(
  input: AnalysisInput,
  managedOutputs: ReadonlySet<string> | undefined,
): boolean {
  if (managedOutputs === undefined) return false;
  if (managedOutputs.has(input.path)) return true;
  if (input.kind === 'missing-child') {
    const prefix = `${input.path}/`;
    for (const output of managedOutputs)
      if (output.startsWith(prefix)) return true;
  }
  return false;
}
