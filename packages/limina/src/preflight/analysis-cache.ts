import type { ResolvedLiminaConfig } from '#config/runner';
import { performance } from 'node:perf_hooks';
import type { AnalysisMetricsRecorder } from '../application/analysis/analysis-run';
import {
  currentProfile,
  observeWork,
} from '../application/analysis/observability';
import { effectiveConfigVersion } from '../config/analysis-version';
import {
  AnalysisInputDriftError,
  type StoredSnapshotStartup,
} from '../core/analysis-cache/contracts';
import type {
  EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { cacheCause } from '../core/analysis-cache/profile-decisions';
import { hasStoredNativeBindings } from '../core/analysis-cache/snapshot-schema';
import type { AnalysisBlockReadFilter } from '../core/analysis-cache/snapshot-shards';
import { refreshStoredStartup } from '../core/analysis-cache/snapshot-startup';
import type { LiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { analysisCacheIdentity } from './analysis-cache-identity';
import {
  AnalysisCacheStore,
  type StagedDetachedPublication,
} from './analysis-cache-store';
import { AnalysisToolObservation } from './analysis-cache-tools';
import { ConfigObservation } from './config-observation';
import { injectedAnalysisMetrics } from './profile-metrics';
import {
  SourceQueryProjection,
  type SourceQuerySeed,
} from './source-query-history';

// A managed write can justify discarding a stale publication only after
// checking every other input and the exact post-write receipts. It never
// makes the old analysis eligible for publication.
export async function validateManagedOutputDrift(
  error: unknown,
  receipts: ReadonlyMap<string, EpochInputs>,
  validateRemaining: (outputs: ReadonlySet<string>) => Promise<void>,
): Promise<void> {
  if (
    !(error instanceof AnalysisInputDriftError) ||
    (!receipts.has(error.inputPath) &&
      receipts
        .keys()
        .every((output) => !output.startsWith(`${error.inputPath}/`)))
  )
    throw error;
  await validateRemaining(new Set(receipts.keys()));
  for (const receipt of receipts.values()) await receipt.assertStable();
}

type CachePublication = 'direct' | 'read-only' | 'batch' | 'detached';

export class AnalysisCacheController {
  readonly #store: AnalysisCacheStore;
  readonly #buildSeed?: AnalysisCacheStore;
  readonly #sourceQueries?: SourceQueryProjection;
  readonly #tools: AnalysisToolObservation;
  readonly #configuration: ConfigObservation;
  readonly #configPath: string;
  readonly #metrics: AnalysisMetricsRecorder | undefined;
  #analyzed = false;
  readonly #managedOutputs = new Map<string, EpochInputs>();
  readonly #publication: CachePublication;
  readonly #force: boolean;
  readonly #configVersion: string | undefined;
  readonly #completedMetrics: Record<string, number> = {};
  #storedImporters?: Pick<
    StoredSnapshotStartup,
    'snapshot' | 'importerVersions'
  >;
  cache: NativeAnalysisCache;

  constructor(
    config: ResolvedLiminaConfig,
    namespace: LiminaArtifactNamespace,
    options: {
      blockReadFilter?: AnalysisBlockReadFilter;
      metrics?: AnalysisMetricsRecorder;
      publication?: CachePublication;
      force?: boolean;
      sourceQueries?: SourceQuerySeed;
    } = {},
  ) {
    const metrics = injectedAnalysisMetrics(options.metrics);
    const toolStart = metrics === undefined ? undefined : performance.now();
    this.#tools = observeWork(
      currentProfile(),
      'preflight.tool-identity',
      () => new AnalysisToolObservation(config.configPath),
    );
    if (toolStart !== undefined)
      metrics?.record({
        name: 'analysis-cache',
        kind: 'tool-identity',
        durationMs: performance.now() - toolStart,
      });
    this.#publication =
      options.blockReadFilter === undefined
        ? (options.publication ?? 'direct')
        : 'read-only';
    this.#force = options.force === true;
    this.#configuration = new ConfigObservation(config);
    this.#configPath = config.configPath;
    this.#metrics = metrics;
    this.#configVersion = effectiveConfigVersion(config);
    if (
      options.sourceQueries &&
      !this.#force &&
      this.#configVersion !== undefined &&
      !options.blockReadFilter
    )
      this.#sourceQueries = new SourceQueryProjection(
        config,
        namespace,
        options.sourceQueries,
      );
    const storeOptions = {
      blockReadFilter: options.blockReadFilter,
      namespace,
      governanceRoot: config.rootDir,
      identity: analysisCacheIdentity(config, this.#tools.identity),
      configPath: config.configPath,
      configVersion: this.#configVersion,
      metrics: options.metrics,
      configuration: this.#configuration,
    };
    // A Source view may borrow validated compiler facts from a build. Its
    // publication must never replace the build index or collect its blocks.
    if (
      options.sourceQueries === 'standalone' &&
      this.#sourceQueries &&
      this.#publication === 'read-only'
    ) {
      this.#buildSeed = new AnalysisCacheStore(storeOptions);
      this.#store = new AnalysisCacheStore({
        ...storeOptions,
        sourceOnly: true,
      });
    } else this.#store = new AnalysisCacheStore(storeOptions);
    this.cache = observeWork(currentProfile(), 'preflight.open-cache', () =>
      this.#openCache(),
    );
    if (this.#configVersion === undefined)
      this.cache.fallback('configuration-version-unknown');
  }

  #openCache(
    previous?: NativeAnalysisCache,
    reason?: 'producer-handoff',
  ): NativeAnalysisCache {
    let startup: StoredSnapshotStartup | undefined;
    const captureStartup = (value: StoredSnapshotStartup) => {
      startup = value;
    };
    // A refresh after analysis must preserve the original writer's physical baseline.
    let reader = this.#store;
    let candidate: ReturnType<AnalysisCacheStore['read']>;
    if (previous !== undefined && this.#analyzed) {
      candidate = this.#store.refresh(previous, reason, captureStartup);
    } else if (
      previous !== undefined &&
      !this.#force &&
      previous.previous !== undefined &&
      this.#store.canReuseUnanalyzedBaseline()
    ) {
      candidate = previous.previous;
    } else {
      candidate = reader.read({ restore: !this.#force, captureStartup });
      if (!candidate && this.#buildSeed && !this.#force) {
        reader = this.#buildSeed;
        candidate = reader.read({ captureStartup });
      }
    }
    const stored = this.#storedImporters;
    if (
      startup === undefined &&
      stored !== undefined &&
      stored.snapshot === candidate
    )
      startup = refreshStoredStartup(candidate, stored.importerVersions);
    const admission = reader.admissionDecision;
    const configModules = this.#configuration.snapshot();
    // A prior graph may have no Source-only runtime context. Supplement
    // missing queries without displacing its snapshot or admitting a project.
    const sourceQueries = this.#sourceQueries?.qualified(
      this.#store.identity,
      configModules,
    );
    const cache = new NativeAnalysisCache(this.#store.identity, candidate, {
      allowResidentReuse: !this.#force,
      configVersion: this.#configVersion,
      configModules,
      sourceQueries,
      previousOrigin:
        !candidate && sourceQueries
          ? this.#sourceQueries?.origin
          : reader.candidateOrigin,
      startup,
      liveConfigTimes:
        candidate !== undefined && candidate.header.baselineTime === undefined
          ? (previous?.inputs.configTimes() ?? reader.sessionConfigTimes)
          : undefined,
    });
    this.#storedImporters =
      startup !== undefined &&
      cache.previous === startup.snapshot &&
      hasStoredNativeBindings(startup.snapshot)
        ? {
            snapshot: startup.snapshot,
            importerVersions: startup.importerVersions,
          }
        : undefined;
    const profile = currentProfile();
    const basis = admission === undefined ? undefined : [admission];
    cache.snapshotDecision = profile?.decision(
      'analysis-snapshot',
      cache.previous === undefined
        ? {
            stage: 'adoption',
            outcome: 'not-adopted',
            causes: [
              candidate === undefined
                ? cacheCause(admission, 'no-snapshot-candidate')
                : { code: 'candidate-binding-rejected' },
            ],
          }
        : {
            stage: 'adoption',
            outcome: 'adopted',
            origin: cache.previousOrigin,
            basis,
          },
      profile.path(this.#configPath),
    );
    return cache;
  }

  #assertEpoch(epoch: NativeAnalysisCache): void {
    if (epoch !== this.cache)
      throw new Error('Analysis epoch was replaced before completion.');
  }

  async #attempt<T>(analyze: () => Promise<T>): Promise<T> {
    this.assertConfigurationStable();
    const epoch = this.cache;
    const result = await epoch.configReads.run(() => epoch.epoch.run(analyze));
    this.#assertEpoch(epoch);
    const observer = currentProfile();
    const validationStarted = observer && performance.now();
    this.assertConfigurationStable();
    await epoch.epoch.assertStable();
    epoch.inputs.assertStable();
    this.#assertEpoch(epoch);
    this.#analyzed = true;
    if (validationStarted !== undefined)
      observer?.metric(
        'preflight.input-validation',
        ['invocation'],
        'us',
        Math.round((performance.now() - validationStarted) * 1000),
      );
    // Detached writers stage the complete graph once, after the producer
    // handoff. Only read-only requests need a separate in-memory delta.
    if (this.#publication === 'read-only') await this.#store.remember(epoch);
    return result;
  }

  #recordRetry(): void {
    this.#metrics?.record({
      name: 'analysis-cache',
      kind: 'epoch-retry',
      count: 1,
    });
  }

  #reportMetrics(): void {
    const metrics = this.#metrics;
    if (metrics === undefined) return;
    this.#reportConfigMetrics(metrics);
    this.cache.metrics.uniquePaths = new Set(
      Object.values(this.cache.inputs.records).map((input) => input.path),
    ).size;
    this.#reportCacheMetrics(metrics);
  }

  #reportCacheMetrics(metrics: AnalysisMetricsRecorder): void {
    const kinds = new Set([
      ...Object.keys(this.#completedMetrics),
      ...Object.keys(this.cache.metrics),
    ]);
    for (const kind of kinds) {
      recordCacheMetric(
        metrics,
        kind,
        this.#totalMetric(kind, this.cache.metrics[kind] ?? 0),
      );
    }
  }

  #totalMetric(kind: string, value: number): number {
    return value + (this.#completedMetrics[kind] ?? 0);
  }

  #completeMetrics(): void {
    for (const [kind, value] of Object.entries(this.cache.metrics))
      this.#completedMetrics[kind] = this.#totalMetric(kind, value);
  }
  #reportConfigMetrics(metrics: AnalysisMetricsRecorder): void {
    for (const [kind, value] of Object.entries(this.#configuration.metrics))
      recordCacheMetric(metrics, `config-modules-${kind}`, value);
  }

  #recordSkippedPublication(code: string): void {
    const profile = currentProfile();
    profile?.decision(
      'analysis-snapshot',
      { stage: 'publication', outcome: 'not-published', causes: [{ code }] },
      profile.path(this.#configPath),
    );
  }

  refresh(reason?: 'producer-handoff'): void {
    this.assertConfigurationStable();
    if (this.#metrics !== undefined) this.#completeMetrics();
    this.cache = this.#openCache(this.cache, reason);
    this.#managedOutputs.clear();
    this.#analyzed = false;
  }

  /**
  Keep the current analysis epoch across a producer handoff when zero observed
  inputs drifted after producer builds and declaration mirror publication.
  */
  async tryContinueProducerHandoff(): Promise<boolean> {
    this.assertConfigurationStable();
    if (!this.#analyzed) return false;
    const epoch = this.cache;
    try {
      await epoch.epoch.assertStable();
      epoch.inputs.assertStable();
    } catch (error) {
      if (error instanceof AnalysisInputDriftError) return false;
      throw error;
    }
    this.#assertEpoch(epoch);
    this.assertConfigurationStable();
    this.#managedOutputs.clear();
    this.#analyzed = false;
    return true;
  }

  assertConfigurationStable(): void {
    this.#configuration.assertStable();
    this.#tools.assertStable();
  }

  async analyze<T>(operations: {
    analyze(): Promise<T>;
    canRetry?: () => boolean;
    refresh(): void;
  }): Promise<T> {
    try {
      return await this.#attempt(operations.analyze);
    } catch (error) {
      if (
        !(error instanceof AnalysisInputDriftError) ||
        operations.canRetry?.() === false
      )
        throw error;
      this.assertConfigurationStable();
      this.#recordRetry();
      operations.refresh();
      return this.#attempt(operations.analyze);
    }
  }

  async validateRemainingInputs(
    outputs: ReadonlySet<string>,
    replay?: EpochInputReplay,
  ): Promise<void> {
    const epoch = this.cache;
    await epoch.epoch.assertStable(outputs, replay);
    this.#assertEpoch(epoch);
    epoch.inputs.assertStable(outputs);
    this.assertConfigurationStable();
  }

  recordManagedOutput(path: string, observation: EpochInputs): void {
    this.#managedOutputs.set(path, observation);
  }

  // Runtime requests from a restored compiler context may first appear
  // during fact collection. Stage the resident delta once both are ready.
  async rememberBatch(): Promise<void> {
    if (this.#publication === 'batch' && this.#analyzed)
      await this.#store.remember(this.cache);
  }

  async publishSourceQueries(): Promise<void> {
    if (!this.#analyzed || !this.#sourceQueries) return;
    const epoch = this.cache;
    const assertCurrent = async () => {
      this.assertConfigurationStable();
      await epoch.epoch.assertStable();
      this.#assertEpoch(epoch);
    };
    if (this.#buildSeed && epoch.allowResidentReuse)
      await this.#store.publish(epoch, assertCurrent, () =>
        this.#assertEpoch(epoch),
      );
    await this.#sourceQueries.publish(epoch, async () => {
      await assertCurrent();
      epoch.inputs.assertStable();
    });
  }

  stageDetachedPublication(): StagedDetachedPublication | undefined {
    this.assertConfigurationStable();
    return this.#analyzed
      ? this.#store.stageDetachedPublication(this.cache)
      : undefined;
  }

  get configPath(): string {
    return this.#configPath;
  }

  get configVersion(): string | undefined {
    return this.#configVersion;
  }

  get storeIdentity(): string {
    return this.#store.identity;
  }

  get storePath(): string {
    return this.#store.path;
  }

  get lastPublishStorageFailed(): boolean {
    return this.#store.lastWriteFailed;
  }

  /**
  Called after execution, outside retry; completed commands are never replayed.
  */
  async publish(assertOwner?: () => void): Promise<void> {
    this.#store.lastWriteFailed = false;
    const epoch = this.cache;
    const assertEpoch = () => {
      this.#assertEpoch(epoch);
      assertOwner?.();
    };
    assertEpoch();
    this.assertConfigurationStable();
    if (!this.#analyzed) {
      // A membership-only Proof can commit observations without requesting a
      // full graph. It must still reject drift before completing the command.
      await epoch.epoch.assertStable();
      assertEpoch();
      this.#recordSkippedPublication('analysis-not-completed');
      return;
    }
    try {
      if (this.#publication === 'direct') {
        await this.#store.publish(
          epoch,
          async () => {
            assertEpoch();
            this.assertConfigurationStable();
            await epoch.epoch.assertStable();
            assertEpoch();
          },
          assertEpoch,
        );
      } else {
        await epoch.epoch.assertStable();
        assertEpoch();
        epoch.inputs.assertStable();
        this.#recordSkippedPublication('read-only');
      }
    } catch (error) {
      assertEpoch();
      try {
        await validateManagedOutputDrift(
          error,
          this.#managedOutputs,
          (outputs) => this.validateRemainingInputs(outputs),
        );
      } catch (error_) {
        if (error_ instanceof AnalysisInputDriftError)
          this.#recordSkippedPublication('analysis-input-drift');
        throw error_;
      }
      this.#recordSkippedPublication('managed-output-drift-discard');
    }
    assertEpoch();
    this.#reportMetrics();
  }
}

function recordCacheMetric(
  metrics: AnalysisMetricsRecorder,
  kind: string,
  value: number,
): void {
  const measurement = kind.endsWith('Ms')
    ? { durationMs: value }
    : { count: value };
  metrics.record({ name: 'analysis-cache', kind, ...measurement });
}
