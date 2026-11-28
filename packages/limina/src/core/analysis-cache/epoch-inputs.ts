import {
  type AnalysisRead,
  deriveAnalysisRead,
  observeAnalysisRead,
  withAdditionalAnalysisReads,
  withAnalysisReads,
} from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { configFileStamp, readStampedConfig } from '#utils/config-file-stamp';
import { readPhysicalTypeScriptContent } from '#utils/typescript-bom';
import ts from 'typescript';
import { AnalysisInputDriftError, type DiscoveryRecord } from './contracts';
import { pathBinding, PathBindingReplay } from './directory-fingerprint';
import {
  replayDiscoveryRead,
  replaySynchronousDiscoveryRead,
} from './discovery-reads';
import { analysisHash } from './identity';
import type { AnalysisInputs } from './inputs';
import {
  isDescendantDirectoryRead,
  isManagedChange,
} from './managed-output-reads';

interface Observation {
  sourceReceipt?: true;
  version: string;
  binding: string;
  input: AnalysisRead;
}
function isSameObservation(
  before: Observation | undefined,
  after: Observation,
): boolean {
  return (
    before === undefined ||
    (before.binding === after.binding &&
      (hasSameConfigStamp(before.input, after.input) ||
        before.version === after.version))
  );
}
function canStampText(
  descriptor: AnalysisRead['descriptor'],
): descriptor is
  | { kind: 'config-text'; path: string }
  | { kind: 'typescript-content'; path: string; reader: 'physical' } {
  return (
    descriptor?.kind === 'config-text' ||
    (descriptor?.kind === 'typescript-content' &&
      descriptor.reader === 'physical')
  );
}
function hasSameConfigStamp(left: AnalysisRead, right: AnalysisRead): boolean {
  return (
    left.descriptor?.kind === right.descriptor?.kind &&
    canStampText(left.descriptor) &&
    canStampText(right.descriptor) &&
    left.path === right.path &&
    left.configStamp !== undefined &&
    left.configStamp === right.configStamp
  );
}
function isSameVersion(
  before: { version: string; binding: string },
  after: { version: string; binding: string },
): boolean {
  return [
    before.version === after.version,
    before.binding === after.binding,
  ].every(Boolean);
}
function globMembership(value: unknown): unknown {
  return Array.isArray(value) ? value.toSorted(compareCodeUnits) : value;
}
function observedValue(input: AnalysisRead): unknown {
  // Enumeration order is not membership; ordered configuration reads stay exact.
  return input.descriptor?.kind === 'glob'
    ? globMembership(input.value)
    : input.value;
}
function observation(input: AnalysisRead): Observation {
  return deriveAnalysisRead(input, captureObservation);
}
function captureObservation(input: AnalysisRead): Observation {
  const binding = input.virtual
    ? 'virtual'
    : analysisHash(pathBinding(input.path));
  if (!canStampText(input.descriptor))
    return { version: analysisHash(observedValue(input)), binding, input };
  let version: string | undefined;
  return {
    get version() {
      return (version ??= analysisHash(input.value));
    },
    binding,
    input,
  };
}

function physicalTypeScriptContentKey(path: string): string {
  return JSON.stringify(['typescript-content', path, 'physical']);
}

export function preparePhysicalTypeScriptContentObservation(
  path: string,
  before: string | undefined,
): {
  configStamp?: string;
  value: string | undefined;
  observe(): void;
} {
  const read = () => readPhysicalTypeScriptContent(path);
  const { value, configStamp } = readStampedConfig(path, read, before);
  const input: AnalysisRead = {
    path,
    key: physicalTypeScriptContentKey(path),
    descriptor: { kind: 'typescript-content', path, reader: 'physical' },
    configStamp,
    value,
    read,
  };
  let version: string | undefined;
  return {
    configStamp,
    value,
    observe() {
      const binding = analysisHash(pathBinding(path));
      observeAnalysisRead(input, {
        derive: captureObservation,
        value: {
          input,
          binding,
          get version() {
            return (version ??= analysisHash(value));
          },
        },
      });
    },
  };
}

