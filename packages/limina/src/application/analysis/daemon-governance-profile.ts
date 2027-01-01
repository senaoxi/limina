import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import type {
  FactProduct,
  GovernanceCapabilityId,
} from '../../core/facts/subscription';
import type { RecordedDaemonCheckTelemetry } from '../../execution/run-recorder';
import type { IncrementalReport } from './incremental-trace';
import { ProfileInventory } from './observability-inventory';
import { intervalUnionUs } from './observability-summary';
import type { Interval } from './observability-types';

export const MAX_PROFILE_CAPTURED_ITEMS = 256;
export const MAX_FILE_PREPARATION_TOP_ITEMS = 5;

export interface BoundedList<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly omitted: number;
}

export interface SliceKeyDiff {
  readonly added: number;
  readonly removed: number;
  readonly modified: number;
  readonly retained: number;
  readonly total: number;
}

export interface LiveConfigParseSummary {
  readonly config: string;
  readonly role: 'project' | 'probe';
  readonly parses: number;
  readonly failed: number;
  readonly durationUs: number;
}

export interface AffectedSourceConfigSummary {
  readonly config: string;
  readonly action: 'full' | 'incremental' | 'removed' | 'unbatched-full';
  readonly reasons: readonly string[];
  readonly parseUs: number;
  readonly semanticUs: number;
  readonly totalUs: number;
}

export interface SharedSourceWorkSummary {
  readonly kind: 'source-checkpoint';
  readonly configs: BoundedList<string>;
  readonly durationUs: number;
  readonly reusedCount: number;
  readonly totalCount: number;
}

export interface ProofMembershipProfile {
  readonly durationUs: number;
  readonly updated: BoundedList<string>;
  readonly reusedCount: number;
  readonly removed: BoundedList<string>;
  readonly comparedFiles: number;
  readonly removedFiles: number;
}

export interface DaemonBatchChangesProfile {
  readonly bindMode?: 'cold' | 'warm' | 'prewarm' | 'incremental';
  readonly batchAnalysisRequested: boolean;
  readonly batchConsumed: boolean;
  readonly cacheEnabled: boolean;
  readonly forced: boolean;
  readonly reset: boolean;
  readonly deferredFailure?: 'workspace-validation' | 'batch-preparation';
  readonly priorBackground:
    | { readonly kind: 'none' }
    | {
        readonly kind: 'unobserved';
        readonly lastBatchFiles?: number;
        readonly lastBatchDurationMs?: number;
      }
    | {
        readonly kind: 'observed-in-trace';
        readonly batches: number;
        readonly overflow: boolean;
        readonly durationUs: number;
        readonly files: BoundedList<string>;
        readonly directories: BoundedList<string>;
      };
  readonly foreground: {
    readonly batchesRun: number;
    readonly isBaseline: boolean;
    readonly overflow: boolean;
    readonly contentOnly: boolean;
    readonly durationUs: number;
    readonly files: BoundedList<string>;
    readonly directories: BoundedList<string>;
  };
}

interface RegionChange {
  readonly file: string;
  readonly action: 'added' | 'removed' | 'reassigned';
}

export type ConfigEvidence =
  | {
      readonly config: string;
      readonly kind: 'trigger';
      readonly reason: string;
      readonly file: string;
    }
  | {
      readonly config: string;
      readonly kind: 'preparation';
      readonly file: string;
      readonly phase: 'runtime' | 'reference';
      readonly cached: boolean;
      readonly durationUs: number;
    };

export interface FilePreparationEntry {
  readonly file: string;
  readonly phase: 'runtime' | 'reference';
  readonly cached: boolean;
  readonly durationUs: number;
}

export interface ConfigFilePreparationSummary {
  readonly config: string;
  readonly total: number;
  readonly cached: number;
  readonly missed: number;
  readonly totalDurationUs: number;
  readonly topSlowest: readonly FilePreparationEntry[];
}

interface ConfigResolution {
  readonly config: string;
  readonly hit?: 'projection' | 'memory';
  readonly miss?: string;
  readonly reused?: 'snapshot' | 'project' | 'checkpoint' | 'membership';
}

export interface DaemonSourceConfigsProfile {
  readonly regions?: {
    readonly previousFiles?: number;
    readonly currentFiles: number;
    readonly previousConfigs?: number;
    readonly currentConfigs: number;
    readonly changes: BoundedList<RegionChange>;
  };
  readonly resolutions?: BoundedList<ConfigResolution>;
  readonly evidence?: BoundedList<ConfigEvidence>;
  readonly filePreparations?: BoundedList<ConfigFilePreparationSummary>;
  readonly liveParses: BoundedList<LiveConfigParseSummary>;
  readonly liveParseTotalUs: number;
  readonly projectionHits: number;
  readonly batchProjects: {
    readonly mode: 'batch' | 'unbatched' | 'reused-snapshot' | 'none';
    readonly reusedCount: number;
    readonly totalProjects: number;
    readonly affected: BoundedList<AffectedSourceConfigSummary>;
  };
  readonly sharedWork: readonly SharedSourceWorkSummary[];
  readonly proofMembership?: ProofMembershipProfile;
}

export interface GovernanceDataStructureSubSlice {
  readonly kind: string;
  readonly diff: SliceKeyDiff;
}

export interface GovernanceDataStructureProfile {
  readonly kind: string;
  readonly status:
    | 'reused'
    | 'initial'
    | 'unchanged'
    | 'updated'
    | 'rebuilt'
    | 'failed';
  readonly execution: 'reused' | 'computed' | 'failed';
  readonly durationUs: number;
  readonly sliceDiff?: SliceKeyDiff;
  readonly subSlices?: readonly GovernanceDataStructureSubSlice[];
  readonly directoryVersionAdvanced?: boolean;
  readonly sharedCheckpointUs?: number;
  readonly retiredMemos?: number;
  readonly knipSelection?: {
    readonly pending: number;
    readonly reused: number;
    readonly total: number;
    readonly durationUs: number;
  };
  readonly factCollection?: {
    readonly total: number;
    readonly affected: number;
    readonly adopted: number;
    readonly visited: number;
    readonly collected: number;
    readonly relocated: number;
    readonly reused: number;
    readonly validationUs: number;
    readonly collectionUs: number;
  };
  readonly failureReason?: 'proof-coverage-failed' | 'projection-failed';
}

export interface DaemonGovernanceProfile {
  readonly version: 1;
  readonly batch: DaemonBatchChangesProfile;
  readonly sourceConfigs: DaemonSourceConfigsProfile;
  readonly dataStructures: readonly GovernanceDataStructureProfile[];
}

export interface RpcAggregate {
  readonly calls: number;
  readonly bytes: number;
  readonly rpcWallUs: number;
  readonly serverWorkUs: number;
  readonly estimatedOverheadUs: number;
}

