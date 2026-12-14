import { residentAnalysis } from '#utils/resident-analysis';
import { createHash } from 'node:crypto';
import { renameSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import path from 'pathe';
import type { AnalysisMetricsRecorder } from '../application/analysis/analysis-run';
import { currentProfile } from '../application/analysis/observability';
import { writeJsonAtomically } from '../check-reporting/atomic-writer';
import {
  AnalysisInputDriftError,
  type AnalysisSnapshot,
  type CaptureStoredStartup,
} from '../core/analysis-cache/contracts';
import { analysisHash } from '../core/analysis-cache/identity';
import type { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import type { CacheOrigin } from '../core/analysis-cache/profile-decisions';
import { analysisRecordEntries } from '../core/analysis-cache/record-iteration';
import { stageResidentPublication } from '../core/analysis-cache/resident-block';
import {
  invocationSnapshot,
  snapshotPublication,
  type SnapshotPublication,
} from '../core/analysis-cache/snapshot-records';
import {
  ANALYSIS_STORAGE,
  type AnalysisBlockReadFilter,
  captureProjectBlocks,
} from '../core/analysis-cache/snapshot-shards';
import {
  assertArtifactPathOperationSafe,
  type LiminaArtifactNamespace,
  resolveArtifactNamespacePath,
} from '../domain/artifacts/namespace';
import {
  acquireCrossProcessWriteLease,
  type CrossProcessLease,
} from '../utils/mutation/cross-process-lease';
import {
  AnalysisCacheBlocks,
  CacheStorageWriteError,
  readAnalysisCacheFile,
} from './analysis-cache-blocks';
import { AnalysisSnapshotDecoder } from './analysis-cache-decode';
import type { ConfigObservation } from './config-observation';
import {
  injectedAnalysisMetrics,
  recordSnapshotPublication,
  snapshotWriteObserver,
} from './profile-metrics';

// A physical publication baseline is independent of the candidate used for
// analysis. In particular, an unreadable index never grants create permission.
type PhysicalBaseline =
  | { kind: 'unavailable' }
  | { kind: 'absent' }
  | { kind: 'present'; revision: string };

type SnapshotSource =
  | { kind: 'disk'; index: Buffer | undefined }
  | ({ kind: 'session' } & MemoryCandidate);

interface MemoryCandidate {
  index: Buffer;
  blocks: ReadonlyMap<string, Buffer>;
}
interface CacheStoreOptions {
  blockReadFilter?: AnalysisBlockReadFilter;
  governanceRoot?: string;
  namespace: LiminaArtifactNamespace;
  identity: string;
  configPath: string;
  configVersion?: string;
  metrics?: AnalysisMetricsRecorder;
  configuration?: ConfigObservation;
}

export class AnalysisCacheStore {
  readonly #options: CacheStoreOptions;
  readonly #diagnosticMetrics: AnalysisMetricsRecorder | undefined;
  // A direct publisher may only create a missing index. The lease and both
  // physical comparisons still have to establish that absence.
  #baseline: PhysicalBaseline = { kind: 'absent' };
  #publishedIndex: Buffer | undefined;
  #storedRevision: string | undefined;
  readonly #blocks: AnalysisCacheBlocks;
  admissionDecision?: string;
  candidateOrigin: CacheOrigin = 'unknown';
  lastWriteFailed = false;
  readonly path: string;
  readonly identity: string;
  constructor(options: CacheStoreOptions) {
    this.#options = options;
    this.#diagnosticMetrics = injectedAnalysisMetrics(options.metrics);
    this.identity = options.identity;
    this.path = resolveArtifactNamespacePath(
      options.namespace,
      'cache',
      'analysis-v2',
      analysisHash(options.configPath),
      'index.liminainfo',
    );
    this.#blocks = new AnalysisCacheBlocks(
      options.namespace,
      path.dirname(this.path),
    );
  }

  #readBytes(operation: 'read-bytes' | 'check-baseline'): Buffer | undefined {
    try {
      return readAnalysisCacheFile(
        this.#options.namespace,
        this.path,
        operation,
      );
    } catch (error) {
      if (!isAbsent(error)) this.#baseline = { kind: 'unavailable' };
      return undefined;
    }
  }

  #isBaselineCurrent(): boolean {
    const bytes = this.#readBytes('check-baseline');
    const baseline = this.#baseline;
    return baseline.kind === 'present'
      ? physicalRevision(bytes) === baseline.revision
      : baseline.kind === 'absent' && bytes === undefined;
  }

  #record(measurement: Parameters<AnalysisMetricsRecorder['record']>[0]): void {
    this.#diagnosticMetrics?.record(measurement);
  }

  async #write(
    snapshot: SnapshotPublication,
    assertCurrent: () => void | Promise<void>,
    assertEpoch?: () => void,
  ): Promise<void> {
    const profile = currentProfile();
    const start =
      profile === undefined && this.#diagnosticMetrics === undefined
        ? undefined
        : performance.now();
    let encoded = '';
    let rejection: string | undefined;
    let isCommitted = false;
    let bookkeeping: string | undefined;
    let writtenPaths: readonly string[] = [];
    this.lastWriteFailed = false;
    const staged = stageResidentPublication();
    try {
      const written = await this.#blocks.write(snapshot, staged);
      const { index, writtenBytes } = written;
      writtenPaths = written.writtenPaths;
      try {
        await writeJsonAtomically(this.#options.namespace, this.path, index, {
          observePayloadWrite: snapshotWriteObserver('write-index'),
          serialize: () => {
            encoded = JSON.stringify(index);
            return encoded;
          },
          rename: async (from, to) => {
            try {
              await assertPublicationCurrent(assertCurrent);
            } catch (error) {
              rejection = 'publication-observation-failed';
              throw error;
            }
            if (!this.#isBaselineCurrent()) {
              rejection =
                this.#baseline.kind === 'unavailable'
                  ? 'baseline-unreadable-before-replacement'
                  : 'baseline-changed-before-replacement';
              throw new Error(
                'Analysis snapshot revision changed before publication.',
              );
            }
            assertEpoch?.();
            renameSync(from, to);
            isCommitted = true;
            if (profile !== undefined && start !== undefined)
              recordSnapshotPublication(
                profile,
                performance.now() - start,
                Buffer.byteLength(encoded) + 1 + writtenBytes,
              );
            this.#recordPublication('published');
            bookkeeping = profile?.start('snapshot.post-commit-bookkeeping');
          },
        });
      } catch (error) {
        if (
          !isCommitted &&
          rejection === undefined &&
          error instanceof Error &&
          'code' in error &&
          typeof error.code === 'string'
        ) {
          throw new CacheStorageWriteError(error as Error & { code: string });
        }
        throw error;
      }
      this.#publishedIndex = Buffer.from(`${encoded}\n`);
      this.#baseline = {
        kind: 'present',
        revision: physicalRevision(this.#publishedIndex)!,
      };
      this.#storedRevision = snapshot.header.revision;
      staged?.commit();
      const gcReport = await this.#blocks.sweepUnreachable(
        index.storage.blocks,
      );
      if (this.#diagnosticMetrics !== undefined) {
        this.#record({
          name: 'analysis-cache',
          kind: 'gc-active-bytes',
          estimatedBytes: gcReport.activeReferencedBytes,
        });
        this.#record({
          name: 'analysis-cache',
          kind: 'gc-retained-bytes',
          estimatedBytes: gcReport.retainedBytes,
        });
        if (gcReport.reclaimedBlocks > 0) {
          this.#record({
            name: 'analysis-cache',
            kind: 'gc-reclaimed-bytes',
            estimatedBytes: gcReport.reclaimedBytes,
            count: gcReport.reclaimedBlocks,
          });
        }
      }
      if (start !== undefined && this.#diagnosticMetrics !== undefined)
        this.#record({
          name: 'analysis-cache',
          kind: 'write',
          durationMs: performance.now() - start,
          estimatedBytes: this.#publishedIndex.length + writtenBytes,
        });
      if (bookkeeping !== undefined) profile?.finish(bookkeeping);
    } catch (error) {
      // Only storage I/O is best effort; drift and authorization failures stop
      // publication and must not be converted into a successful check.
      if (bookkeeping !== undefined)
        profile?.finish(
          bookkeeping,
          'failed',
          'post-commit-bookkeeping-failed',
        );
      if (!isCommitted) {
        this.#blocks.rollbackWrittenBlocks(writtenPaths);
        this.#recordPublication(
          'failed',
          rejection ??
            (isStorageError(error)
              ? 'storage-write-failed'
              : 'publication-write-failed'),
        );
      }
      if (!isStorageError(error)) throw error;
      if (!isCommitted) this.lastWriteFailed = true;
      this.#record({
        name: 'analysis-cache',
        kind: 'write-failure',
        count: 1,
      });
    } finally {
      staged?.close();
    }
  }

  async #publishChanged(
    cache: NativeAnalysisCache,
    assertCurrent: () => void | Promise<void>,
    assertEpoch?: () => void,
  ): Promise<void> {
    const { namespace, configPath } = this.#options;
    const lease = await this.#publicationLease(namespace, configPath);
    try {
      try {
        await assertCurrent();
        cache.inputs.assertStable();
      } catch (error) {
        if (!(error instanceof AnalysisInputDriftError))
          this.#recordPublication('failed', 'publication-observation-failed');
        throw error;
      }
      if (!this.#isBaselineCurrent()) {
        this.#recordPublication(
          'not-published',
          this.#baseline.kind === 'unavailable'
            ? 'baseline-unreadable-before-write'
            : 'writer-superseded',
        );
        return;
      }
      const snapshot = snapshotPublication(cache);
      snapshot.header.baselineTime = Date.now();
      await this.#write(
        snapshot,
        async () => {
          await assertCurrent();
          cache.inputs.assertStable();
        },
        assertEpoch,
      );
    } finally {
      await this.#releaseLease(lease);
    }
  }

  async #releaseLease(lease: CrossProcessLease): Promise<void> {
    const profile = currentProfile();
    const release = profile?.start('snapshot.lease-release');
    try {
      await lease.release();
      if (release !== undefined) profile?.finish(release);
    } catch (error) {
      if (release !== undefined)
        profile?.finish(release, 'failed', 'lease-release-failed');
      throw error;
    }
  }

  async #publicationLease(
    namespace: LiminaArtifactNamespace,
    configPath: string,
  ) {
    try {
      await assertArtifactPathOperationSafe(namespace, this.path);
    } catch (error) {
      this.#recordPublication('failed', 'publication-path-rejected');
      throw error;
    }
    try {
      return await acquireCrossProcessWriteLease(namespace.canonicalRootDir, {
        leaseName: `analysis-${analysisHash(configPath)}`,
      });
    } catch (error) {
      this.#recordPublication('failed', 'publication-lease-unavailable');
      throw error;
    }
  }

  #recordPublication(
    outcome: 'published' | 'not-published' | 'failed',
    code?: string,
  ): void {
    const profile = currentProfile();
    profile?.decision(
      'analysis-snapshot',
      outcome === 'published'
        ? { stage: 'publication', outcome }
        : {
            stage: 'publication',
            outcome,
            causes: [{ code: code ?? 'publication-failed' }],
          },
      profile.path(this.#options.configPath),
    );
  }
  #isStoredModelUnchanged(cache: NativeAnalysisCache): boolean {
    return (
      this.#storedRevision !== undefined &&
      cache.previous?.header.revision === this.#storedRevision &&
      !cache.inputs.needsCheckpoint &&
      cache.isUnchanged()
    );
  }
  #readMeasuredBytes(): Buffer | undefined {
    this.#baseline = { kind: 'absent' };
    const start =
      this.#diagnosticMetrics === undefined ? undefined : performance.now();
    const bytes = this.#readBytes('read-bytes');
    if (start !== undefined)
      this.#record({
        name: 'analysis-cache',
        kind: 'read-bytes',
        durationMs: performance.now() - start,
        estimatedBytes: bytes?.length ?? 0,
      });
    return bytes;
  }
  #candidateKey(): string {
    return JSON.stringify([
      'unpublished',
      this.path,
      this.identity,
      this.#options.configVersion,
    ]);
  }

  #source(index: Buffer | undefined, shouldRestore: boolean): SnapshotSource {
    if (
      shouldRestore &&
      this.#baseline.kind === 'absent' &&
      !this.#options.blockReadFilter
    ) {
      const candidate = residentAnalysis()?.get<MemoryCandidate>(
        this.#candidateKey(),
      );
      if (candidate) return { kind: 'session', ...candidate };
    }
    return { kind: 'disk', index };
  }

  #decodeSnapshot(
    source: SnapshotSource,
    shouldRestore: boolean,
    options?: {
      physicalLookup?: string;
      skipCode?: string;
      captureStartup?: CaptureStoredStartup;
    },
  ): AnalysisSnapshot | undefined {
    const decoder = new AnalysisSnapshotDecoder({
      ...this.#options,
      captureStartup: options?.captureStartup,
      metrics: this.#diagnosticMetrics,
      readBlock: (reference) => {
        const start =
          this.#diagnosticMetrics === undefined ? undefined : performance.now();
        const bytes =
          source.kind === 'session'
            ? source.blocks.get(reference.digest)
            : this.#blocks.read(reference, 'read-block');
        if (bytes === undefined)
          throw new Error('Missing session analysis block.');
        if (start !== undefined)
          this.#record({
            name: 'analysis-cache',
            kind: 'read-block',
            durationMs: performance.now() - start,
            estimatedBytes: bytes.length,
            count: 1,
          });
        return bytes;
      },
    });
    const result = decoder.decode(source.index, shouldRestore, options);
    this.admissionDecision = decoder.decision;
    return result;
  }

  #publicationBlocker(cache: NativeAnalysisCache): string | undefined {
    if (this.#options.blockReadFilter !== undefined)
      return 'partial-restore-read-only';
    if (this.#baseline.kind === 'unavailable') return 'baseline-unreadable';
    if (this.#options.configVersion === undefined)
      return 'configuration-version-unknown';
    if (cache.configVersion !== this.#options.configVersion)
      return 'configuration-version-changed';
    return cache.hasIncompleteNativeCollection
      ? 'native-collection-incomplete'
      : undefined;
  }
  async #publishQualified(
    cache: NativeAnalysisCache,
    assertCurrent: () => void | Promise<void>,
    assertEpoch?: () => void,
  ): Promise<void> {
    if (this.#isStoredModelUnchanged(cache)) {
      await assertCurrent();
      cache.inputs.assertStable();
      this.#record({ name: 'analysis-cache', kind: 'unchanged', count: 1 });
      this.#recordPublication('not-published', 'snapshot-unchanged');
      return;
    }
    await this.#publishChanged(cache, assertCurrent, assertEpoch);
  }
  // Read-only commands can populate an absent store in memory only. The
  // receiving epoch must pass the exact same decoder and input checks as disk.
  remember(cache: NativeAnalysisCache): void {
    const resident = residentAnalysis();
    if (
      !resident ||
      this.#baseline.kind !== 'absent' ||
      this.#publicationBlocker(cache) !== undefined ||
      !cache.configModules.complete
    )
      return;
    if (cache.previous && cache.isUnchanged()) return;
    try {
      const snapshot = snapshotPublication(cache);
      const bytes = new Map<string, Buffer>();
      let size = 0;
      const blocks = captureProjectBlocks(snapshot, (block) => {
        size += block.bytes.length;
        if (size > 32 * 1024 * 1024)
          throw new Error('Resident candidate too large.');
        bytes.set(block.reference.digest, Buffer.from(block.bytes));
        return block.reference;
      });
      const index = Buffer.from(
        JSON.stringify({
          header: { ...snapshot.header, baselineTime: Date.now() },
          configModules: snapshot.configModules,
          storage: { version: ANALYSIS_STORAGE, blocks },
        }),
      );
      resident.retain(
        this.#candidateKey(),
        { index, blocks: bytes },
        size + index.length,
        [this.path, this.#options.configPath],
      );
    } catch {
      // A non-publishable read-only projection cannot fail a completed analysis.
    }
  }

  canReuseUnanalyzedBaseline(): boolean {
    return this.#baseline.kind === 'present' && this.#isBaselineCurrent();
  }

  refresh(
    cache: NativeAnalysisCache,
    reason?: 'producer-handoff',
    captureStartup?: CaptureStoredStartup,
  ): AnalysisSnapshot | undefined {
    this.admissionDecision = undefined;
    if (this.#publishedIndex !== undefined) {
      const committed = this.#decodeSnapshot(
        { kind: 'disk', index: this.#publishedIndex },
        true,
        {
          captureStartup,
        },
      );
      this.#publishedIndex = undefined;
      this.candidateOrigin = 'invocation-memory';
      return committed;
    }
    // The next epoch reads the detached candidate as its previous model.
    // Keep unopened consumer contexts only if the prior generation also
    // contains the producer's current Native contexts. New roots can replace
    // those contexts while every previously recorded file remains unchanged.
    const prior = cache.previous;
    const canReuseBaseline =
      reason === 'producer-handoff' &&
      prior?.header.baselineTime !== undefined &&
      !cache.inputs.toolchainChanged &&
      analysisHash(prior.header.packageScopes) ===
        analysisHash(cache.packageScopes) &&
      Iterator.from(cache.currentRecordScopes()).every((scope) =>
        cache.allContextsMatchPrevious(scope),
      ) &&
      Iterator.from(analysisRecordEntries(prior.inputs)).every(
        ([inputId, input]) =>
          cache.inputs.valid({ inputId, expectedVersion: input.version }),
      );
    const previous =
      canReuseBaseline || cache.isUnchanged()
        ? cache.previous!
        : invocationSnapshot(cache, captureStartup);
    this.candidateOrigin =
      previous === cache.previous ? cache.previousOrigin : 'invocation-memory';
    return previous;
  }
  read(
    options: { restore?: boolean; captureStartup?: CaptureStoredStartup } = {},
  ): AnalysisSnapshot | undefined {
    const start =
      this.#diagnosticMetrics === undefined ? undefined : performance.now();
    const bytes = this.#readMeasuredBytes();
    if (bytes !== undefined)
      this.#baseline = { kind: 'present', revision: physicalRevision(bytes)! };
    const profile = currentProfile();
    const physicalLookup = profile?.decision(
      'analysis-snapshot',
      bytes === undefined
        ? {
            stage: 'lookup',
            outcome:
              this.#baseline.kind === 'unavailable' ? 'unavailable' : 'absent',
            causes: [
              {
                code:
                  this.#baseline.kind === 'unavailable'
                    ? 'baseline-unreadable'
                    : 'no-physical-baseline',
              },
            ],
          }
        : { stage: 'lookup', outcome: 'found' },
      profile.path(this.#options.configPath),
    );
    // A forced cold start still needs the physical publication baseline.
    const shouldRestore = options.restore !== false;
    const source = this.#source(bytes, shouldRestore);
    const snapshot = this.#decodeSnapshot(source, shouldRestore, {
      captureStartup: options.captureStartup,
      physicalLookup,
      skipCode: shouldRestore ? undefined : 'force-skip-restore',
    });
    this.candidateOrigin =
      source.kind === 'session' ? 'invocation-memory' : 'prior-disk';
    this.#publishedIndex = undefined;
    this.#storedRevision =
      source.kind === 'session' ? undefined : snapshot?.header.revision;
    if (start !== undefined)
      this.#diagnosticMetrics?.record({
        name: 'analysis-cache',
        kind: 'read',
        durationMs: performance.now() - start,
      });
    return snapshot;
  }

  async publish(
    cache: NativeAnalysisCache,
    assertCurrent: () => void | Promise<void> = () => {
      // Direct callers have no additional invocation observations.
    },
    assertEpoch?: () => void,
  ): Promise<void> {
    const blocker = this.#publicationBlocker(cache);
    if (blocker !== undefined) {
      await assertCurrent();
      cache.inputs.assertStable();
      this.#recordPublication('not-published', blocker);
      return;
    }
    await this.#publishQualified(cache, assertCurrent, assertEpoch);
  }
}

async function assertPublicationCurrent(
  assertCurrent: () => void | Promise<void>,
): Promise<void> {
  try {
    await assertCurrent();
  } catch (error) {
    // Filesystem errors from observed-input validation are not cache-storage
    // failures. Publication must preserve their stop contract.
    throw new Error(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

function physicalRevision(bytes: Buffer | undefined): string | undefined {
  return bytes === undefined
    ? undefined
    : createHash('sha256').update(bytes).digest('hex');
}
function isStorageError(error: unknown): boolean {
  return error instanceof CacheStorageWriteError;
}

function isAbsent(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes(
    String((error as NodeJS.ErrnoException).code),
  );
}