function requireStable(
  prior: Observation,
  current: Observation,
  outputs?: ReadonlySet<string>,
): void {
  if (isSameObservation(prior, current)) return;
  if (
    outputs === undefined ||
    !isManagedChange(prior.input, current.input.value, outputs)
  )
    throw new AnalysisInputDriftError(prior.input.path);
}

function readStampedObservation(
  record: ReplayRecord,
  read: () => unknown,
  options?: { hasCurrentMtimeProof?: boolean; requireContents?: boolean },
): Observation {
  const { key, path, descriptor } = record;
  const before = configFileStamp(path);
  if (
    options?.requireContents !== true &&
    (options?.hasCurrentMtimeProof === true ||
      (before !== undefined && before === record.configStamp))
  ) {
    return {
      get version() {
        return record.version;
      },
      binding: analysisHash(pathBinding(path)),
      input: {
        path,
        key,
        descriptor,
        configStamp: before,
        read,
        get value() {
          const value = read();
          if (analysisHash(value) !== record.version)
            throw new AnalysisInputDriftError(path);
          return value;
        },
      },
    };
  }
  return observation({
    key,
    path,
    descriptor,
    read,
    ...readStampedConfig(path, read, before),
  });
}

type ReplayRecord = Omit<DiscoveryRecord, 'binding'>;

const replayKeys = new WeakMap<AnalysisRead, string>();

function replayKey(input: AnalysisRead): string {
  let key = replayKeys.get(input);
  if (key === undefined) {
    key = replayRecordKey(input);
    replayKeys.set(input, key);
  }
  return key;
}

function replayRecordKey(
  input: Pick<AnalysisRead, 'key' | 'path' | 'descriptor'>,
): string {
  return JSON.stringify([input.key, input.path, input.descriptor]);
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<T>).then === 'function'
  );
}

/**
One read-only validation round; never retain across mutation or launch.
*/
export class EpochInputReplay {
  readonly #reads = new Map<string, Promise<Observation>>();
  readonly #observed = new Map<string, Observation>();
  readonly #sources = new Map<string, Observation>();
  readonly #readerIds = new Map<object, number>();
  readonly #bindings = new PathBindingReplay({ reuseLeafBindings: true });
  readonly #strictConfigContents: boolean;
  #bindingsDepth = 0;

  constructor(options?: { strictConfigContents?: boolean }) {
    this.#strictConfigContents = options?.strictConfigContents ?? false;
  }