export interface ClientGovernanceReadProfile {
  readonly label: string;
  readonly kind: string;
  readonly rpc: RpcAggregate;
}

export interface ClientEvaluatedTargetDetail {
  readonly target: string;
  readonly durationUs: number;
  readonly dirtyFiles?: number;
  readonly hitFiles?: number;
}

export interface ClientGovernanceRuleProfile {
  readonly rule: string;
  readonly disabled?: boolean;
  readonly totalTargets: number;
  readonly daemonSkip: number;
  readonly localReuse: number;
  readonly evaluated: number;
  readonly failed: number;
  readonly requestCalls: number;
  readonly receiptCalls: number;
  readonly reusedClientPayload?: boolean;
  readonly hitFiles?: number;
  readonly dirtyFiles?: number;
  readonly fallbackReason?: string;
  readonly rpc: RpcAggregate;
  readonly clientEvalUs: number;
  readonly evaluatedTargets?: BoundedList<ClientEvaluatedTargetDetail>;
}

export interface ClientKnipPackageDetail {
  readonly directory: string;
  readonly outcome: 'executed' | 'failed' | 'local-reuse';
  readonly durationUs: number;
}

export interface ClientKnipGovernanceProfile {
  readonly enabled: boolean;
  readonly totalTargets: number;
  readonly reusedPackages: number;
  readonly executedPackages: number;
  readonly failedPackages: number;
  readonly rpc: RpcAggregate;
  readonly clientEvalUs: number;
  readonly executedDetails?: BoundedList<ClientKnipPackageDetail>;
}

export type GovernanceDomainName = 'graph' | 'source' | 'proof';

export interface ClientGovernanceDomainProfile {
  readonly domain: GovernanceDomainName;
  readonly taskId: 'graph:check' | 'source:check' | 'proof:check';
  readonly rpc: RpcAggregate;
  readonly clientEvalUs: number;
  readonly reads: readonly ClientGovernanceReadProfile[];
  readonly rules: readonly ClientGovernanceRuleProfile[];
  readonly knip?: ClientKnipGovernanceProfile;
  readonly localFallback?: {
    readonly reason: string;
    readonly durationUs?: number;
  };
}

export interface DaemonGovernanceReportView {
  readonly subscriptions: {
    readonly capabilities: readonly GovernanceCapabilityId[];
    readonly coreProducts: readonly FactProduct[];
    readonly byDomain: Partial<Record<GovernanceDomainName, readonly string[]>>;
  };
  readonly daemonProfileStatus:
    | 'not-daemon'
    | 'received'
    | 'missing'
    | 'fallback';
  readonly daemonProfile?: DaemonGovernanceProfile;
  readonly runTelemetry?: RecordedDaemonCheckTelemetry;
  readonly domains: readonly ClientGovernanceDomainProfile[];
  readonly fallback?: {
    readonly stage: string;
    readonly code: string;
    readonly startupPhase?: string;
  };
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function createBoundedList<T>(
  values: Iterable<T>,
  limit: number = MAX_PROFILE_CAPTURED_ITEMS,
): BoundedList<T> {
  const items: T[] = [];
  let total = 0;
  for (const value of values) {
    total += 1;
    if (items.length < limit) items.push(value);
  }
  return {
    items,
    total,
    omitted: total - items.length,
  };
}

export function createBoundedUniqueStrings(
  values: Iterable<string>,
  limit: number = MAX_PROFILE_CAPTURED_ITEMS,
): BoundedList<string> {
  const unique = new Set<string>();
  for (const value of values) unique.add(value);
  const sorted = unique.values().toArray().sort(compareStrings);
  const items = sorted.slice(0, limit);
  return {
    items,
    total: sorted.length,
    omitted: sorted.length - items.length,
  };
}

export function computeSliceKeyDiff(
  previous: ReadonlyMap<string, number>,
  current: ReadonlyMap<string, number>,
): SliceKeyDiff {
  let added = 0;
  let removed = 0;
  let modified = 0;
  let retained = 0;
  for (const [key, commitId] of current) {
    const prior = previous.get(key);
    if (prior === undefined) added += 1;
    else if (prior === commitId) retained += 1;
    else modified += 1;
  }
  for (const key of previous.keys()) {
    if (!current.has(key)) removed += 1;
  }
  return {
    added,
    removed,
    modified,
    retained,
    total: current.size,
  };
}

export function classifySliceStatus(
  diff: SliceKeyDiff,
  hasBaseline: boolean,
): 'initial' | 'unchanged' | 'updated' {
  if (!hasBaseline) return 'initial';
  return diff.added > 0 || diff.removed > 0 || diff.modified > 0
    ? 'updated'
    : 'unchanged';
}

interface MutableConfigParse {
  readonly config: string;
  readonly role: 'project' | 'probe';
  parses: number;
  failed: number;
  readonly intervals: Interval[];
}

interface MutableBatchProject {
  readonly config: string;
  action: 'full' | 'incremental' | 'removed' | 'unbatched-full';
  readonly reasons: Set<string>;
}

interface MutableFilePreparationSummary {
  readonly config: string;
  total: number;
  cached: number;
  missed: number;
  totalDurationUs: number;
  readonly topSlowest: FilePreparationEntry[];
}

function compareFilePreparations(
  left: FilePreparationEntry,
  right: FilePreparationEntry,
): number {
  return (
    right.durationUs - left.durationUs ||
    compareStrings(left.file, right.file) ||
    compareStrings(left.phase, right.phase)
  );
}

type Collector = ClientGovernanceCollector | DaemonGovernanceCollector;

export type GovernanceObserver<T extends Collector> = Omit<
  T,
  'path' | 'snapshot'
> & {
  readonly snapshot: T['snapshot'] | (() => undefined);
};

export function createGovernanceObserver<T extends Collector>(
  create: () => T,
): GovernanceObserver<T> | undefined {
  try {
    const collector = create();
    const state = { hasFailed: false };
    const names = Object.getOwnPropertyNames(Object.getPrototypeOf(collector));
    for (const name of names) {
      if (name === 'constructor' || name === 'path') continue;
      const method = Reflect.get(collector, name) as (
        ...parameters: unknown[]
      ) => unknown;
      Object.defineProperty(collector, name, {
        value(...parameters: unknown[]) {
          if (!state.hasFailed) {
            try {
              return method.apply(collector, parameters);
            } catch {
              state.hasFailed = true;
            }
          }
          return name === 'now' ? 0 : undefined;
        },
      });
    }
    return collector;
  } catch {
    return undefined;
  }
}

const daemonCollectorStore = new AsyncLocalStorage<
  GovernanceObserver<DaemonGovernanceCollector> | undefined
>();

export function currentDaemonGovernanceCollector():
  | GovernanceObserver<DaemonGovernanceCollector>
  | undefined {
  return daemonCollectorStore.getStore();
}

export function runWithDaemonGovernanceCollector<T>(
  collector: GovernanceObserver<DaemonGovernanceCollector> | undefined,
  operation: () => T,
): T {
  return !collector && !daemonCollectorStore.getStore()
    ? operation()
    : daemonCollectorStore.run(collector, operation);
}

const clientCollectorStore = new AsyncLocalStorage<
  GovernanceObserver<ClientGovernanceCollector> | undefined
>();

export function currentClientGovernanceCollector():
  | GovernanceObserver<ClientGovernanceCollector>
  | undefined {
  return clientCollectorStore.getStore();
}

export function runWithClientGovernanceCollector<T>(
  collector: GovernanceObserver<ClientGovernanceCollector> | undefined,
  operation: () => T,
): T {
  return !collector && !clientCollectorStore.getStore()
    ? operation()
    : clientCollectorStore.run(collector, operation);
}

export class DaemonGovernanceCollector {
  readonly #origin = performance.now();
  readonly #inventory = new ProfileInventory();
  #bindMode?: 'cold' | 'warm' | 'prewarm' | 'incremental';
  #batchAnalysisRequested = false;
  #batchConsumed = false;
  #cacheEnabled = true;
  #forced = false;
  #reset = false;
  #deferredFailure?: DaemonBatchChangesProfile['deferredFailure'];
  #priorBackground: DaemonBatchChangesProfile['priorBackground'] = {
    kind: 'none',
  };
  #fgBatchesRun = 0;
  #fgIsBaseline = false;
  #fgOverflow = false;
  #fgContentOnly = true;
  #fgDurationUs = 0;
  readonly #fgFiles = new Set<string>();
  readonly #fgDirectories = new Set<string>();

