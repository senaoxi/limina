import {
  type AnalysisRead,
  deriveAnalysisRead,
  dispatchAnalysisReadTo,
  observeAnalysisRead,
  publishAnalysisReadBatch,
  readAnalysisInput,
  withAdditionalAnalysisReads,
  withAnalysisReads,
} from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import {
  configFileStamp,
  liveConfigFileStamp,
  readStampedConfig,
} from '#utils/config-file-stamp';
import { normalizeSlashes } from '#utils/path';
import { pathLinkBindings } from '#utils/path-binding';
import {
  hasMissingReplayStat,
  preparePhysicalPathBatch,
  readReplayStat,
} from '#utils/physical-file-identity';
import { readPhysicalTypeScriptContent } from '#utils/typescript-bom';
import { workflowMode } from '#utils/workflow-mode';
import ts from 'typescript';
import { currentIncrementalTrace } from '../../application/analysis/incremental-trace';
import type { WorkTraceEvent } from '../../profiling/incremental-work';
import { currentBatchObservation } from './batch-observation';
import { AnalysisInputDriftError, type DiscoveryRecord } from './contracts';
import { pathBindingHash, PathBindingReplay } from './directory-fingerprint';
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
import { DirectoryChildrenReplay } from './negative-probe';
import { hasCanonicalProbeKey, isPhysicalProbe } from './physical-probe';

interface Observation {
  sourceReceipt?: true;
  version: string;
  binding: string;
  input: AnalysisRead;
}
const resolutionObservations = new WeakMap<
  AnalysisInputs,
  Map<string, Observation>
>();
const nativePhysicalObservations = new WeakMap<
  AnalysisInputs,
  Map<string, Observation>
>();
const physicalRecords = new WeakMap<Observation, DiscoveryRecord>();
const resolutionProbes = new WeakSet<object>();
const frozenCanonicalKeys = new WeakMap<AnalysisRead, string | null>();
const defaultTypeScriptReadFile = ts.sys.readFile;
const defaultTypeScriptFileExists = ts.sys.fileExists;