  #liveKey(input: AnalysisRead): string {
    const key = replayKey(input);
    const { replayReader } = input;
    if (replayReader === undefined) return key;
    let id = this.#readerIds.get(replayReader);
    if (id === undefined) {
      id = this.#readerIds.size;
      this.#readerIds.set(replayReader, id);
    }
    return `${id}:${key}`;
  }

  async #finishAsyncRead(
    key: string,
    input: AnalysisRead,
    pending: Promise<unknown>,
  ): Promise<Observation> {
    const resolved = await pending;
    const result = this.runBindings(() =>
      observation({ ...input, configStamp: undefined, value: resolved }),
    );
    this.#observed.set(key, result);
    return result;
  }

  runBindings<T>(operation: () => T): T {
    if (this.#bindingsDepth > 0) return operation();
    this.#bindingsDepth += 1;
    try {
      return this.#bindings.run(operation);
    } finally {
      this.#bindingsDepth -= 1;
    }
  }

  source(
    record: Pick<AnalysisRead, 'path' | 'key' | 'descriptor'>,
    inputs?: AnalysisInputs,
  ): Observation | undefined {
    const { path, key, descriptor } = record;
    const isPhysicalTypeScript =
      descriptor?.kind === 'typescript-content' &&
      descriptor.reader === 'physical';
    if (
      inputs === undefined ||
      (!isPhysicalTypeScript &&
        descriptor?.kind !== 'source-digest' &&
        descriptor?.kind !== 'content') ||
      descriptor.path !== path ||
      key !==
        (isPhysicalTypeScript
          ? physicalTypeScriptContentKey(path)
          : JSON.stringify([descriptor.kind, path])) ||
      (this.#strictConfigContents && descriptor.kind !== 'source-digest')
    )
      return undefined;
    const observedKey = replayRecordKey(record);
    const existing = this.#sources.get(observedKey);
    if (existing !== undefined) return existing;
    if (descriptor.kind === 'source-digest') {
      const read = () => inputs.sourceDigest(path);
      const result = this.runBindings(() =>
        observation({ path, key, descriptor, read, value: read() }),
      );
      this.#sources.set(observedKey, result);
      return result;
    }
    const version = inputs.sourceTextVersion(path, descriptor.kind);
    if (version === undefined) return undefined;
    const binding = this.runBindings(() => analysisHash(pathBinding(path)));
    const read = () => replaySynchronousDiscoveryRead(descriptor);
    const result: Observation = {
      sourceReceipt: true,
      version,
      binding,
      input: {
        path,
        key,
        descriptor,
        read,
        get value() {
          const value = read();
          if (analysisHash(value) !== version)
            throw new AnalysisInputDriftError(path);
          return value;
        },
      },
    };
    this.#sources.set(observedKey, result);
    return result;
  }

  observe(input: AnalysisRead): Observation {
    const key = this.#liveKey(input);
    const previous = this.#observed.get(key);
    if (previous !== undefined) {
      if (
        !hasSameConfigStamp(previous.input, input) &&
        previous.version !== analysisHash(observedValue(input))
      )
        throw new AnalysisInputDriftError(input.path);
      return previous;
    }
    const current = this.runBindings(() => observation(input));
    this.#observed.set(key, current);
    return current;
  }

  readDirect(
    input: AnalysisRead,
    receipt: { readonly version: string },
    currentConfigs?: ReadonlySet<string>,
  ): Observation | Promise<Observation> {
    const { descriptor, key: inputKey, path, configStamp } = input;
    if (canStampText(descriptor)) {
      const record = {
        key: inputKey,
        path,
        descriptor,
        configStamp,
        get version() {
          return receipt.version;
        },
      };
      return this.readSynchronous(record, currentConfigs)!;
    }
    const key = this.#liveKey(input);
    const observed = this.#observed.get(key);
    if (observed !== undefined) return observed;
    const pending = this.#reads.get(key);
    if (pending !== undefined) return pending;
    const raw = this.runBindings(() => input.read());
    if (isPromiseLike(raw)) {
      const promise = this.#finishAsyncRead(key, input, raw);
      this.#reads.set(key, promise);
      return promise;
    }
    const result = this.runBindings(() =>
      observation({ ...input, configStamp: undefined, value: raw }),
    );
    this.#observed.set(key, result);
    return result;
  }

  read(
    input: AnalysisRead,
    receipt: { readonly version: string },
    currentConfigs?: ReadonlySet<string>,
  ): Promise<Observation> {
    const result = this.readDirect(input, receipt, currentConfigs);
    return isPromiseLike(result) ? result : Promise.resolve(result);
  }

  readSynchronous(
    record: ReplayRecord,
    currentConfigs?: ReadonlySet<string>,
  ): Observation | undefined {
    const descriptor = record.descriptor;
    if (descriptor.kind === 'glob') return undefined;
    const key = replayRecordKey(record);
    const previous = this.#observed.get(key);
    if (previous !== undefined) return previous;
    const read = () =>
      this.#strictConfigContents && descriptor.kind === 'file'
        ? ts.sys.fileExists(descriptor.path)
        : replaySynchronousDiscoveryRead(descriptor);
    const current = this.runBindings(() =>
      canStampText(descriptor) && descriptor.path === record.path
        ? readStampedObservation(record, read, {
            hasCurrentMtimeProof:
              descriptor.kind === 'config-text' &&
              currentConfigs?.has(record.path),
            requireContents: this.#strictConfigContents,
          })
        : observation({
            ...record,
            configStamp: undefined,
            value: read(),
            read,
          }),
    );
    this.#observed.set(key, current);
    return current;
  }
}
function hasDescendantDirectoryMatch(
  directories: ReadonlySet<string>,
  file: string,
): boolean {
  if (directories.has('') && file.startsWith('/')) return true;
  let index = file.lastIndexOf('/');
  while (index > 0) {
    if (directories.has(file.slice(0, index))) return true;
    index = file.lastIndexOf('/', index - 1);
  }
  return false;
}

/**
Discovery and runtime observations protect this epoch independently of native reuse.
*/
export class EpochInputs {
  readonly #reads = new Map<string, Observation>();
  readonly #exactPaths = new Set<string>();
  readonly #descendantDirs = new Set<string>();
  readonly #membershipInputs = new Map<string, AnalysisRead>();
  readonly #physicalInputs?: AnalysisInputs;
  constructor(inputs?: AnalysisInputs) {
    this.#physicalInputs = inputs;
  }
  #setRead(key: string, next: Observation): void {
    this.#reads.set(key, next);
    const { input } = next;
    this.#exactPaths.add(input.path);
    if (input.membership !== undefined) {
      this.#membershipInputs.set(key, input);
    } else if (isDescendantDirectoryRead(input)) {
      this.#descendantDirs.add(input.path.replace(/\/$/u, ''));
    }
  }
  #isFileAffected(file: string): boolean {
    if (this.#exactPaths.has(file)) return true;
    if (
      this.#descendantDirs.size > 0 &&
      hasDescendantDirectoryMatch(this.#descendantDirs, file)
    )
      return true;
    for (const input of this.#membershipInputs.values()) {
      if (input.membership!.mayChangeWith(file)) return true;
    }
    return false;
  }
  #observe(input: AnalysisRead): void {
    this.#recordObservation(observation(input));
  }
  #recordObservation(next: Observation): void {
    const { input } = next;
    if (!isSameObservation(this.#reads.get(input.key), next))
      throw new AnalysisInputDriftError(input.path);
    this.#setRead(input.key, next);
  }
  #validateSynchronousRecord(
    record: DiscoveryRecord,
    replay: EpochInputReplay,
    currentConfigs?: ReadonlySet<string>,
  ): boolean {
    const next =
      replay.source(record, this.#physicalInputs) ??
      replay.readSynchronous(record, currentConfigs);
    if (next === undefined || !isSameVersion(record, next)) return false;
    this.#recordObservation(next);
    return true;
  }
  bind(input: AnalysisRead, replay: EpochInputReplay): void {
    this.#recordObservation(replay.observe(input));
  }
  run<T>(operation: () => T): T {
    return new PathBindingReplay({ reuseLeafBindings: true }).run(() =>
      withAnalysisReads((input) => this.#observe(input), operation),
    );
  }
  collect<T>(operation: () => T): T {
    return withAdditionalAnalysisReads(
      (input) => this.#observe(input),
      operation,
    );
  }
  // Attach a fully validated receipt to every enclosing analysis scope.
  publish(): void {
    for (const value of this.#reads.values())
      observeAnalysisRead(value.input, { derive: captureObservation, value });
  }
  configText(path: string): string | undefined {
    const value = this.#reads.get(JSON.stringify(['config-text', path]))?.input
      .value;
    return typeof value === 'string' ? value : undefined;
  }
  select(paths: ReadonlySet<string>): EpochInputs {
    const selected = new EpochInputs(this.#physicalInputs);
    for (const [key, value] of this.#reads)
      if (value.input.workspaceTopology || paths.has(value.input.path))
        selected.#setRead(key, value);
    return selected;
  }
  selectRecords(records: readonly DiscoveryRecord[]): EpochInputs | undefined {
    const selected = new EpochInputs(this.#physicalInputs);
    for (const record of records) {
      const value = this.#reads.get(record.key);
      if (
        value === undefined ||
        value.input.path !== record.path ||
        analysisHash(value.input.descriptor) !==
          analysisHash(record.descriptor) ||
        !isSameVersion(record, value)
      )
        return undefined;
      selected.#setRead(record.key, value);
    }
    return selected;
  }
  append(inputs: EpochInputs): void {
    for (const [key, value] of inputs.#reads) {
      if (!isSameObservation(this.#reads.get(key), value))
        throw new AnalysisInputDriftError(value.input.path);
      this.#setRead(key, value);
    }
  }
  *governedSourceInputs(): Iterable<{ path: string; version: string }> {
    for (const observation of this.#reads.values()) {
      const { descriptor, key, path } = observation.input;
      if (
        descriptor?.kind === 'source-digest' &&
        descriptor.path === path &&
        key === JSON.stringify([descriptor.kind, path])
      )
        yield { path, version: observation.version };
    }
  }
  get paths(): ReadonlySet<string> {
    return this.#exactPaths;
  }
  hasAffectedOutput(outputs: ReadonlySet<string>): boolean {
    if (outputs.size === 0 || this.#reads.size === 0) return false;
    for (const file of outputs) {
      if (this.#isFileAffected(file)) return true;
    }
    return false;
  }
  affectedOutputs(outputs: ReadonlySet<string>): Set<string> {
    const affected = new Set<string>();
    if (outputs.size === 0 || this.#reads.size === 0) return affected;
    for (const file of outputs) {
      if (this.#isFileAffected(file)) affected.add(file);
    }
    return affected;
  }
  async assertStable(
    outputs?: ReadonlySet<string>,
    replay: EpochInputReplay = new EpochInputReplay(),
  ): Promise<void> {
    await replay.runBindings(async () => {
      for (const prior of this.#reads.values()) {
        const qualified = prior.sourceReceipt
          ? replay.source(prior.input, this.#physicalInputs)
          : undefined;
        const next = qualified ?? replay.readDirect(prior.input, prior);
        const current = isPromiseLike(next) ? await next : next;
        requireStable(prior, current, outputs);
      }
    });
  }
  snapshot(): DiscoveryRecord[] | undefined {
    const result: DiscoveryRecord[] = [];
    for (const { input, version, binding } of this.#reads.values()) {
      if (input.descriptor === undefined) return undefined;
      result.push({
        key: input.key,
        path: input.path,
        descriptor: input.descriptor,
        version,
        binding,
        ...(input.descriptor.kind === 'config-text' &&
          input.configStamp !== undefined && {
            configStamp: input.configStamp,
          }),
      });
    }
    return result;
  }
  refreshConfigStamps(records: DiscoveryRecord[]): DiscoveryRecord[] {
    let updated: DiscoveryRecord[] | undefined;
    for (const [index, record] of records.entries()) {
      if (record.descriptor.kind !== 'config-text') continue;
      const validated = this.#reads.get(record.key);
      if (
        validated?.input.descriptor?.kind !== 'config-text' ||
        validated.input.path !== record.path ||
        !isSameVersion(record, validated)
      )
        continue;
      const { configStamp, ...identity } = record;
      const stamp = validated.input.configStamp;
      if (stamp === configStamp) continue;
      updated ??= [...records];
      updated[index] =
        stamp === undefined ? identity : { ...identity, configStamp: stamp };
    }
    return updated ?? records;
  }
  async validate(
    records: readonly DiscoveryRecord[],
    replay: EpochInputReplay = new EpochInputReplay(),
    currentConfigs?: ReadonlySet<string>,
  ): Promise<boolean> {
    for (const record of records) {
      const read = () => replayDiscoveryRead(record.descriptor);
      const next =
        replay.source(record, this.#physicalInputs) ??
        (record.descriptor.kind === 'typescript-content'
          ? replay.readSynchronous(record)
          : undefined) ??
        (await replay.read(
          { ...record, value: undefined, read },
          record,
          currentConfigs,
        ));
      if (!isSameVersion(record, next)) return false;
      this.#recordObservation(next);
    }
    return true;
  }
  validateSynchronous(
    records: readonly DiscoveryRecord[],
    replay: EpochInputReplay = new EpochInputReplay(),
    currentConfigs?: ReadonlySet<string>,
  ): boolean {
    return records.every((record) =>
      this.#validateSynchronousRecord(record, replay, currentConfigs),
    );
  }
}
