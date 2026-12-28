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
  readonly deferredFailure?: string;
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

export interface DaemonSourceConfigsProfile {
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
  readonly retiredMemos?: number;
  readonly knipSelection?: {
    readonly pending: number;
    readonly reused: number;
    readonly total: number;
    readonly durationUs: number;
  };
  readonly factCollection?: {
    readonly visited: number;
    readonly collected: number;
    readonly relocated: number;
    readonly reused: number;
    readonly validationUs: number;
    readonly collectionUs: number;
  };
  readonly failureReason?: string;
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
  readonly fallback?: { readonly stage: string; readonly code: string };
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

const daemonCollectorStore = new AsyncLocalStorage<
  DaemonGovernanceCollector | undefined
>();

export function currentDaemonGovernanceCollector():
  | DaemonGovernanceCollector
  | undefined {
  return daemonCollectorStore.getStore();
}

export function runWithDaemonGovernanceCollector<T>(
  collector: DaemonGovernanceCollector | undefined,
  operation: () => T,
): T {
  return !collector && !daemonCollectorStore.getStore()
    ? operation()
    : daemonCollectorStore.run(collector, operation);
}

const clientCollectorStore = new AsyncLocalStorage<
  ClientGovernanceCollector | undefined
>();

export function currentClientGovernanceCollector():
  | ClientGovernanceCollector
  | undefined {
  return clientCollectorStore.getStore();
}

export function runWithClientGovernanceCollector<T>(
  collector: ClientGovernanceCollector | undefined,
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
  #deferredFailure?: string;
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

  #projectMode: 'batch' | 'unbatched' | 'reused-snapshot' | 'none' = 'none';
  #projectReusedCount = 0;
  #projectTotalCount = 0;
  readonly #affectedProjects = new Map<string, MutableBatchProject>();
  readonly #sharedWork: SharedSourceWorkSummary[] = [];
  #proofMembership?: ProofMembershipProfile;

  readonly #dataStructures = new Map<string, GovernanceDataStructureProfile>();

  constructor(rootDirectory: string) {
    this.#inventory.setRoot(rootDirectory);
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
    readonly deferredFailure?: string;
    readonly priorBackgroundUnobserved?: {
      readonly lastBatchFiles?: number;
      readonly lastBatchDurationMs?: number;
    };
    readonly totalProjects?: number;
    readonly reusedProjects?: number;
  }): void {
    this.#bindMode = info.bindMode;
    this.#batchAnalysisRequested = info.batchAnalysisRequested;
    this.#batchConsumed = info.batchConsumed;
    this.#cacheEnabled = info.cacheEnabled;
    this.#forced = info.forced;
    this.#reset = info.reset;
    this.#deferredFailure = info.deferredFailure;
    if (info.priorBackgroundUnobserved !== undefined) {
      this.#priorBackground = {
        kind: 'unobserved',
        ...info.priorBackgroundUnobserved,
      };
    }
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
    this.#projectReusedCount = info.reusedProjects;
    this.#projectTotalCount = info.totalProjects ?? info.reusedProjects;
  }

  recordReusedSnapshotProjects(totalProjects: number): void {
    if (this.#projectMode !== 'none' || totalProjects <= 0) return;
    this.#projectMode = 'reused-snapshot';
    this.#projectReusedCount = totalProjects;
    this.#projectTotalCount = totalProjects;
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

  recordConfigProjectionHit(): void {
    this.#projectionHits += 1;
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
    readonly affectedConfigs: Iterable<string>;
    readonly durationUs: number;
    readonly reusedCount: number;
    readonly totalCount: number;
  }): void {
    const safePaths = Array.from(info.affectedConfigs, (config) =>
      this.path(config),
    );
    this.#sharedWork.push({
      kind: 'source-checkpoint',
      configs: createBoundedUniqueStrings(safePaths),
      durationUs: Math.max(0, Math.round(info.durationUs)),
      reusedCount: info.reusedCount,
      totalCount: info.totalCount,
    });
  }

  recordProofMembership(info: {
    readonly durationUs: number;
    readonly updated: Iterable<string>;
    readonly reusedCount: number;
    readonly removed: Iterable<string>;
    readonly comparedFiles: number;
    readonly removedFiles: number;
  }): void {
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

  recordDataStructure(record: GovernanceDataStructureProfile): void {
    const existing = this.#dataStructures.get(record.kind);
    if (existing === undefined) {
      this.#dataStructures.set(record.kind, record);
      return;
    }
    // Keep computed/failed evidence over an earlier or later reused lookup,
    // and accumulate additive metrics such as source-project-facts or Knip selection.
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
    if (
      record.factCollection !== undefined &&
      existing.factCollection !== undefined
    ) {
      // A second read pass (e.g. includeImports: true after the full-project
      // probe pass) re-reads a subset of already-validated targets; preserve
      // the primary pass's status, slice diff, and project counts instead of
      // double-counting targets or downgrading `initial` to `updated`.
      if (
        record.execution === 'reused' &&
        record.factCollection.collected === 0 &&
        record.factCollection.relocated === 0
      ) {
        this.#dataStructures.set(record.kind, {
          ...existing,
          durationUs: existing.durationUs + record.durationUs,
          factCollection: {
            ...existing.factCollection,
            validationUs:
              existing.factCollection.validationUs +
              record.factCollection.validationUs,
            collectionUs:
              existing.factCollection.collectionUs +
              record.factCollection.collectionUs,
          },
        });
        return;
      }
      const mergedDiff =
        record.sliceDiff && existing.sliceDiff
          ? {
              added: existing.sliceDiff.added + record.sliceDiff.added,
              removed: existing.sliceDiff.removed + record.sliceDiff.removed,
              modified: existing.sliceDiff.modified + record.sliceDiff.modified,
              retained: existing.sliceDiff.retained + record.sliceDiff.retained,
              total: Math.max(existing.sliceDiff.total, record.sliceDiff.total),
            }
          : (record.sliceDiff ?? existing.sliceDiff);
      const mergedFacts = {
        visited: Math.max(
          existing.factCollection.visited,
          record.factCollection.visited,
        ),
        collected:
          existing.factCollection.collected + record.factCollection.collected,
        relocated:
          existing.factCollection.relocated + record.factCollection.relocated,
        reused: Math.max(
          0,
          Math.max(
            existing.factCollection.visited,
            record.factCollection.visited,
          ) -
            (existing.factCollection.collected +
              record.factCollection.collected) -
            (existing.factCollection.relocated +
              record.factCollection.relocated),
        ),
        validationUs:
          existing.factCollection.validationUs +
          record.factCollection.validationUs,
        collectionUs:
          existing.factCollection.collectionUs +
          record.factCollection.collectionUs,
      };
      const isComputed =
        existing.execution === 'computed' || record.execution === 'computed';
      const status =
        existing.status === 'failed' || record.status === 'failed'
          ? 'failed'
          : isComputed
            ? existing.status === 'initial' &&
              (mergedDiff?.removed ?? 0) === 0 &&
              (mergedDiff?.modified ?? 0) === 0
              ? 'initial'
              : mergedDiff
                ? mergedDiff.added > 0 ||
                  mergedDiff.removed > 0 ||
                  mergedDiff.modified > 0
                  ? 'updated'
                  : 'unchanged'
                : record.status
            : 'reused';
      this.#dataStructures.set(record.kind, {
        ...existing,
        status,
        execution: isComputed ? 'computed' : existing.execution,
        durationUs: existing.durationUs + record.durationUs,
        ...(mergedDiff !== undefined && { sliceDiff: mergedDiff }),
        factCollection: mergedFacts,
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
      dataStructures: this.#dataStructures.values().toArray(),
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

function mergeObservedBackgroundPrewarm(
  daemonProfile: DaemonGovernanceProfile,
  incremental: IncrementalReport | undefined,
): DaemonGovernanceProfile {
  if (
    daemonProfile.batch.priorBackground.kind !== 'unobserved' ||
    incremental?.daemonStatus !== 'received' ||
    incremental.daemon === undefined ||
    incremental.daemon.omitted > 0
  ) {
    return daemonProfile;
  }
  const events = incremental.daemon.events;
  const admitted = events.find(
    (row) => row.event.kind === 'command-admitted',
  )?.event;
  if (
    admitted?.kind !== 'command-admitted' ||
    admitted.history !== 'continuation'
  ) {
    return daemonProfile;
  }
  const bgBatchIds = new Set<number>();
  let durationUs = 0;
  let committedBatches = 0;
  const committedIds = new Set<number>();
  for (const row of events) {
    if (
      row.event.kind === 'batch-start' &&
      row.event.trigger === 'background'
    ) {
      if (row.batch !== undefined) bgBatchIds.add(row.batch);
    } else if (
      row.event.kind === 'batch-end' &&
      row.event.status === 'committed' &&
      row.batch !== undefined &&
      bgBatchIds.has(row.batch)
    ) {
      committedIds.add(row.batch);
      committedBatches += 1;
      durationUs += row.event.durationUs;
    }
  }
  if (committedBatches === 0) return daemonProfile;
  const bgFiles = new Set<string>();
  const bgDirectories = new Set<string>();
  let isOverflow = false;
  for (const row of events) {
    if (
      row.event.kind !== 'batch-start' ||
      row.batch === undefined ||
      !committedIds.has(row.batch)
    ) {
      continue;
    }
    isOverflow ||= row.event.overflow;
    for (const file of row.event.files) bgFiles.add(file);
    for (const directory of row.event.directories) {
      bgDirectories.add(directory);
    }
  }
  return {
    ...daemonProfile,
    batch: {
      ...daemonProfile.batch,
      priorBackground: {
        kind: 'observed-in-trace',
        batches: committedBatches,
        overflow: isOverflow,
        durationUs,
        files: createBoundedUniqueStrings(bgFiles),
        directories: createBoundedUniqueStrings(bgDirectories),
      },
    },
  };
}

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
  #fallback?: { readonly stage: string; readonly code: string };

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

  recordDaemonFallback(stage: string, code: string): void {
    this.#fallback = { stage, code };
    this.#daemonProfileStatus = 'fallback';
  }

  recordRunTelemetry(telemetry: RecordedDaemonCheckTelemetry): void {
    this.#runTelemetry = telemetry;
  }

  recordRpc(record: ClientRpcRecord): void {
    this.#rpcs.set(record.id, record);
    switch (record.taskId) {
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

    const daemonProfile =
      this.#daemonProfile === undefined
        ? undefined
        : mergeObservedBackgroundPrewarm(this.#daemonProfile, incremental);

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