export function releasePhysicalObservationMemos(inputs: AnalysisInputs): void {
  resolutionObservations.delete(inputs);
  nativePhysicalObservations.delete(inputs);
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
function canStampRead(
  descriptor: AnalysisRead['descriptor'],
): descriptor is
  | { kind: 'config-text'; path: string }
  | { kind: 'typescript-content'; path: string; reader: 'physical' }
  | { kind: 'file-digest'; path: string } {
  return canStampText(descriptor) || descriptor?.kind === 'file-digest';
}
function canStampPhysicalContent(
  descriptor: AnalysisRead['descriptor'],
): boolean {
  return (
    canStampRead(descriptor) ||
    descriptor?.kind === 'content' ||
    (descriptor?.kind === 'typescript-content' &&
      ts.sys.readFile === defaultTypeScriptReadFile)
  );
}
function canStampSnapshotRead(descriptor: AnalysisRead['descriptor']): boolean {
  return canStampRead(descriptor) || descriptor?.kind === 'typescript-content';
}
function hasSameConfigStamp(left: AnalysisRead, right: AnalysisRead): boolean {
  return (
    left.key === right.key &&
    left.descriptor?.kind === right.descriptor?.kind &&
    (left.descriptor === undefined ||
      (canStampPhysicalContent(left.descriptor) &&
        canStampPhysicalContent(right.descriptor))) &&
    left.path === right.path &&
    left.replayReader === undefined &&
    right.replayReader === undefined &&
    !left.virtual &&
    !right.virtual &&
    left.configStamp !== undefined &&
    left.configStamp === right.configStamp
  );
}
function isSameVersion(
  before: { version: string; binding: string },
  after: { version: string; binding: string },
): boolean {
  return before.version === after.version && before.binding === after.binding;
}

function shareNativePhysicalProbe(
  current: Observation,
  generation: AnalysisInputs | undefined,
): Observation {
  if (generation === undefined || !isPhysicalProbe(current.input))
    return current;
  let observations = nativePhysicalObservations.get(generation);
  if (observations === undefined) {
    observations = new Map();
    nativePhysicalObservations.set(generation, observations);
  }
  const key = current.input.key;
  const previous = observations.get(key);
  if (
    previous !== undefined &&
    isSameVersion(previous, current) &&
    (current.input.descriptor?.kind !== 'typescript-content' ||
      previous.input.value === current.input.value)
  )
    return previous;
  observations.set(key, current);
  return current;
}
function globMembership(value: unknown): unknown {
  return Array.isArray(value) ? value.toSorted(compareCodeUnits) : value;
}
function observedValue(input: AnalysisRead): unknown {
  // Enumeration order is not membership; ordered configuration reads stay exact.
  if (input.descriptor?.kind === 'glob') return globMembership(input.value);
  // Before materialization, ts.sys.realpath returns the portable input path on ENOENT,
  // whereas Windows native realpath returns backslashes once the file exists; TypeScript
  // normalizes host.realpath separators before consuming the resolved path.
  return input.descriptor?.kind === 'staged-realpath' &&
    typeof input.value === 'string'
    ? normalizeSlashes(input.value)
    : input.value;
}
function observation(input: AnalysisRead): Observation {
  return deriveAnalysisRead(input, captureObservation);
}
function captureObservation(input: AnalysisRead): Observation {
  const binding = input.virtual
    ? 'virtual'
    : input.descriptor?.kind === 'staged-realpath'
      ? analysisHash(pathLinkBindings(input.path))
      : pathBindingHash(input.path, analysisHash);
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

function shareCompilerText(
  observation: Observation,
  generation: AnalysisInputs | undefined,
): Observation {
  const { input } = observation;
  if (
    generation === undefined ||
    input.descriptor?.kind !== 'typescript-content' ||
    isPhysicalProbe(input) ||
    RestoredProbe.owns(input) ||
    input.descriptor.reader === 'physical'
  )
    return observation;
  const text = Object.getOwnPropertyDescriptor(input, 'value')?.value;
  if (typeof text !== 'string') return observation;
  const shared = generation.memoizeObservation(
    JSON.stringify(['compiler-execution-text', input.key, observation.version]),
    () => ({
      key: input.key,
      value: text,
      version: observation.version,
      binding: observation.binding,
    }),
  );
  if (shared.value !== text || shared.binding !== observation.binding)
    return observation;
  return {
    ...observation,
    version: shared.version,
    binding: shared.binding,
    input: { ...input, value: shared.value, key: shared.key },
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
  const input: AnalysisRead = Object.freeze({
    path,
    key: physicalTypeScriptContentKey(path),
    descriptor: Object.freeze({
      kind: 'typescript-content',
      path,
      reader: 'physical',
    }),
    configStamp,
    value,
    read,
  });
  let version: string | undefined;
  return {
    configStamp,
    value,
    observe() {
      const binding = pathBindingHash(path, analysisHash);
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
  // The stamp probe already checked the physical target. Only the fixed
  // physical reader maps a missing target to undefined unconditionally.
  if (
    before === undefined &&
    options?.requireContents !== true &&
    descriptor.kind === 'typescript-content' &&
    descriptor.reader === 'physical' &&
    hasMissingReplayStat(path)
  )
    return observation({ key, path, descriptor, read, value: undefined });
  if (
    options?.requireContents !== true &&
    (options?.hasCurrentMtimeProof === true ||
      (before !== undefined && before === record.configStamp))
  ) {
    return {
      get version() {
        return record.version;
      },
      binding: pathBindingHash(path, analysisHash),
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

function synchronousReplayReader(
  descriptor: Exclude<ReplayRecord['descriptor'], { kind: 'glob' }>,
  requiresConfigContents: boolean,
): () => unknown {
  // Receipts retain the reader after the validation round ends.
  return () =>
    requiresConfigContents && descriptor.kind === 'file'
      ? ts.sys.fileExists(descriptor.path)
      : replaySynchronousDiscoveryRead(descriptor);
}

type ProbeKind = 'file' | 'directory' | 'typescript-content' | 'file-binding';

function readProbe(this: RestoredProbe): unknown {
  return replaySynchronousDiscoveryRead(this.descriptor);
}

function isCompilerFile(this: RestoredProbe): boolean {
  return ts.sys.fileExists === defaultTypeScriptFileExists
    ? (readReplayStat(this.path)?.isFile() ?? false)
    : ts.sys.fileExists(this.path);
}

class RestoredProbe implements Observation, AnalysisRead {
  static owns(input: object): input is RestoredProbe {
    return #version in input;
  }
  readonly #version: string;
  readonly descriptor: { kind: ProbeKind; path: string };
  readonly key: string;
  readonly path: string;
  readonly value: unknown;
  readonly configStamp?: string;
  readonly binding: string;
  readonly read: () => unknown;
  constructor(
    { key, path }: ReplayRecord,
    kind: ProbeKind,
    isStrict: boolean,
    generation?: AnalysisInputs,
  ) {
    const physical =
      generation &&
      resolutionObservations
        .get(generation)
        ?.get(JSON.stringify(['physical', kind, path]));
    this.key = key;
    this.path = physical?.input.path === path ? physical.input.path : path;
    this.descriptor = Object.freeze({ kind, path: this.path });
    this.read = isStrict && kind === 'file' ? isCompilerFile : readProbe;
    if (
      kind === 'typescript-content' &&
      ts.sys.readFile === defaultTypeScriptReadFile
    ) {
      const before = configFileStamp(this.path);
      const stamped = readStampedConfig(this.path, () => this.read(), before);
      this.value = stamped.value;
      if (stamped.configStamp !== undefined)
        this.configStamp = stamped.configStamp;
    } else {
      this.value = this.read();
    }
    const binding = pathBindingHash(this.path, analysisHash);
    this.binding = physical?.binding === binding ? physical.binding : binding;
    this.#version = analysisHash(this.value);
    if (kind === 'file-binding') Object.freeze(this.value);
    Object.freeze(this);
  }

  get version(): string {
    return this.#version;
  }

  get input(): AnalysisRead {
    return this;
  }
}

interface ReplayRecordIdentity {
  path: string;
  signature: string;
  id: number;
}

type ReplayKey = number | string;

function canonicalRecordKey(
  key: string,
  path: string,
  descriptor: AnalysisRead['descriptor'],
): string | undefined {
  if (
    descriptor === undefined ||
    !('path' in descriptor) ||
    descriptor.path !== path ||
    workflowMode() !== 'active'
  )
    return undefined;
  const keys = Object.keys(descriptor);
  if (keys[0] !== 'kind' || keys[1] !== 'path') return undefined;
  if (
    keys.length === 3 &&
    keys[2] === 'reader' &&
    descriptor.kind === 'typescript-content' &&
    descriptor.reader === 'physical' &&
    key === physicalTypeScriptContentKey(path)
  )
    return key;
  if (keys.length !== 2) return undefined;
  return key.startsWith('["physical",')
    ? key === JSON.stringify(['physical', descriptor.kind, path])
      ? key
      : undefined
    : key === JSON.stringify([descriptor.kind, path])
      ? key
      : undefined;
}

function replaySignature(
  path: string,
  descriptor: AnalysisRead['descriptor'],
): string {
  const signature = JSON.stringify([null, null, descriptor]);
  if (workflowMode() !== 'active') return signature;
  const prefix = /^\[null,null,\{"kind":"([a-z-]+)","path":/u.exec(signature);
  return prefix !== null &&
    signature.slice(prefix[0].length) === `${JSON.stringify(path)}}]`
    ? prefix[1]!
    : signature;
}

function isPhysicalReceipt(
  input: AnalysisRead,
  receipt: { readonly version: string },
): receipt is Observation {
  return (
    workflowMode() === 'active' &&
    input.replayReader === undefined &&
    (isPhysicalProbe(input) ||
      resolutionProbes.has(receipt) ||
      RestoredProbe.owns(receipt)) &&
    'input' in receipt &&
    receipt.input === input &&
    'binding' in receipt
  );
}

function replayCurrentObservation(
  input: AnalysisRead,
  value: unknown,
  priorVersion?: string,
): Observation {
  const prior =
    typeof value === 'string'
      ? Object.getOwnPropertyDescriptor(input, 'value')?.value
      : undefined;
  if (
    typeof prior === 'string' &&
    prior === value &&
    priorVersion !== undefined &&
    input.descriptor?.kind !== 'glob'
  ) {
    const binding = input.virtual
      ? 'virtual'
      : input.descriptor?.kind === 'staged-realpath'
        ? analysisHash(pathLinkBindings(input.path))
        : pathBindingHash(input.path, analysisHash);
    return {
      version: priorVersion,
      binding,
      input: {
        ...input,
        configStamp: undefined,
        value: prior,
      },
    };
  }
  return observation({
    ...input,
    configStamp: undefined,
    value: typeof prior === 'string' && prior === value ? prior : value,
  });
}

type SettledObservation =
  | { readonly ok: true; readonly value: Observation }
  | { readonly ok: false; readonly error: unknown };

async function settleObservation(
  pending: Promise<Observation>,
): Promise<SettledObservation> {
  try {
    return { ok: true, value: await pending };
  } catch (error) {
    return { ok: false, error };
  }
}

function unwrapObservation(settled: SettledObservation): Observation {
  if (!settled.ok) throw settled.error;
  return settled.value;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<T>).then === 'function'
  );
}

// Count physical observations by reader and lexical path, not system calls.
// Distinct receipt keys can request the same reading without being interchangeable.
class ReplayReadProfile {
  readonly #paths = new Map<string, Set<string>>();
  readonly #observations = new WeakSet<Observation>();
  unique = 0;
  duplicate = 0;
  reused = 0;

  record(prior: Observation, current?: Observation): void {
    const { descriptor, path, virtual, replayReader } = prior.input;
    if (
      virtual ||
      replayReader !== undefined ||
      !descriptor ||
      !('path' in descriptor) ||
      descriptor.path !== path
    )
      return;
    if (current === undefined || this.#observations.has(current)) {
      this.reused++;
      return;
    }
    this.#observations.add(current);
    const reader =
      descriptor.kind === 'typescript-content' &&
      descriptor.reader === 'physical'
        ? 'physical-typescript-content'
        : descriptor.kind;
    let paths = this.#paths.get(reader);
    if (!paths) {
      paths = new Set();
      this.#paths.set(reader, paths);
    }
    if (paths.has(path)) this.duplicate++;
    else {
      paths.add(path);
      this.unique++;
    }
  }
}

type InputReadObserver = (file: string, canShareLstat: boolean) => void;
const inputReadObservers = new WeakMap<EpochInputReplay, InputReadObserver>();

/**
One read-only validation round; never retain across mutation or launch.
*/
export class EpochInputReplay {
  #digests?: Map<string, { stamp: string; digest: string }>;
  readonly #reads = new Map<ReplayKey, Promise<Observation>>();
  readonly #observed = new Map<ReplayKey, Observation>();
  readonly #strictFiles = new Map<ReplayKey, Observation>();
  readonly #sources = new Map<ReplayKey, Observation>();
  readonly #stableObservations = new Set<Observation>();
  readonly #stableEpochs = new Map<EpochInputs, number>();
  readonly #recordKeys = new Map<
    string,
    ReplayRecordIdentity | ReplayRecordIdentity[]
  >();
  readonly #inputKeys = new WeakMap<AnalysisRead, ReplayKey>();
  readonly #readerIds = new Map<object, number>();
  readonly #bindings = new PathBindingReplay({
    reuseLeafBindings: true,
    reuseAbsentListings: true,
  });
  readonly #directories = new DirectoryChildrenReplay();
  readonly #strictConfigContents: boolean;
  readonly #physicalInputs?: AnalysisInputs;
  #nextRecordId = 0;
  readonly readProfile?: ReplayReadProfile;

  constructor(options?: {
    strictConfigContents?: boolean;
    physicalInputs?: AnalysisInputs;
    profileReads?: boolean;
  }) {
    if (options?.profileReads) this.readProfile = new ReplayReadProfile();
    this.#strictConfigContents = options?.strictConfigContents ?? false;
    this.#physicalInputs = options?.physicalInputs;
  }

  #recordKey({
    key,
    path,
    descriptor,
  }: Pick<AnalysisRead, 'key' | 'path' | 'descriptor'>): ReplayKey {
    const canonical = canonicalRecordKey(key, path, descriptor);
    if (canonical !== undefined) return canonical;
    // Preserve the descriptor's original position in the serialized tuple.
    const signature = replaySignature(path, descriptor);
    if (
      !signature.startsWith('[') &&
      (key === JSON.stringify([signature, path]) ||
        key === JSON.stringify(['physical', signature, path]))
    )
      return key;
    const group = this.#recordKeys.get(key);
    const variants =
      group === undefined ? [] : Array.isArray(group) ? group : [group];
    for (const variant of variants)
      if (variant.path === path && variant.signature === signature)
        return variant.id;
    const variant = { path, signature, id: this.#nextRecordId++ };
    if (group === undefined) this.#recordKeys.set(key, variant);
    else if (Array.isArray(group)) group.push(variant);
    else this.#recordKeys.set(key, [group, variant]);
    return variant.id;
  }

  #liveKey(input: AnalysisRead): ReplayKey {
    // These owned, frozen inputs already have the exact #recordKey spelling.
    if (hasCanonicalProbeKey(input) || RestoredProbe.owns(input))
      return input.key;
    let key = this.#inputKeys.get(input);
    if (key === undefined) {
      const frozenKey =
        workflowMode() === 'active' &&
        Object.isFrozen(input) &&
        (input.descriptor === undefined || Object.isFrozen(input.descriptor))
          ? frozenCanonicalKeys.get(input)
          : undefined;
      if (frozenKey !== undefined && frozenKey !== null) {
        key = frozenKey;
      } else {
        key = this.#recordKey(input);
        if (
          frozenKey === undefined &&
          workflowMode() === 'active' &&
          Object.isFrozen(input) &&
          (input.descriptor === undefined || Object.isFrozen(input.descriptor))
        ) {
          frozenCanonicalKeys.set(input, typeof key === 'string' ? key : null);
        }
      }
      this.#inputKeys.set(input, key);
    }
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
    key: ReplayKey,
    input: AnalysisRead,
    pending: Promise<unknown>,
  ): Promise<Observation> {
    const resolved = await pending;
    const result = this.runBindings(() =>
      replayCurrentObservation(input, resolved),
    );
    this.#observed.set(key, result);
    return result;
  }

  #observationsFor(input: AnalysisRead): Map<ReplayKey, Observation> {
    return RestoredProbe.owns(input) && input.read === isCompilerFile
      ? this.#strictFiles
      : this.#observed;
  }

  isVerifiedStable(prior: Observation): boolean {
    return this.#stableObservations.has(prior);
  }

  markVerifiedStable(prior: Observation): void {
    this.#stableObservations.add(prior);
  }

  isStableEpoch(epoch: EpochInputs, revision: number): boolean {
    return this.#stableEpochs.get(epoch) === revision;
  }

  markStableEpoch(epoch: EpochInputs, revision: number): void {
    this.#stableEpochs.set(epoch, revision);
  }

  async observeBeforeInputRead(
    observe: InputReadObserver,
    validate: () => Promise<void>,
  ): Promise<void> {
    inputReadObservers.set(this, observe);
    try {
      await validate();
    } finally {
      inputReadObservers.delete(this);
    }
  }

  runBindings<T>(operation: () => T): T {
    return this.#directories.isActive() && this.#bindings.isActive()
      ? operation()
      : this.#directories.run(() => this.#bindings.run(operation));
  }

  source(
    record: Pick<AnalysisRead, 'path' | 'key' | 'descriptor'>,
    inputs?: AnalysisInputs,
    isBound = false,
  ): Observation | undefined {
    const { path, key, descriptor } = record;
    const isPhysicalTypeScript =
      descriptor?.kind === 'typescript-content' &&
      descriptor.reader === 'physical';
    if (
      inputs === undefined ||
      // The same replay already saw the physical miss. Let the ordinary
      // stamped reader verify its binding without looking for source text.
      (isPhysicalTypeScript && isBound && hasMissingReplayStat(path)) ||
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
    const observedKey = this.#recordKey(record);
    const existing = this.#sources.get(observedKey);
    if (existing !== undefined) return existing;
    if (descriptor.kind === 'source-digest') {
      const read = () => inputs.sourceDigest(path);
      const capture = () =>
        observation({ path, key, descriptor, read, value: read() });
      const result = isBound ? capture() : this.runBindings(capture);
      this.#sources.set(observedKey, result);
      return result;
    }
    const version = inputs.sourceTextVersion(path, descriptor.kind);
    if (version === undefined) return undefined;
    const binding = isBound
      ? pathBindingHash(path, analysisHash)
      : this.runBindings(() => pathBindingHash(path, analysisHash));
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
    const observations = this.#observationsFor(input);
    const previous = observations.get(key);
    if (previous !== undefined) {
      if (
        !hasSameConfigStamp(previous.input, input) &&
        previous.version !== analysisHash(observedValue(input))
      )
        throw new AnalysisInputDriftError(input.path);
      return previous;
    }
    const current = this.runBindings(() => observation(input));
    observations.set(key, current);
    return current;
  }

  readDirect(
    input: AnalysisRead,
    receipt: { readonly version: string },
    currentConfigs?: ReadonlySet<string>,
    isBound = false,
  ): Observation | Promise<Observation> {
    const { descriptor, key: inputKey, path, configStamp } = input;
    if (canStampRead(descriptor)) {
      if (input.replayReader === undefined) {
        const cached = this.#observed.get(this.#liveKey(input));
        if (cached !== undefined) return cached;
      }
      const record = {
        key: inputKey,
        path,
        descriptor,
        configStamp,
        get version() {
          return receipt.version;
        },
      };
      return this.readSynchronous(record, currentConfigs, isBound)!;
    }
    const key = this.#liveKey(input);
    const observations = this.#observationsFor(input);
    const observed = observations.get(key);
    if (observed !== undefined) return observed;
    const pending =
      observations === this.#observed ? this.#reads.get(key) : undefined;
    if (pending !== undefined) return pending;
    if (
      configStamp !== undefined &&
      !this.#strictConfigContents &&
      !input.virtual &&
      input.replayReader === undefined &&
      (descriptor === undefined ||
        (descriptor.kind === 'content' && descriptor.path === path) ||
        (descriptor.kind === 'typescript-content' &&
          descriptor.path === path &&
          ts.sys.readFile === defaultTypeScriptReadFile))
    ) {
      const currentStamp = configFileStamp(path);
      if (currentStamp !== undefined && currentStamp === configStamp) {
        const binding = isBound
          ? pathBindingHash(path, analysisHash)
          : this.runBindings(() => pathBindingHash(path, analysisHash));
        const stamped: Observation = {
          get version() {
            return receipt.version;
          },
          binding,
          input: {
            ...input,
            configStamp: currentStamp,
            get value() {
              const value = input.read();
              if (analysisHash(value) !== receipt.version)
                throw new AnalysisInputDriftError(path);
              return value;
            },
          },
        };
        observations.set(key, stamped);
        return stamped;
      }
    }
    const raw = isBound ? input.read() : this.runBindings(() => input.read());
    if (isPromiseLike(raw)) {
      const promise = this.#finishAsyncRead(key, input, raw);
      this.#reads.set(key, promise);
      return promise;
    }
    const priorVersion = isBound ? receipt.version : undefined;
    let result: Observation;
    if (
      isBound &&
      typeof raw === 'boolean' &&
      (hasCanonicalProbeKey(input) || RestoredProbe.owns(input)) &&
      (descriptor?.kind === 'file' || descriptor?.kind === 'directory')
    ) {
      const binding = pathBindingHash(path, analysisHash);
      const version = analysisHash(raw);
      result =
        isPhysicalReceipt(input, receipt) &&
        receipt.binding === binding &&
        receipt.version === version &&
        input.value === raw
          ? receipt
          : {
              binding,
              version,
              input: { ...input, configStamp: undefined, value: raw },
            };
    } else {
      const current = isBound
        ? replayCurrentObservation(input, raw, priorVersion)
        : this.runBindings(() =>
            replayCurrentObservation(input, raw, receipt.version),
          );
      result =
        isPhysicalReceipt(input, receipt) &&
        receipt.binding === current.binding &&
        receipt.version === current.version &&
        input.value === current.input.value
          ? receipt
          : current;
    }
    observations.set(key, result);
    return result;
  }

  read(
    input: AnalysisRead,
    receipt: { readonly version: string },
    currentConfigs?: ReadonlySet<string>,
    isBound = false,
  ): Promise<Observation> {
    const result = this.readDirect(input, receipt, currentConfigs, isBound);
    return isPromiseLike(result) ? result : Promise.resolve(result);
  }

  readSynchronous(
    record: ReplayRecord,
    currentConfigs?: ReadonlySet<string>,
    isBound = false,
  ): Observation | undefined {
    const descriptor = record.descriptor;
    if (descriptor.kind === 'glob') return undefined;
    const key = this.#recordKey(record);
    const { kind } = descriptor;
    const observations =
      typeof key === 'string' && kind === 'file' && this.#strictConfigContents
        ? this.#strictFiles
        : this.#observed;
    const previous = observations.get(key);
    if (previous !== undefined) return previous;
    if (
      typeof key === 'string' &&
      (kind === 'file' ||
        kind === 'directory' ||
        kind === 'file-binding' ||
        (kind === 'typescript-content' && descriptor.reader === undefined))
    ) {
      if (
        kind === 'typescript-content' &&
        !this.#strictConfigContents &&
        record.configStamp !== undefined &&
        descriptor.path === record.path &&
        ts.sys.readFile === defaultTypeScriptReadFile
      ) {
        const read = synchronousReplayReader(descriptor, false);
        const readCurrent = (): Observation => {
          const before = configFileStamp(record.path);
          if (before !== undefined && before === record.configStamp) {
            return {
              get version() {
                return record.version;
              },
              binding: pathBindingHash(record.path, analysisHash),
              input: {
                path: record.path,
                key: record.key,
                descriptor,
                configStamp: before,
                read,
                get value() {
                  const value = read();
                  if (analysisHash(value) !== record.version)
                    throw new AnalysisInputDriftError(record.path);
                  return value;
                },
              },
            };
          }
          return new RestoredProbe(
            record,
            kind,
            this.#strictConfigContents,
            this.#physicalInputs,
          );
        };
        const current = isBound ? readCurrent() : this.runBindings(readCurrent);
        observations.set(key, current);
        return current;
      }
      const createProbe = () =>
        new RestoredProbe(
          record,
          kind,
          this.#strictConfigContents,
          this.#physicalInputs,
        );
      const probe = isBound ? createProbe() : this.runBindings(createProbe);
      observations.set(key, probe);
      return probe;
    }
    const read = synchronousReplayReader(
      descriptor,
      this.#strictConfigContents,
    );
    const readCurrent = () =>
      canStampRead(descriptor) && descriptor.path === record.path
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
          });
    const current = isBound ? readCurrent() : this.runBindings(readCurrent);
    if (
      this.#strictConfigContents &&
      descriptor.kind === 'file-digest' &&
      descriptor.path === record.path &&
      current.input.configStamp !== undefined &&
      typeof current.input.value === 'string'
    ) {
      this.#digests ??= new Map();
      this.#digests.set(record.path, {
        stamp: current.input.configStamp,
        digest: current.input.value,
      });
    }
    this.#observed.set(key, current);
    return current;
  }

  // A strict replay already hashed the bytes. After the worker queue yields,
  // check the live target outside the replay's stat table and bind the read
  // independently for every subscriber of the current observation.
  observeVerifiedDigest(path: string): string | undefined {
    const verified = this.#digests?.get(path);
    if (verified === undefined || liveConfigFileStamp(path) !== verified.stamp)
      return undefined;
    const descriptor = { kind: 'file-digest' as const, path };
    observeAnalysisRead({
      key: JSON.stringify([descriptor.kind, path]),
      path,
      descriptor,
      configStamp: verified.stamp,
      value: verified.digest,
      read: synchronousReplayReader(descriptor, true),
    });
    return verified.digest;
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

interface OutputReadIndex {
  stagedOnly?: Set<string>;
  paths: Set<string>;
  descendantDirs: Set<string>;
  membershipInputs: Map<string, AnalysisRead>;
}

function indexOutputRead(index: OutputReadIndex, input: AnalysisRead): void {
  // A staged value can share its path with a real read in another view.
  // Once a real read was observed, appending an overlay cannot hide it.
  if (input.virtual && input.stagedFile) {
    if (!index.paths.has(input.path))
      (index.stagedOnly ??= new Set()).add(input.path);
  } else index.stagedOnly?.delete(input.path);
  index.paths.add(input.path);
  if (input.membership !== undefined) {
    index.membershipInputs.set(input.key, input);
  } else if (isDescendantDirectoryRead(input)) {
    index.descendantDirs.add(input.path.replace(/\/$/u, ''));
  }
}

function hasDifferentOutputIndexShape(
  before: AnalysisRead,
  after: AnalysisRead,
): boolean {
  return (
    before.path !== after.path ||
    (before.virtual && before.stagedFile) !==
      (after.virtual && after.stagedFile) ||
    (before.membership === undefined) !== (after.membership === undefined) ||
    isDescendantDirectoryRead(before) !== isDescendantDirectoryRead(after)
  );
}

interface ReceiptSequence {
  readonly length: number;
  values(): Iterable<Observation>;
}

// Count checks where the replay actually answers them. In particular, a
// failed read can leave a suffix unvisited, even for compacted receipts.
function observeValidation(replay: EpochInputReplay) {
  const counts = {
    visited: 0,
    hits: 0,
    isVerifiedStable(prior: Observation): boolean {
      counts.visited++;
      const isStable = replay.isVerifiedStable(prior);
      if (isStable) counts.hits++;
      return isStable;
    },
  };
  return counts;
}

// Count distinct file observations so failed resolution candidates do not
// trigger large directory scans. Replay still checks each entry and binding.
function* observedFiles(reads: Iterable<Observation>): Iterable<string> {
  const paths = new Set<string>();
  for (const { input } of reads) {
    if (
      input.virtual ||
      (input.configStamp === undefined &&
        input.descriptor?.kind !== 'file-binding') ||
      paths.has(input.path)
    )
      continue;
    paths.add(input.path);
    yield input.path;
  }
}

const receiptBlocks = new WeakMap<Observation, WeakRef<Observation[]>>();
const blockLength = 64;

function collectBlocks(rows: readonly Observation[]): Observation[][] {
  const blocks: Observation[][] = [];
  let start = 0;
  let offset = 0;
  while (offset < rows.length) {
    const previous = receiptBlocks.get(rows[offset]!)?.deref();
    const position = offset;
    if (previous?.every((value, index) => value === rows[position + index])) {
      if (offset > start) blocks.push(rows.slice(start, offset));
      blocks.push(previous);
      offset += previous.length;
      start = offset;
    } else if (++offset - start === blockLength) {
      const block = rows.slice(start, offset);
      blocks.push(block);
      receiptBlocks.set(rows[start]!, new WeakRef(block));
      start = offset;
    }
  }
  if (start < offset) blocks.push(rows.slice(start));
  return blocks;
}

function receiptSequence(rows: Observation[]): ReceiptSequence {
  if (rows.length < blockLength || workflowMode() !== 'active') return rows;
  const blocks = collectBlocks(rows);
  return {
    length: rows.length,
    *values() {
      for (const block of blocks) yield* block;
    },
  };
}

/**
Discovery and runtime observations protect this epoch independently of native reuse.
*/
export class EpochInputs {
  static managedOutputs(
    paths: ReadonlySet<string>,
  ): ReadonlyMap<string, EpochInputs> {
    // Share path bindings only during synchronous capture of one completed
    // write batch. Each output keeps its own content and validation scope.
    const bindings = new PathBindingReplay({ reuseLeafBindings: true });
    const outputs = new Map<string, EpochInputs>();
    for (const path of paths)
      outputs.set(path, EpochInputs.#managedOutput(path, bindings));
    return outputs;
  }
  static #managedOutput(
    path: string,
    bindings: PathBindingReplay,
  ): EpochInputs {
    const receipts = new EpochInputs();
    const read = () => ts.sys.readFile(path);
    receipts.#runWithBindings(bindings, () =>
      readAnalysisInput(path, read, 'typescript-content'),
    );
    if (workflowMode() === 'active') {
      for (const receipt of receipts.#reads.values()) {
        if (receipt.input.read === read)
          receipts.#setRead(receipt.input.key, {
            ...receipt,
            input: { ...receipt.input, value: undefined },
          });
      }
    }
    return receipts;
  }
  #reads: Map<string, Observation> | ReceiptSequence = new Map();
  #revision = 0;
  #publishedBatches?: WeakMap<EpochInputs, number>;
  #outputIndex?: OutputReadIndex;
  readonly #owner = currentBatchObservation();
  readonly #physicalInputs?: AnalysisInputs;
  constructor(inputs?: AnalysisInputs) {
    this.#physicalInputs = inputs;
  }
  #indexedReads(): Map<string, Observation> {
    if (!(this.#reads instanceof Map)) {
      const index = new Map<string, Observation>();
      for (const value of this.#reads.values())
        index.set(value.input.key, value);
      this.#reads = index;
    }
    return this.#reads;
  }
  #setRead(key: string, next: Observation): void {
    this.#indexedReads().set(key, next);
    this.#revision += 1;
    if (this.#outputIndex !== undefined)
      indexOutputRead(this.#outputIndex, next.input);
  }
  #outputIndexForReads(shouldRetain = true): OutputReadIndex {
    if (this.#outputIndex !== undefined) return this.#outputIndex;
    const index: OutputReadIndex = {
      paths: new Set(),
      descendantDirs: new Set(),
      membershipInputs: new Map(),
    };
    for (const { input } of this.#reads.values()) indexOutputRead(index, input);
    if (shouldRetain) this.#outputIndex = index;
    return index;
  }
  #isFileAffected(file: string, index: OutputReadIndex): boolean {
    if (index.paths.has(file)) return true;
    if (
      index.descendantDirs.size > 0 &&
      hasDescendantDirectoryMatch(index.descendantDirs, file)
    )
      return true;
    for (const input of index.membershipInputs.values()) {
      if (input.membership!.mayChangeWith(file)) return true;
    }
    return false;
  }
  #observe(input: AnalysisRead): void {
    this.#recordObservation(observation(input));
  }
  #recordObservation(next: Observation): void {
    const { input } = next;
    const previous = this.#indexedReads().get(input.key);
    if (previous === next) return;
    if (!isSameObservation(previous, next))
      throw new AnalysisInputDriftError(input.path);
    if (
      previous !== undefined &&
      RestoredProbe.owns(previous) &&
      RestoredProbe.owns(next) &&
      previous.read === next.read &&
      previous.value === next.value
    )
      return;
    // Preserve earlier paths and membership insertion order across overwrites.
    if (
      previous !== undefined &&
      this.#outputIndex === undefined &&
      hasDifferentOutputIndexShape(previous.input, input)
    )
      this.#outputIndexForReads();
    const current = shareNativePhysicalProbe(next, this.#physicalInputs);
    this.#setRead(input.key, shareCompilerText(current, this.#physicalInputs));
  }
  #validateSynchronousRecord(
    record: DiscoveryRecord,
    replay: EpochInputReplay,
    currentConfigs?: ReadonlySet<string>,
    isBound = false,
  ): boolean {
    const next =
      replay.source(record, this.#physicalInputs, isBound) ??
      replay.readSynchronous(record, currentConfigs, isBound);
    if (next === undefined || !isSameVersion(record, next)) return false;
    this.#recordObservation(next);
    return true;
  }
  #acceptPublishedBatch(source: object, emitToSelf: () => void): void {
    if (source instanceof EpochInputs) {
      this.append(source);
      return;
    }
    emitToSelf();
  }
  #runWithBindings<T>(bindings: PathBindingReplay, operation: () => T): T {
    return new DirectoryChildrenReplay().run(() =>
      bindings.run(() =>
        withAnalysisReads(
          (input) => this.#observe(input),
          operation,
          (source, emitToSelf) =>
            this.#acceptPublishedBatch(source, emitToSelf),
        ),
      ),
    );
  }
  // Keep live aliases within one run, but never append new compiler reads
  // to a committed input set when restoring a context into a draft.
  forCurrentBatch(): EpochInputs {
    const current = currentBatchObservation();
    if (!current || this.#owner === current) return this;
    const copy = new EpochInputs(this.#physicalInputs);
    copy.append(this);
    return copy;
  }
  bind(input: AnalysisRead, replay: EpochInputReplay): void {
    this.#recordObservation(replay.observe(input));
  }
  bindStructural(
    record: {
      key: string;
      path: string;
      descriptor: { kind: 'directory' | 'directories'; path: string };
      version: string;
    },
    replay: EpochInputReplay,
  ): void {
    const next = replay.readSynchronous(record);
    if (next === undefined || next.version !== record.version)
      throw new AnalysisInputDriftError(record.path);
    this.#recordObservation(next);
  }
  // These reads have a fixed physical reader. Each scope captures its own
  // binding before it can share an observation from the same analysis.
  bindResolution(input: AnalysisRead, generation: AnalysisInputs): void {
    const current = captureObservation(input);
    let observations = resolutionObservations.get(generation);
    if (observations === undefined) {
      observations = new Map();
      resolutionObservations.set(generation, observations);
    }
    const previous = observations.get(input.key);
    if (previous !== undefined && isSameVersion(previous, current)) {
      this.#recordObservation(previous);
      return;
    }
    this.#recordObservation(current);
    if (
      workflowMode() === 'active' &&
      input.replayReader === undefined &&
      (input.descriptor?.kind === 'file' ||
        input.descriptor?.kind === 'directory')
    )
      resolutionProbes.add(current);
    observations.set(input.key, current);
  }
  compact(): void {
    if (this.#reads instanceof Map)
      this.#reads = receiptSequence(this.#reads.values().toArray());
  }
  run<T>(operation: () => T): T {
    return this.#runWithBindings(
      new PathBindingReplay({ reuseLeafBindings: true }),
      operation,
    );
  }
  collect<T>(operation: () => T): T {
    return withAdditionalAnalysisReads(
      (input) => this.#observe(input),
      operation,
      (source, emitToSelf) => this.#acceptPublishedBatch(source, emitToSelf),
    );
  }
  // Attach a fully validated receipt to every enclosing analysis scope.
  publish(): void {
    if (!this.hasReads) return;
    publishAnalysisReadBatch(this, (observer) => {
      for (const value of this.#reads.values()) {
        dispatchAnalysisReadTo(observer, value.input, {
          derive: captureObservation,
          value,
        });
      }
    });
  }
  configText(path: string): string | undefined {
    const key = JSON.stringify(['config-text', path]);
    const value = this.#indexedReads().get(key)?.input.value;
    return typeof value === 'string' ? value : undefined;
  }
  select(paths: ReadonlySet<string>): EpochInputs {
    const selected = new EpochInputs(this.#physicalInputs);
    for (const value of this.#reads.values()) {
      const { input } = value;
      if (paths.size > 0 && typeof input.workspaceTopology === 'function') {
        // Retain the original proof. Never share a narrower execution
        // reader with a different target or a full publication replay.
        const read = input.workspaceTopology(paths);
        selected.#setRead(input.key, {
          ...value,
          input: { ...input, read, replayReader: read },
        });
      } else if (input.workspaceTopology || paths.has(input.path))
        selected.#setRead(input.key, value);
    }
    return selected;
  }
  selectRecords(records: readonly DiscoveryRecord[]): EpochInputs | undefined {
    const selected = new EpochInputs(this.#physicalInputs);
    const reads = this.#indexedReads();
    const identity =
      workflowMode() === 'active' ? JSON.stringify : analysisHash;
    for (const record of records) {
      const value = reads.get(record.key);
      if (
        value === undefined ||
        value.input.path !== record.path ||
        identity(value.input.descriptor) !== identity(record.descriptor) ||
        !isSameVersion(record, value)
      )
        return undefined;
      selected.#setRead(record.key, value);
    }
    return selected;
  }
  append(inputs: EpochInputs): void {
    if (
      inputs === this ||
      !inputs.hasReads ||
      this.#publishedBatches?.get(inputs) === inputs.#revision
    )
      return;
    for (const value of inputs.#reads.values()) this.#recordObservation(value);
    this.#publishedBatches ??= new WeakMap();
    this.#publishedBatches.set(inputs, inputs.#revision);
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
  // A positive binding describes a regular path and its physical identity.
  // Do not relax a second read that also depends on bytes, metadata or a
  // different interpretation of that path.
  bindingOnlyFiles(): ReadonlyMap<string, string> {
    const eligible = new Map<string, string>();
    const other = new Set<string>();
    for (const { input } of this.#reads.values()) {
      if (input.virtual) continue;
      if (input.descriptor?.kind !== 'file-binding') {
        other.add(input.path);
        continue;
      }
      const receipt = input.value;
      if (
        receipt !== null &&
        typeof receipt === 'object' &&
        'state' in receipt &&
        receipt.state === 'verified' &&
        'canonicalPath' in receipt &&
        receipt.canonicalPath === input.path &&
        'canonicalId' in receipt &&
        typeof receipt.canonicalId === 'string'
      )
        eligible.set(input.path, receipt.canonicalId);
      else other.add(input.path);
    }
    for (const file of other) eligible.delete(file);
    return eligible;
  }
  *contentPaths(): Iterable<string> {
    for (const { input } of this.#reads.values()) {
      if (input.virtual || input.pathOnly) continue;
      switch (input.descriptor?.kind) {
        case 'content':
        case 'typescript-content':
        case 'config-text':
        case 'source-digest':
        case 'file-digest':
        case 'file-size':
        case undefined: {
          yield input.path;
        }
      }
    }
  }
  get revision(): number {
    return this.#revision;
  }
  get hasReads(): boolean {
    return (
      (this.#reads instanceof Map ? this.#reads.size : this.#reads.length) > 0
    );
  }
  get stagedOnlyPaths(): ReadonlySet<string> | undefined {
    return this.#outputIndexForReads().stagedOnly;
  }
  get paths(): ReadonlySet<string> {
    return this.#outputIndexForReads().paths;
  }
  appendPathsTo(target: Set<string>): void {
    const index = this.#outputIndex;
    if (index !== undefined) {
      for (const path of index.paths) target.add(path);
      return;
    }
    for (const { input } of this.#reads.values()) target.add(input.path);
  }
  hasAffectedOutput(outputs: ReadonlySet<string>): boolean {
    if (outputs.size === 0) return false;
    const index = this.#outputIndexForReads(this.#reads instanceof Map);
    if (index.paths.size === 0) return false;
    for (const file of outputs) {
      if (this.#isFileAffected(file, index)) return true;
    }
    return false;
  }
  affectedOutputs(outputs: ReadonlySet<string>): Set<string> {
    const affected = new Set<string>();
    if (outputs.size === 0) return affected;
    const index = this.#outputIndexForReads(this.#reads instanceof Map);
    if (index.paths.size === 0) return affected;
    for (const file of outputs) {
      if (this.#isFileAffected(file, index)) affected.add(file);
    }
    return affected;
  }
  async assertStable(
    outputs?: ReadonlySet<string>,
    replay: EpochInputReplay = new EpochInputReplay(),
  ): Promise<void> {
    const trace = currentIncrementalTrace();
    const started = trace?.now();
    const revision = this.#revision;
    const isReused = replay.isStableEpoch(this, revision);
    if (isReused && !trace) return;
    const entries = trace
      ? this.#reads instanceof Map
        ? this.#reads.size
        : this.#reads.length
      : 0;
    const counts = trace && observeValidation(replay);
    const checks = counts ?? replay;
    let outcome: Extract<
      WorkTraceEvent,
      { kind: 'epoch-validation' }
    >['outcome'] = isReused ? 'reused' : 'failed';
    const validate = async () => {
      preparePhysicalPathBatch(observedFiles(this.#reads.values()));
      let hasManagedException = false;
      let pending:
        | (
            | { readonly prior: Observation; readonly next: Observation }
            | {
                readonly prior: Observation;
                readonly next: Promise<SettledObservation>;
                readonly isAsync: true;
              }
          )[]
        | undefined;
      const observe = inputReadObservers.get(replay);
      for (const prior of this.#reads.values()) {
        if (observe) {
          const { input } = prior;
          observe(
            input.path,
            !input.virtual &&
              input.replayReader === undefined &&
              (prior.sourceReceipt === true ||
                canStampPhysicalContent(input.descriptor) ||
                isPhysicalProbe(input) ||
                RestoredProbe.owns(input)),
          );
        }
        if (checks.isVerifiedStable(prior)) {
          replay.readProfile?.record(prior);
          continue;
        }
        const qualified = prior.sourceReceipt
          ? replay.source(prior.input, this.#physicalInputs, true)
          : undefined;
        const next =
          qualified ?? replay.readDirect(prior.input, prior, undefined, true);
        if (isPromiseLike(next)) {
          pending ??= [];
          pending.push({
            prior,
            next: settleObservation(next),
            isAsync: true,
          });
          continue;
        }
        if (pending === undefined) {
          replay.readProfile?.record(prior, next);
          if (isSameObservation(prior, next)) {
            replay.markVerifiedStable(prior);
          } else {
            requireStable(prior, next, outputs);
            hasManagedException = true;
          }
        } else pending.push({ prior, next });
      }
      if (pending !== undefined) {
        for (const entry of pending) {
          const current =
            'isAsync' in entry
              ? unwrapObservation(await entry.next)
              : entry.next;
          replay.readProfile?.record(entry.prior, current);
          if (isSameObservation(entry.prior, current)) {
            replay.markVerifiedStable(entry.prior);
          } else {
            requireStable(entry.prior, current, outputs);
            hasManagedException = true;
          }
        }
      }
      if (!hasManagedException && this.#revision === revision) {
        replay.markStableEpoch(this, revision);
      }
      outcome = hasManagedException ? 'managed' : 'stable';
    };
    try {
      if (!isReused) await replay.runBindings(validate);
    } finally {
      if (trace && counts)
        trace.emit({
          kind: 'epoch-validation',
          epoch: trace.workId(this),
          replay: trace.workId(replay),
          revision,
          entries,
          visited: counts.visited,
          hits: counts.hits,
          outcome,
          durationUs: trace.elapsed(started),
        });
    }
  }
  stagedFiles(): string[] {
    const files = new Set<string>();
    for (const { input } of this.#reads.values())
      if (input.stagedFile) files.add(input.path);
    return [...files].sort(compareCodeUnits);
  }
  snapshot(options?: {
    physicalOnly?: boolean;
    sharePhysicalRecords?: boolean;
    coveredBy?: EpochInputs;
  }): DiscoveryRecord[] | undefined {
    const covered = options?.coveredBy;
    const coveredReads = covered && covered.#indexedReads();
    const result: DiscoveryRecord[] = [];
    for (const receipt of this.#reads.values()) {
      const { input, version, binding } = receipt;
      // Only omit an identical observation recorded by the other subscriber.
      // A matching path or even a matching key is not sufficient.
      if (coveredReads?.get(input.key) === receipt) continue;
      if (options?.physicalOnly && input.virtual) continue;
      if (input.descriptor === undefined) return undefined;
      const isPhysical =
        options?.physicalOnly === true &&
        this.#physicalInputs !== undefined &&
        isPhysicalProbe(input);
      const isShared = isPhysical && options.sharePhysicalRecords === true;
      const previous = isShared ? physicalRecords.get(receipt) : undefined;
      if (previous !== undefined) {
        result.push(previous);
        continue;
      }
      const descriptor =
        isPhysical || RestoredProbe.owns(input)
          ? { ...input.descriptor }
          : input.descriptor;
      const record = {
        key: input.key,
        path: input.path,
        descriptor: isShared ? Object.freeze(descriptor) : descriptor,
        version,
        binding,
        ...(!input.virtual &&
          input.replayReader === undefined &&
          canStampSnapshotRead(input.descriptor) &&
          input.configStamp !== undefined && {
            configStamp: input.configStamp,
          }),
      };
      if (isShared) physicalRecords.set(receipt, Object.freeze(record));
      result.push(record);
    }
    return result;
  }
  refreshConfigStamps(records: DiscoveryRecord[]): DiscoveryRecord[] {
    let updated: DiscoveryRecord[] | undefined;
    const reads = this.#indexedReads();
    for (const [index, record] of records.entries()) {
      if (!canStampSnapshotRead(record.descriptor)) continue;
      const validated = reads.get(record.key);
      if (
        validated?.input.descriptor?.kind !== record.descriptor.kind ||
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
    return replay.runBindings(async () => {
      for (const record of records) {
        const read = () => replayDiscoveryRead(record.descriptor);
        const next =
          replay.source(record, this.#physicalInputs, true) ??
          (record.descriptor.kind === 'typescript-content'
            ? replay.readSynchronous(record, undefined, true)
            : undefined) ??
          (await replay.read(
            { ...record, value: undefined, read },
            record,
            currentConfigs,
            true,
          ));
        if (!isSameVersion(record, next)) return false;
        this.#recordObservation(next);
      }
      return true;
    });
  }
  validateSynchronous(
    records: readonly DiscoveryRecord[],
    replay: EpochInputReplay = new EpochInputReplay(),
    currentConfigs?: ReadonlySet<string>,
  ): boolean {
    return replay.runBindings(() => {
      preparePhysicalPathBatch(
        records
          .values()
          .filter(
            (record) =>
              record.configStamp !== undefined ||
              record.descriptor.kind === 'file-binding',
          )
          .map((record) => record.path),
      );
      return records.every((record) =>
        this.#validateSynchronousRecord(record, replay, currentConfigs, true),
      );
    });
  }
}