  readonly #liveParses = new Map<string, MutableConfigParse>();
  readonly #allParseIntervals: Interval[] = [];
  readonly #parseIntervalsByConfig = new Map<string, Interval[]>();
  readonly #semanticIntervalsByConfig = new Map<string, Interval[]>();
  #projectionHits = 0;
  readonly #resolutions = new Map<string, ConfigResolution>();
  readonly #configEvidence: ConfigEvidence[] = [];
  #evidenceCount = 0;
  readonly #filePreparations = new Map<string, MutableFilePreparationSummary>();
  #regions?: Omit<
    NonNullable<DaemonSourceConfigsProfile['regions']>,
    'changes'
  >;
  readonly #regionChanges: RegionChange[] = [];
  #regionChangeCount = 0;

  #projectMode: 'batch' | 'unbatched' | 'reused-snapshot' | 'none' = 'none';
  #projectReusedCount = 0;
  #projectTotalCount = 0;
  readonly #affectedProjects = new Map<string, MutableBatchProject>();
  readonly #sharedWork: SharedSourceWorkSummary[] = [];
  #proofMembership?: ProofMembershipProfile;

  readonly #sourceFacts = new Map<
    string,
    {
      action: 'collected' | 'adopted' | 'reused' | 'affected' | 'relocated';
      slice: 'added' | 'modified' | 'retained';
    }
  >();
  readonly #sourceVisits = new Set<string>();
  #sourceDurationUs = 0;
  #sourceValidationUs = 0;
  #sourceCollectionUs = 0;
  #checkpointUs?: number;
  #hasSourceRead = false;

  readonly #dataStructures = new Map<string, GovernanceDataStructureProfile>();

  constructor(rootDirectory: string) {
    this.#inventory.setRoot(rootDirectory);
  }

  #reuse(config: string, reused: ConfigResolution['reused']): void {
    this.#resolutions.set(config, {
      ...this.#resolutions.get(config),
      config,
      reused,
    });
  }

  #sourceFactSummary(): GovernanceDataStructureProfile {
    const total = this.#sourceFacts.size;
    const diff = { added: 0, removed: 0, modified: 0, retained: 0, total };
    const counts = {
      collected: 0,
      adopted: 0,
      reused: 0,
      affected: 0,
      relocated: 0,
    };
    for (const { action, slice } of this.#sourceFacts.values()) {
      diff[slice]++;
      counts[action]++;
      if (action === 'adopted') counts.reused++;
      else if (action === 'relocated') counts.affected++;
    }
    const wasComputed =
      this.#checkpointUs !== undefined ||
      counts.collected > 0 ||
      diff.added > 0 ||
      diff.modified > 0;
    return {
      kind: 'source-project-facts',
      status: wasComputed
        ? classifySliceStatus(
            diff,
            this.#checkpointUs !== undefined || diff.added !== total,
          )
        : 'reused',
      execution: wasComputed ? 'computed' : 'reused',
      durationUs: this.#sourceDurationUs,
      sharedCheckpointUs: this.#checkpointUs,
      sliceDiff: diff,
      factCollection: {
        ...counts,
        total,
        visited: this.#sourceVisits.size,
        validationUs: this.#sourceValidationUs,
        collectionUs: this.#sourceCollectionUs,
      },
    };
  }

  now(): number {
    return Math.max(0, Math.round((performance.now() - this.#origin) * 1000));
  }

  path(file: string): string {
    return this.#inventory.path(file);
  }

  recordBind(info: {
    readonly bindMode?: 'cold' | 'warm' | 'prewarm' | 'incremental';
    readonly batchAnalysisRequested: boolean;
    readonly batchConsumed: boolean;
    readonly cacheEnabled: boolean;
    readonly forced: boolean;
    readonly reset: boolean;
    readonly deferredFailure?: DaemonBatchChangesProfile['deferredFailure'];
    readonly totalProjects?: number;
    readonly snapshotConfigs?: Iterable<string>;
    readonly reusedProjects?: number;
  }): void {
    this.#bindMode = info.bindMode;
    this.#batchAnalysisRequested = info.batchAnalysisRequested;
    this.#batchConsumed = info.batchConsumed;
    this.#cacheEnabled = info.cacheEnabled;
    this.#forced = info.forced;
    this.#reset = info.reset;
    this.#deferredFailure = info.deferredFailure;
    if (
      this.#projectMode !== 'none' ||
      !info.batchConsumed ||
      info.reusedProjects === undefined ||
      info.reusedProjects <= 0 ||
      this.#fgBatchesRun !== 0
    ) {
      return;
    }
    this.#projectMode = 'reused-snapshot';
    const snapshotConfigs = info.snapshotConfigs ?? [];
    for (const config of snapshotConfigs)
      this.#reuse(this.path(config), 'snapshot');
    this.#projectReusedCount = info.reusedProjects;
    this.#projectTotalCount = info.totalProjects ?? info.reusedProjects;
  }

  recordReusedSnapshotProjects(projects: Iterable<string>): void {
    if (this.#projectMode !== 'none' && this.#projectMode !== 'reused-snapshot')
      return;
    const configs = new Set(projects);
    const totalProjects = configs.size;
    if (totalProjects === 0) return;
    for (const config of configs) this.#reuse(this.path(config), 'snapshot');
    this.#projectMode = 'reused-snapshot';
    this.#projectReusedCount = totalProjects;
    this.#projectTotalCount = totalProjects;
  }

  recordPriorBackground(
    history:
      | {
          readonly batches: number;
          readonly durationUs: number;
          readonly overflow: boolean;
          readonly files: ReadonlySet<string>;
          readonly directories: ReadonlySet<string>;
        }
      | undefined,
    last: { readonly files: number; readonly durationMs: number },
  ): void {
    this.#priorBackground = history
      ? {
          kind: 'observed-in-trace',
          batches: history.batches,
          durationUs: history.durationUs,
          overflow: history.overflow,
          files: createBoundedUniqueStrings(
            history.files.values().map((file) => this.path(file)),
          ),
          directories: createBoundedUniqueStrings(
            history.directories.values().map((file) => this.path(file)),
          ),
        }
      : {
          kind: 'unobserved',
          lastBatchFiles: last.files,
          lastBatchDurationMs: last.durationMs,
        };
  }

  recordForegroundBatch(info: {
    readonly isBaseline: boolean;
    readonly overflow: boolean;
    readonly contentOnly: boolean;
    readonly durationUs: number;
    readonly files: readonly string[];
    readonly directories?: readonly string[];
  }): void {
    this.#fgBatchesRun += 1;
    this.#fgIsBaseline ||= info.isBaseline;
    this.#fgOverflow ||= info.overflow;
    this.#fgContentOnly &&= info.contentOnly;
    this.#fgDurationUs += Math.max(0, Math.round(info.durationUs));
    for (const file of info.files) this.#fgFiles.add(this.path(file));
    const directories = info.directories ?? [];
    for (const directory of directories) {
      this.#fgDirectories.add(this.path(directory));
    }
  }

  recordConfigParse(
    configPath: string,
    role: 'project' | 'probe',
    outcome: 'parsed' | 'failed',
    interval: Interval,
  ): void {
    const safePath = this.path(configPath);
    const key = `${role}\0${safePath}`;
    let entry = this.#liveParses.get(key);
    if (entry === undefined) {
      entry = {
        config: safePath,
        role,
        parses: 0,
        failed: 0,
        intervals: [],
      };
      this.#liveParses.set(key, entry);
    }
    entry.parses += 1;
    if (outcome === 'failed') entry.failed += 1;
    entry.intervals.push(interval);
    this.#allParseIntervals.push(interval);
    if (role !== 'project') return;
    const list = this.#parseIntervalsByConfig.get(safePath) ?? [];
    list.push(interval);
    this.#parseIntervalsByConfig.set(safePath, list);
  }

  recordConfigHit(file: string, hit: 'memory' | 'projection'): void {
    if (hit === 'projection') this.#projectionHits += 1;
    const config = this.path(file);
    const previous = this.#resolutions.get(config);
    this.#resolutions.set(config, {
      ...previous,
      config,
      hit: previous?.hit ?? hit,
    });
  }

  recordConfigMiss(
    file: string,
    miss:
      | 'root-query-changed'
      | 'projection-input-changed'
      | 'projection-absent'
      | 'authority-unavailable',
  ): void {
    const config = this.path(file);
    this.#resolutions.set(config, {
      ...this.#resolutions.get(config),
      config,
      miss,
    });
  }

  recordRegionInventory(
    currentConfigs: number,
    currentFiles: number,
    previousConfigs?: number,
    previousFiles?: number,
  ): void {
    this.#regions = {
      currentConfigs,
      currentFiles,
      previousConfigs,
      previousFiles,
    };
    this.#regionChangeCount = 0;
    this.#regionChanges.length = 0;
  }

  recordRegionChange(file: string, action: RegionChange['action']): void {
    if (++this.#regionChangeCount <= MAX_PROFILE_CAPTURED_ITEMS)
      this.#regionChanges.push({ file: this.path(file), action });
  }

  recordConfigTrigger(config: string, reason: string, file: string): void {
    if (++this.#evidenceCount <= MAX_PROFILE_CAPTURED_ITEMS)
      this.#configEvidence.push({
        kind: 'trigger',
        config: this.path(config),
        reason,
        file: this.path(file),
      });
  }

  recordFilePreparation(
    config: string,
    file: string,
    isRuntime: boolean,
    isCached: boolean,
    startUs: number,
  ): void {
    const durationUs = Math.max(0, this.now() - startUs);
    const safeConfig = this.path(config);
    let summary = this.#filePreparations.get(safeConfig);
    if (summary === undefined) {
      summary = {
        config: safeConfig,
        total: 0,
        cached: 0,
        missed: 0,
        totalDurationUs: 0,
        topSlowest: [],
      };
      this.#filePreparations.set(safeConfig, summary);
    }
    summary.total += 1;
    if (isCached) summary.cached += 1;
    else summary.missed += 1;
    summary.totalDurationUs += durationUs;
    const { topSlowest } = summary;
    const tail = topSlowest.at(-1);
    if (
      tail !== undefined &&
      topSlowest.length >= MAX_FILE_PREPARATION_TOP_ITEMS &&
      durationUs < tail.durationUs
    ) {
      return;
    }
    const entry: FilePreparationEntry = {
      file: this.path(file),
      phase: isRuntime ? 'runtime' : 'reference',
      cached: isCached,
      durationUs,
    };
    if (
      tail !== undefined &&
      topSlowest.length >= MAX_FILE_PREPARATION_TOP_ITEMS &&
      compareFilePreparations(entry, tail) >= 0
    ) {
      return;
    }
    topSlowest.push(entry);
    topSlowest.sort(compareFilePreparations);
    if (topSlowest.length > MAX_FILE_PREPARATION_TOP_ITEMS) {
      topSlowest.length = MAX_FILE_PREPARATION_TOP_ITEMS;
    }
  }

  recordProjectSemanticInterval(configPath: string, interval: Interval): void {
    const safePath = this.path(configPath);
    const list = this.#semanticIntervalsByConfig.get(safePath) ?? [];
    list.push(interval);
    this.#semanticIntervalsByConfig.set(safePath, list);
    if (this.#projectMode === 'none') this.#projectMode = 'unbatched';
    if (
      this.#projectMode !== 'unbatched' ||
      this.#affectedProjects.has(safePath)
    ) {
      return;
    }
    const reason = this.#forced
      ? 'forced'
      : this.#cacheEnabled
        ? 'direct-prepare'
        : 'cache-disabled';
    this.#affectedProjects.set(safePath, {
      config: safePath,
      action: 'unbatched-full',
      reasons: new Set([reason]),
    });
  }

  recordProjectBatchPlan(
    configPath: string,
    action: 'full' | 'incremental' | 'reused' | 'removed',
    reasons: readonly string[],
  ): void {
    this.#projectMode = 'batch';
    if (action === 'reused') return;
    const safePath = this.path(configPath);
    let entry = this.#affectedProjects.get(safePath);
    if (entry === undefined) {
      entry = { config: safePath, action, reasons: new Set(reasons) };
      this.#affectedProjects.set(safePath, entry);
    } else {
      if (action === 'full' || action === 'removed') entry.action = action;
      for (const reason of reasons) entry.reasons.add(reason);
    }
  }

  recordProjectBatchFinish(
    actions: ReadonlyMap<string, 'full' | 'incremental' | 'reused' | 'removed'>,
  ): void {
    this.#projectMode = 'batch';
    let reused = 0;
    let total = 0;
    for (const [configPath, action] of actions) {
      const safePath = this.path(configPath);
      if (action !== 'removed') total += 1;
      if (action === 'reused') {
        this.#reuse(safePath, 'project');
        reused += 1;
        continue;
      }
      let entry = this.#affectedProjects.get(safePath);
      if (entry === undefined) {
        entry = { config: safePath, action, reasons: new Set() };
        this.#affectedProjects.set(safePath, entry);
      } else if (action === 'full' || action === 'removed') {
        entry.action = action;
      }
    }
    this.#projectReusedCount = reused;
    this.#projectTotalCount = total;
  }

  recordSharedSourceCheckpoint(info: {
    readonly allConfigs?: Iterable<string>;
    readonly changedFiles?: Iterable<string>;
    readonly ownersForFile?: (file: string) => ReadonlySet<string> | undefined;
    readonly affectedConfigs: Iterable<string>;
    readonly durationUs: number;
    readonly reusedCount: number;
    readonly totalCount: number;
  }): void {
    const affected = new Set(info.affectedConfigs);
    if (info.changedFiles && info.ownersForFile) {
      for (const file of info.changedFiles) {
        const owners = info.ownersForFile(file);
        if (!owners) continue;
        for (const owner of owners)
          if (affected.has(owner))
            this.recordConfigTrigger(owner, 'content', file);
      }
    }
    const allConfigs = info.allConfigs ?? [];
    for (const config of allConfigs) {
      if (!affected.has(config)) this.#reuse(this.path(config), 'checkpoint');
    }
    const safePaths = Array.from(affected, (config) => this.path(config));
    this.#sharedWork.push({
      kind: 'source-checkpoint',
      configs: createBoundedUniqueStrings(safePaths),
      durationUs: Math.max(0, Math.round(info.durationUs)),
      reusedCount: info.reusedCount,
      totalCount: info.totalCount,
    });
  }

  recordProofMembership(info: {
    readonly reusedConfigs?: Iterable<string>;
    readonly durationUs: number;
    readonly updated: Iterable<string>;
    readonly reusedCount: number;
    readonly removed: Iterable<string>;
    readonly comparedFiles: number;
    readonly removedFiles: number;
  }): void {
    if (this.#projectMode === 'none' && this.#sharedWork.length === 0) {
      const reusedConfigs = info.reusedConfigs ?? [];
      for (const config of reusedConfigs)
        this.#reuse(this.path(config), 'membership');
    }
    const updated = Array.from(info.updated, (config) => this.path(config));
    const removed = Array.from(info.removed, (config) => this.path(config));
    this.#proofMembership = {
      durationUs: Math.max(0, Math.round(info.durationUs)),
      updated: createBoundedUniqueStrings(updated),
      reusedCount: info.reusedCount,
      removed: createBoundedUniqueStrings(removed),
      comparedFiles: info.comparedFiles,
      removedFiles: info.removedFiles,
    };
  }

  recordSourceFact(
    target: string,
    action: 'collected' | 'adopted' | 'reused',
    slice: 'added' | 'modified' | 'retained',
  ): void {
    this.#sourceFacts.set(target, { action, slice });
  }

  recordSourceFactCheckpoint(
    targets: Iterable<string>,
    affected: ReadonlySet<string>,
    relocated: ReadonlyMap<string, unknown>,
    durationUs: number,
  ): void {
    this.#checkpointUs = (this.#checkpointUs ?? 0) + durationUs;
    for (const target of targets) {
      const hasMoved = relocated.has(target);
      const hasChanged = affected.has(target);
      if (hasChanged) this.#sourceVisits.add(target);
      this.#sourceFacts.set(target, {
        action: hasMoved ? 'relocated' : hasChanged ? 'affected' : 'reused',
        slice: hasMoved ? 'modified' : 'retained',
      });
    }
  }

  recordSourceFactRead(
    targets: Iterable<string>,
    durationUs: number,
    metrics?: { validationUs: number; collectionUs: number },
  ): void {
    this.#hasSourceRead = true;
    this.#sourceDurationUs += durationUs;
    this.#sourceValidationUs += metrics?.validationUs ?? 0;
    this.#sourceCollectionUs += metrics?.collectionUs ?? 0;
    for (const target of targets) {
      this.#sourceVisits.add(target);
      if (!this.#sourceFacts.has(target))
        this.recordSourceFact(target, 'reused', 'retained');
    }
  }

  recordDataStructure(record: GovernanceDataStructureProfile): void {
    const existing = this.#dataStructures.get(record.kind);
    if (existing === undefined) {
      this.#dataStructures.set(record.kind, record);
      return;
    }
    // Keep computed/failed evidence over an earlier or later reused lookup.
    if (existing.execution === 'reused' && record.execution !== 'reused') {
      this.#dataStructures.set(record.kind, {
        ...record,
        ...(existing.knipSelection &&
          !record.knipSelection && { knipSelection: existing.knipSelection }),
      });
      return;
    }
    if (record.knipSelection !== undefined) {
      this.#dataStructures.set(record.kind, {
        ...existing,
        knipSelection: record.knipSelection,
      });
      return;
    }
    if (record.execution !== 'reused') {
      this.#dataStructures.set(record.kind, record);
    }
  }

  snapshot(): DaemonGovernanceProfile {
    const liveParseSummaries = this.#liveParses
      .values()
      .map(
        (entry): LiveConfigParseSummary => ({
          config: entry.config,
          role: entry.role,
          parses: entry.parses,
          failed: entry.failed,
          durationUs: intervalUnionUs(entry.intervals),
        }),
      )
      .toArray()
      .sort(
        (left, right) =>
          right.durationUs - left.durationUs ||
          compareStrings(left.config, right.config),
      );

    const affectedSummaries = this.#affectedProjects
      .values()
      .map((entry): AffectedSourceConfigSummary => {
        const parseIntervals =
          this.#parseIntervalsByConfig.get(entry.config) ?? [];
        const semanticIntervals =
          this.#semanticIntervalsByConfig.get(entry.config) ?? [];
        const parseUs = intervalUnionUs(parseIntervals);
        const semanticUs = intervalUnionUs(semanticIntervals);
        const totalUs = intervalUnionUs([
          ...parseIntervals,
          ...semanticIntervals,
        ]);
        return {
          config: entry.config,
          action: entry.action,
          reasons: entry.reasons.values().toArray().sort(compareStrings),
          parseUs,
          semanticUs,
          totalUs,
        };
      })
      .toArray()
      .sort(
        (left, right) =>
          right.totalUs - left.totalUs ||
          compareStrings(left.config, right.config),
      );

    const filePreparationSummaries = this.#filePreparations
      .values()
      .map(
        (entry): ConfigFilePreparationSummary => ({
          config: entry.config,
          total: entry.total,
          cached: entry.cached,
          missed: entry.missed,
          totalDurationUs: entry.totalDurationUs,
          topSlowest: [...entry.topSlowest],
        }),
      )
      .toArray()
      .sort(
        (left, right) =>
          right.totalDurationUs - left.totalDurationUs ||
          compareStrings(left.config, right.config),
      );

    const totalProjects =
      this.#projectMode === 'unbatched'
        ? affectedSummaries.length
        : this.#projectTotalCount;

    return {
      version: 1,
      batch: {
        ...(this.#bindMode !== undefined && { bindMode: this.#bindMode }),
        batchAnalysisRequested: this.#batchAnalysisRequested,
        batchConsumed: this.#batchConsumed,
        cacheEnabled: this.#cacheEnabled,
        forced: this.#forced,
        reset: this.#reset,
        ...(this.#deferredFailure !== undefined && {
          deferredFailure: this.#deferredFailure,
        }),
        priorBackground: this.#priorBackground,
        foreground: {
          batchesRun: this.#fgBatchesRun,
          isBaseline: this.#fgIsBaseline,
          overflow: this.#fgOverflow,
          contentOnly: this.#fgBatchesRun > 0 && this.#fgContentOnly,
          durationUs: this.#fgDurationUs,
          files: createBoundedUniqueStrings(this.#fgFiles),
          directories: createBoundedUniqueStrings(this.#fgDirectories),
        },
      },
      sourceConfigs: {
        liveParses: createBoundedList(liveParseSummaries),
        liveParseTotalUs: intervalUnionUs(this.#allParseIntervals),
        projectionHits: this.#projectionHits,
        resolutions: createBoundedList(this.#resolutions.values()),
        evidence: {
          items: this.#configEvidence,
          total: this.#evidenceCount,
          omitted: this.#evidenceCount - this.#configEvidence.length,
        },
        ...(filePreparationSummaries.length > 0 && {
          filePreparations: createBoundedList(filePreparationSummaries),
        }),
        ...(this.#regions && {
          regions: {
            ...this.#regions,
            changes: {
              items: this.#regionChanges,
              total: this.#regionChangeCount,
              omitted: this.#regionChangeCount - this.#regionChanges.length,
            },
          },
        }),
        batchProjects: {
          mode: this.#projectMode,
          reusedCount: this.#projectReusedCount,
          totalProjects,
          affected: createBoundedList(affectedSummaries),
        },
        sharedWork: [...this.#sharedWork],
        ...(this.#proofMembership !== undefined && {
          proofMembership: this.#proofMembership,
        }),
      },
      dataStructures: [
        ...this.#dataStructures.values(),
        ...(this.#hasSourceRead || this.#checkpointUs !== undefined
          ? [this.#sourceFactSummary()]
          : []),
      ],
    };
  }
}

export interface ClientRpcRecord {
  readonly id: string;
  readonly taskId?: string;
  readonly kind: string;
  readonly interval: Interval;
  readonly serverWorkUs: number;
  readonly bytes: number;
}

const emptyRpcAggregate: RpcAggregate = Object.freeze({
  calls: 0,
  bytes: 0,
  rpcWallUs: 0,
  serverWorkUs: 0,
  estimatedOverheadUs: 0,
});

export function aggregateRpcSpans(
  rpcIds: Iterable<string>,
  byId: ReadonlyMap<string, ClientRpcRecord>,
): RpcAggregate {
  const uniqueIds = new Set<string>();
  const intervals: Interval[] = [];
  let bytes = 0;
  let serverWorkUs = 0;
  for (const id of rpcIds) {
    if (uniqueIds.has(id)) continue;
    const record = byId.get(id);
    if (record === undefined) continue;
    uniqueIds.add(id);
    intervals.push(record.interval);
    bytes += record.bytes;
    serverWorkUs += record.serverWorkUs;
  }
  if (uniqueIds.size === 0) return emptyRpcAggregate;
  const rpcWallUs = intervalUnionUs(intervals);
  return {
    calls: uniqueIds.size,
    bytes,
    rpcWallUs,
    serverWorkUs,
    estimatedOverheadUs: Math.max(0, rpcWallUs - serverWorkUs),
  };
}

interface MutableRuleEntry {
  readonly rule: string;
  disabled: boolean;
  totalTargets: number;
  daemonSkip: number;
  localReuse: number;
  evaluated: number;
  failed: number;
  requestCalls: number;
  receiptCalls: number;
  reusedClientPayload: boolean;
  hitFiles: number;
  dirtyFiles: number;
  hasImportFiles: boolean;
  fallbackReason?: string;
  readonly rpcIds: Set<string>;
  clientEvalUs: number;
  readonly evaluatedTargets: ClientEvaluatedTargetDetail[];
}

interface MutableReadEntry {
  readonly label: string;
  readonly kind: string;
  readonly rpcIds: Set<string>;
}

interface MutableKnipEntry {
  enabled: boolean;
  totalTargets: number;
  reusedPackages: number;
  executedPackages: number;
  failedPackages: number;
  readonly rpcIds: Set<string>;
  clientEvalUs: number;
  readonly executedDetails: ClientKnipPackageDetail[];
}

interface MutableDomainEntry {
  readonly domain: GovernanceDomainName;
  readonly taskId: 'graph:check' | 'source:check' | 'proof:check';
  readonly allRpcIds: Set<string>;
  readonly reads: Map<string, MutableReadEntry>;
  readonly rules: Map<string, MutableRuleEntry>;
  knip?: MutableKnipEntry;
  localFallback?: { readonly reason: string; readonly durationUs?: number };
}

const DOMAIN_TASK_ID: Record<
  GovernanceDomainName,
  'graph:check' | 'source:check' | 'proof:check'
> = {
  graph: 'graph:check',
  source: 'source:check',
  proof: 'proof:check',
};

export class ClientGovernanceCollector {
  readonly #origin = performance.now();
  readonly #inventory = new ProfileInventory();
  readonly #rpcs = new Map<string, ClientRpcRecord>();
  readonly #domains = new Map<GovernanceDomainName, MutableDomainEntry>();
  readonly #subscribedByDomain = new Map<GovernanceDomainName, Set<string>>();
  #capabilities: readonly GovernanceCapabilityId[] = [];
  #coreProducts: readonly FactProduct[] = [];
  #daemonProfileStatus: DaemonGovernanceReportView['daemonProfileStatus'] =
    'not-daemon';
  #daemonProfile?: DaemonGovernanceProfile;
  #runTelemetry?: RecordedDaemonCheckTelemetry;
  #fallback?: DaemonGovernanceReportView['fallback'];

  #ensureDomain(domain: GovernanceDomainName): MutableDomainEntry {
    let entry = this.#domains.get(domain);
    if (entry === undefined) {
      entry = {
        domain,
        taskId: DOMAIN_TASK_ID[domain],
        allRpcIds: new Set(),
        reads: new Map(),
        rules: new Map(),
      };
      this.#domains.set(domain, entry);
    }
    return entry;
  }

  #ensureRule(domain: GovernanceDomainName, rule: string): MutableRuleEntry {
    const group = this.#ensureDomain(domain);
    let entry = group.rules.get(rule);
    if (entry === undefined) {
      entry = {
        rule,
        disabled: false,
        totalTargets: 0,
        daemonSkip: 0,
        localReuse: 0,
        evaluated: 0,
        failed: 0,
        requestCalls: 0,
        receiptCalls: 0,
        reusedClientPayload: false,
        hitFiles: 0,
        dirtyFiles: 0,
        hasImportFiles: false,
        rpcIds: new Set(),
        clientEvalUs: 0,
        evaluatedTargets: [],
      };
      group.rules.set(rule, entry);
    }
    return entry;
  }

  #ensureKnip(domain: GovernanceDomainName): MutableKnipEntry {
    const group = this.#ensureDomain(domain);
    if (group.knip === undefined) {
      group.knip = {
        enabled: true,
        totalTargets: 0,
        reusedPackages: 0,
        executedPackages: 0,
        failedPackages: 0,
        rpcIds: new Set(),
        clientEvalUs: 0,
        executedDetails: [],
      };
    }
    return group.knip;
  }

  now(): number {
    return Math.max(0, Math.round((performance.now() - this.#origin) * 1000));
  }

  setRoot(rootDirectory: string): void {
    this.#inventory.setRoot(rootDirectory);
  }

  path(file: string): string {
    return this.#inventory.path(file);
  }

  setSubscriptions(
    capabilities: readonly GovernanceCapabilityId[],
    coreProducts: readonly FactProduct[],
  ): void {
    this.#capabilities = [...capabilities];
    this.#coreProducts = [...coreProducts];
  }

  recordSubscribedData(domain: GovernanceDomainName, kind: string): void {
    let set = this.#subscribedByDomain.get(domain);
    if (set === undefined) {
      set = new Set<string>();
      this.#subscribedByDomain.set(domain, set);
    }
    set.add(kind);
  }

  expectDaemonProfile(): void {
    if (this.#daemonProfileStatus === 'not-daemon') {
      this.#daemonProfileStatus = 'missing';
    }
  }

  receiveDaemonProfile(profile: DaemonGovernanceProfile | undefined): void {
    if (profile === undefined) return;
    this.#daemonProfile = profile;
    this.#daemonProfileStatus = 'received';
  }

  recordDaemonFallback(
    stage: string,
    code: string,
    startupPhase?: string,
  ): void {
    this.#fallback = { stage, code, ...(startupPhase && { startupPhase }) };
    this.#daemonProfileStatus = 'fallback';
  }

  recordRunTelemetry(telemetry: {
    snapshot(): RecordedDaemonCheckTelemetry;
  }): void {
    this.#runTelemetry = telemetry.snapshot();
  }

  recordRpc(record: ClientRpcRecord): void {
    this.#rpcs.set(record.id, record);
    switch (record.taskId?.replace(/^step:\d+:task:/u, '')) {
      case 'graph:check': {
        this.#ensureDomain('graph').allRpcIds.add(record.id);
        break;
      }
      case 'source:check': {
        this.#ensureDomain('source').allRpcIds.add(record.id);
        break;
      }
      case 'proof:check': {
        this.#ensureDomain('proof').allRpcIds.add(record.id);
        break;
      }
      default: {
        break;
      }
    }
  }

  attachReadRpc(
    domain: GovernanceDomainName,
    label: string,
    kind: string,
    rpcId: string | undefined,
  ): void {
    const group = this.#ensureDomain(domain);
    let entry = group.reads.get(label);
    if (entry === undefined) {
      entry = { label, kind, rpcIds: new Set() };
      group.reads.set(label, entry);
    }
    if (rpcId === undefined) return;
    entry.rpcIds.add(rpcId);
    group.allRpcIds.add(rpcId);
  }

  attachRuleRpc(
    domain: GovernanceDomainName,
    rule: string,
    rpcId: string | undefined,
    isReceipt: boolean,
  ): void {
    if (rpcId === undefined) return;
    const entry = this.#ensureRule(domain, rule);
    if (!entry.rpcIds.has(rpcId)) {
      entry.rpcIds.add(rpcId);
      if (isReceipt) entry.receiptCalls += 1;
      else entry.requestCalls += 1;
    }
    this.#ensureDomain(domain).allRpcIds.add(rpcId);
  }

  recordRuleDisabled(domain: GovernanceDomainName, rule: string): void {
    const entry = this.#ensureRule(domain, rule);
    entry.disabled = true;
  }

  recordRuleOutcome(
    domain: GovernanceDomainName,
    rule: string,
    outcome: 'daemonSkip' | 'localReuse' | 'evaluated' | 'failed',
    options?: {
      readonly clientEvalUs?: number;
      readonly target?: string;
      readonly reusedClientPayload?: boolean;
      readonly hitFiles?: number;
      readonly dirtyFiles?: number;
      readonly fallbackReason?: string;
    },
  ): void {
    const entry = this.#ensureRule(domain, rule);
    entry.totalTargets += 1;
    entry[outcome] += 1;
    if (options?.reusedClientPayload) entry.reusedClientPayload = true;
    if (options?.fallbackReason !== undefined) {
      entry.fallbackReason = options.fallbackReason;
    }
    if (options?.hitFiles !== undefined || options?.dirtyFiles !== undefined) {
      entry.hasImportFiles = true;
      entry.hitFiles += options.hitFiles ?? 0;
      entry.dirtyFiles += options.dirtyFiles ?? 0;
    }
    const evalUs = Math.max(0, Math.round(options?.clientEvalUs ?? 0));
    if (outcome !== 'daemonSkip') entry.clientEvalUs += evalUs;
    if (outcome === 'evaluated' && options?.target !== undefined) {
      entry.evaluatedTargets.push({
        target: this.path(options.target),
        durationUs: evalUs,
        ...(options.dirtyFiles !== undefined && {
          dirtyFiles: options.dirtyFiles,
        }),
        ...(options.hitFiles !== undefined && { hitFiles: options.hitFiles }),
      });
    }
  }

  attachKnipRpc(rpcId: string | undefined): void {
    if (rpcId === undefined) return;
    this.#ensureKnip('source').rpcIds.add(rpcId);
    this.#ensureDomain('source').allRpcIds.add(rpcId);
  }

  recordKnipDisabled(): void {
    const knip = this.#ensureKnip('source');
    knip.enabled = false;
  }

  recordKnipSummary(info: {
    readonly totalTargets: number;
    readonly reusedPackages: number;
    readonly executedPackages: number;
    readonly failedPackages: number;
    readonly clientEvalUs: number;
    readonly details?: readonly {
      readonly directory: string;
      readonly outcome: 'executed' | 'failed' | 'local-reuse';
      readonly durationUs: number;
    }[];
  }): void {
    const knip = this.#ensureKnip('source');
    knip.enabled = true;
    knip.totalTargets = info.totalTargets;
    knip.reusedPackages = info.reusedPackages;
    knip.executedPackages = info.executedPackages;
    knip.failedPackages = info.failedPackages;
    knip.clientEvalUs += Math.max(0, Math.round(info.clientEvalUs));
    const details = info.details ?? [];
    for (const detail of details) {
      knip.executedDetails.push({
        directory: this.path(detail.directory),
        outcome: detail.outcome,
        durationUs: Math.max(0, Math.round(detail.durationUs)),
      });
    }
  }

  recordDomainFallback(
    domain: GovernanceDomainName,
    reason: string,
    durationUs?: number,
  ): void {
    this.#ensureDomain(domain).localFallback = {
      reason,
      ...(durationUs !== undefined && {
        durationUs: Math.max(0, Math.round(durationUs)),
      }),
    };
  }

  snapshot(incremental?: IncrementalReport): DaemonGovernanceReportView {
    const byDomain: Partial<Record<GovernanceDomainName, readonly string[]>> =
      {};
    for (const [domain, kinds] of this.#subscribedByDomain) {
      byDomain[domain] = kinds.values().toArray().sort(compareStrings);
    }

    const domains: ClientGovernanceDomainProfile[] = [];
    for (const domain of this.#domains.values()) {
      const reads: ClientGovernanceReadProfile[] = domain.reads
        .values()
        .map((read) => ({
          label: read.label,
          kind: read.kind,
          rpc: aggregateRpcSpans(read.rpcIds, this.#rpcs),
        }))
        .toArray();
      const rules: ClientGovernanceRuleProfile[] = domain.rules
        .values()
        .map((rule) => {
          const sortedTargets = [...rule.evaluatedTargets].sort(
            (left, right) =>
              right.durationUs - left.durationUs ||
              compareStrings(left.target, right.target),
          );
          return {
            rule: rule.rule,
            ...(rule.disabled && { disabled: true }),
            totalTargets: rule.totalTargets,
            daemonSkip: rule.daemonSkip,
            localReuse: rule.localReuse,
            evaluated: rule.evaluated,
            failed: rule.failed,
            requestCalls: rule.requestCalls,
            receiptCalls: rule.receiptCalls,
            ...(rule.reusedClientPayload && { reusedClientPayload: true }),
            ...(rule.hasImportFiles && {
              hitFiles: rule.hitFiles,
              dirtyFiles: rule.dirtyFiles,
            }),
            ...(rule.fallbackReason !== undefined && {
              fallbackReason: rule.fallbackReason,
            }),
            rpc: aggregateRpcSpans(rule.rpcIds, this.#rpcs),
            clientEvalUs: rule.clientEvalUs,
            ...(sortedTargets.length > 0 && {
              evaluatedTargets: createBoundedList(sortedTargets),
            }),
          };
        })
        .toArray();
      const knip: ClientKnipGovernanceProfile | undefined =
        domain.knip === undefined
          ? undefined
          : {
              enabled: domain.knip.enabled,
              totalTargets: domain.knip.totalTargets,
              reusedPackages: domain.knip.reusedPackages,
              executedPackages: domain.knip.executedPackages,
              failedPackages: domain.knip.failedPackages,
              rpc: aggregateRpcSpans(domain.knip.rpcIds, this.#rpcs),
              clientEvalUs: domain.knip.clientEvalUs,
              ...(domain.knip.executedDetails.length > 0 && {
                executedDetails: createBoundedList(
                  [...domain.knip.executedDetails].sort(
                    (left, right) =>
                      right.durationUs - left.durationUs ||
                      compareStrings(left.directory, right.directory),
                  ),
                ),
              }),
            };
      const clientEvalUs =
        rules.reduce((sum, item) => sum + item.clientEvalUs, 0) +
        (knip?.clientEvalUs ?? 0);
      domains.push({
        domain: domain.domain,
        taskId: domain.taskId,
        rpc: aggregateRpcSpans(domain.allRpcIds, this.#rpcs),
        clientEvalUs,
        reads,
        rules,
        ...(knip !== undefined && { knip }),
        ...(domain.localFallback !== undefined && {
          localFallback: domain.localFallback,
        }),
      });
    }

    let daemonProfile = this.#daemonProfile;
    if (
      daemonProfile?.batch.priorBackground.kind === 'observed-in-trace' &&
      (incremental?.daemonStatus !== 'received' ||
        incremental.daemon?.omitted !== 0)
    ) {
      daemonProfile = {
        ...daemonProfile,
        batch: {
          ...daemonProfile.batch,
          priorBackground: { kind: 'unobserved' },
        },
      };
    }

    return {
      subscriptions: {
        capabilities: this.#capabilities,
        coreProducts: this.#coreProducts,
        byDomain,
      },
      daemonProfileStatus: this.#daemonProfileStatus,
      ...(daemonProfile !== undefined && { daemonProfile }),
      ...(this.#runTelemetry !== undefined && {
        runTelemetry: this.#runTelemetry,
      }),
      domains,
      ...(this.#fallback !== undefined && { fallback: this.#fallback }),
    };
  }
}
