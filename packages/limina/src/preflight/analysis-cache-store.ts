import { requestSignal } from '#utils/request-signal';
import { residentAnalysis } from '#utils/resident-analysis';
import { copyOwnedBuffer, ownedUtf8Buffer } from '#utils/values';
import { createHash } from 'node:crypto';
import { renameSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import path from 'pathe';
import type { AnalysisMetricsRecorder } from '../application/analysis/analysis-run';
import { currentProfile } from '../application/analysis/observability';
import { writeJsonAtomically } from '../check-reporting/atomic-writer';
import { activeProjectBatch } from '../core/analysis-cache/batch-observation';
import {
  AnalysisInputDriftError,
  type AnalysisSnapshot,
  type CaptureStoredStartup,
} from '../core/analysis-cache/contracts';
import { EpochInputReplay } from '../core/analysis-cache/epoch-inputs';
import { analysisHash } from '../core/analysis-cache/identity';
import type { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import type { CacheOrigin } from '../core/analysis-cache/profile-decisions';
import { analysisRecordEntries } from '../core/analysis-cache/record-iteration';
import {
  type ResidentPublication,
  stageResidentPublication,
} from '../core/analysis-cache/resident-block';
import {
  invocationSnapshot,
  snapshotPublication,
  type SnapshotPublication,
} from '../core/analysis-cache/snapshot-records';
import {
  ANALYSIS_STORAGE,
  type AnalysisBlockReadFilter,
  type AnalysisBlockReference,
  type AnalysisSnapshotIndex,
  captureProjectScopes,
  captureSourceUpdate,
  checkBlockDigest,
  type EncodedBlock,
} from '../core/analysis-cache/snapshot-shards';
import { storedSourceScopeSummaries } from '../core/analysis-cache/stored-scope-summary';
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
  analysisBlockStampKey,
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
  readonly residentContentCutoff?: number;
  readonly batchToken?: symbol;
  parent: string | undefined;
  baseBlocks: readonly AnalysisBlockReference[];
  references: readonly AnalysisBlockReference[];
  configTimes?: ReadonlyMap<string, number>;
  index: Buffer;
  blocks: ReadonlyMap<string, Buffer>;
}
interface AnalysisSelection {
  snapshot: AnalysisSnapshot;
  liveConfigTimes?: ReadonlyMap<string, number>;
  stage(cache: NativeAnalysisCache): (() => void) | undefined;
}

interface CacheStoreOptions {
  sourceOnly?: boolean;
  blockReadFilter?: AnalysisBlockReadFilter;
  governanceRoot?: string;
  namespace: LiminaArtifactNamespace;
  identity: string;
  configPath: string;
  configVersion?: string;
  metrics?: AnalysisMetricsRecorder;
  configuration?: ConfigObservation;
}

export type DetachedCacheBaseline =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly revision: string };

export type DetachedCachePublicationPayload =
  | {
      readonly kind: 'not-publishable';
      readonly reason: string;
    }
  | {
      readonly kind: 'unchanged';
      readonly baseline: DetachedCacheBaseline;
      readonly configPath: string;
    }
  | {
      readonly kind: 'write';
      readonly baseline: DetachedCacheBaseline;
      readonly blocks: ReadonlyMap<string, Uint8Array>;
      readonly deferred?: readonly (readonly string[])[];
      readonly configPath: string;
      readonly configVersion: string | undefined;
      readonly identity: string;
      readonly index: AnalysisSnapshotIndex;
    };

export interface StagedDetachedPublication {
  readonly candidateKey: string;
  readonly payload: DetachedCachePublicationPayload;
  readonly staged?: ResidentPublication;
}

export class AnalysisCacheStore {
  readonly #options: CacheStoreOptions;
  readonly #diagnosticMetrics: AnalysisMetricsRecorder | undefined;
  // A direct publisher may only create a missing index. The lease and both
  // physical comparisons still have to establish that absence.
  #baseline: PhysicalBaseline = { kind: 'absent' };
  #publishedIndex: Buffer | undefined;
  #baseBlocks: readonly AnalysisBlockReference[] | undefined;
  #storedRevision: string | undefined;
  #selectedRevision: string | undefined;
  readonly #batchTokens = new WeakMap<NativeAnalysisCache, symbol>();
  // Only the exact reference objects from a complete, verified parent can
  // reuse an identity. No stamp is serialized or shared with a writer.
  readonly #parentStamps = new WeakMap<AnalysisBlockReference, string>();
  readonly #blocks: AnalysisCacheBlocks;
  sessionConfigTimes: ReadonlyMap<string, number> | undefined;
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
      options.sourceOnly ? 'source-analysis-v1' : 'analysis-v2',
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
    return this.#matchesBaseline(this.#readBytes('check-baseline'));
  }

  #matchesBaseline(bytes: Buffer | undefined): boolean {
    const baseline = this.#baseline;
    return baseline.kind === 'present'
      ? physicalRevision(bytes) === baseline.revision
      : baseline.kind === 'absent' && bytes === undefined;
  }

  #record(measurement: Parameters<AnalysisMetricsRecorder['record']>[0]): void {
    this.#diagnosticMetrics?.record(measurement);
  }

  #verifiedParentStamps(): Map<string, string> | undefined {
    const baseBlocks = this.#baseBlocks;
    if (baseBlocks === undefined || baseBlocks.length === 0) return undefined;
    let verified: Map<string, string> | undefined;
    for (const block of baseBlocks) {
      const stamp = this.#parentStamps.get(block);
      if (stamp === undefined) continue;
      verified ??= new Map();
      verified.set(analysisBlockStampKey(block), stamp);
    }
    return verified;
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
      const written = await this.#blocks.write(
        snapshot,
        staged,
        this.#verifiedParentStamps(),
      );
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
      this.#publishedIndex = ownedUtf8Buffer(`${encoded}\n`);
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

  async #assertCurrentWithInputs(
    cache: NativeAnalysisCache,
    assertCurrent: (replay?: EpochInputReplay) => void | Promise<void>,
  ): Promise<void> {
    const replay = new EpochInputReplay();
    await replay.runBindings(async () => {
      await assertCurrent(replay);
      cache.inputs.assertStable();
    });
  }

  async #publishChanged(
    cache: NativeAnalysisCache,
    assertCurrent: (replay?: EpochInputReplay) => void | Promise<void>,
    assertEpoch?: () => void,
  ): Promise<void> {
    const { namespace, configPath } = this.#options;
    const lease = await this.#publicationLease(namespace, configPath);
    try {
      try {
        await this.#assertCurrentWithInputs(cache, assertCurrent);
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
        () => this.#assertCurrentWithInputs(cache, assertCurrent),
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

  #validateParent(
    references: readonly AnalysisBlockReference[],
    scopes?: ReadonlySet<string>,
    blocks?: Map<string, Buffer>,
  ): boolean {
    let reused = 0;
    let read = 0;
    try {
      this.#blocks.withVerifiedReadSession(() => {
        for (const reference of references) {
          const isSelected =
            !scopes || reference.scope === null || scopes.has(reference.scope);
          // A disk selection reads and checks its own blocks in the decoder.
          if (isSelected && !blocks) continue;
          const stamp = this.#parentStamps.get(reference);
          if (
            !isSelected &&
            stamp &&
            this.#blocks.matchesStamp(reference, stamp)
          ) {
            reused++;
            continue;
          }
          let current: string | undefined;
          const bytes = this.#blocks.read(reference, 'read-block', (value) => {
            current = value;
          });
          checkBlockDigest(reference, bytes);
          if (current) this.#parentStamps.set(reference, current);
          read++;
          if (isSelected) blocks!.set(reference.digest, bytes);
        }
      });
    } catch {
      return false;
    }
    const profile = currentProfile();
    profile?.metric(
      'snapshot.reused-parent-blocks',
      ['invocation'],
      'calls',
      reused,
    );
    profile?.metric(
      'snapshot.checked-parent-blocks',
      ['invocation'],
      'calls',
      read,
    );
    return true;
  }

  #source(
    index: Buffer | undefined,
    shouldRestore: boolean,
    scopes?: ReadonlySet<string>,
  ): SnapshotSource {
    const disk = { kind: 'disk', index } as const;
    if (
      !shouldRestore ||
      this.#baseline.kind === 'unavailable' ||
      this.#options.blockReadFilter
    )
      return disk;
    const candidate = residentAnalysis()?.borrow<MemoryCandidate>(
      this.#candidateKey(),
    );
    if (!candidate) return disk;
    const parent =
      this.#baseline.kind === 'present' ? this.#baseline.revision : undefined;
    if (candidate.parent !== parent) return disk;
    // A session delta may replace a corrupt block. Verify the complete
    // physical parent, including replaced blocks, before using the delta.
    if (candidate.baseBlocks.length === 0)
      return { kind: 'session', ...candidate };
    const blocks = new Map(candidate.blocks);
    if (!this.#validateParent(candidate.baseBlocks, scopes, blocks))
      return disk;
    currentProfile()?.metric(
      'snapshot.session-candidate',
      ['invocation'],
      'calls',
      1,
    );
    return { kind: 'session', ...candidate, blocks };
  }

  #decodeSnapshot(
    source: SnapshotSource,
    shouldRestore: boolean,
    options?: {
      physicalLookup?: string;
      skipCode?: string;
      selection?: AnalysisBlockReadFilter;
      captureStartup?: CaptureStoredStartup;
    },
  ): AnalysisSnapshot | undefined {
    const physical =
      source.kind === 'disk' &&
      residentAnalysis() &&
      !this.#options.blockReadFilter &&
      !options?.selection
        ? new Map<string, AnalysisBlockReference>()
        : undefined;
    const decoder = new AnalysisSnapshotDecoder({
      ...this.#options,
      blockReadFilter: options?.selection ?? this.#options.blockReadFilter,
      captureStartup: options?.captureStartup,
      metrics: this.#diagnosticMetrics,
      readBlock: (reference) => {
        const start =
          this.#diagnosticMetrics === undefined ? undefined : performance.now();
        const bytes =
          source.kind === 'session'
            ? source.blocks.get(reference.digest)
            : this.#blocks.read(
                reference,
                'read-block',
                physical
                  ? (stamp) => this.#parentStamps.set(reference, stamp)
                  : undefined,
              );
        if (bytes === undefined)
          throw new Error('Missing session analysis block.');
        physical?.set(reference.digest, reference);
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
    const result =
      source.kind === 'disk'
        ? this.#blocks.withVerifiedReadSession(() =>
            decoder.decode(source.index, shouldRestore, options),
          )
        : decoder.decode(source.index, shouldRestore, options);
    if (options?.selection) return result;
    this.#baseBlocks = result
      ? source.kind === 'session'
        ? source.baseBlocks
        : physical && physical.values().toArray()
      : physical && decoder.unrelated
        ? []
        : undefined;
    this.sessionConfigTimes =
      source.kind === 'session' ? source.configTimes : undefined;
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
    assertCurrent: (replay?: EpochInputReplay) => void | Promise<void>,
    assertEpoch?: () => void,
  ): Promise<void> {
    if (this.#isStoredModelUnchanged(cache)) {
      await this.#assertCurrentWithInputs(cache, assertCurrent);
      this.#record({ name: 'analysis-cache', kind: 'unchanged', count: 1 });
      this.#recordPublication('not-published', 'snapshot-unchanged');
      return;
    }
    await this.#publishChanged(cache, assertCurrent, assertEpoch);
  }
  // A read-only projection owns one flat set of replacement blocks. It
  // never changes the writer baseline or inherits publication authority.
  #retainCandidate(candidate: MemoryCandidate, written: number): void {
    const estimate =
      candidate.index.length +
      (candidate.configTimes?.size ?? 0) * 256 +
      (candidate.baseBlocks.length + candidate.references.length) * 256 +
      candidate.blocks.values().reduce((sum, block) => sum + block.length, 0);
    residentAnalysis()!.retain(this.#candidateKey(), candidate, estimate, [
      this.path,
      this.#options.configPath,
    ]);
    const profile = currentProfile();
    profile?.metric('snapshot.delta-bytes', ['invocation'], 'bytes', estimate);
    profile?.metric(
      'snapshot.new-block-bytes',
      ['invocation'],
      'bytes',
      written,
    );
  }

  // Keep the same full candidate for the next bounded or expanded read.
  // Only validated source rows may be replaced. An independent writer must
  // still qualify all inputs and the physical publication baseline.
  #stageSelection(
    cache: NativeAnalysisCache,
    source: SnapshotSource,
    scopes: ReadonlySet<string>,
    retire: ReadonlySet<string>,
    baseBlocks: readonly AnalysisBlockReference[],
  ): (() => void) | undefined {
    const previous = cache.previous;
    if (
      !previous ||
      previous.header.revision !== this.#selectedRevision ||
      this.#publicationBlocker(cache) ||
      !this.#isBaselineCurrent()
    )
      return undefined;
    if (cache.inputs.changedPaths.size === 0)
      return () => {
        // No records changed. The existing candidate already has this revision.
      };
    const session = source.kind === 'session' ? source : undefined;
    const publication = snapshotPublication(cache);
    const inherited = new Set(baseBlocks.map((block) => block.digest));
    const bytes = new Map<string, Buffer>();
    const references: AnalysisBlockReference[] = [];
    let count = 0;
    let written = 0;
    const current = session?.references ?? baseBlocks;
    for (const block of current) {
      if (block.scope && retire.has(block.scope)) continue;
      if (block.kind === 'src' && block.scope && scopes.has(block.scope)) {
        const next = captureSourceUpdate(
          publication,
          block.scope,
          previous,
          storedSourceScopeSummaries(previous)?.sharedCoverageDigests,
        );
        if (!next) return undefined;
        count++;
        references.push(next.reference);
        if (!inherited.has(next.reference.digest)) {
          bytes.set(next.reference.digest, next.bytes);
          written += next.bytes.length;
        }
      } else {
        references.push(block);
        if (inherited.has(block.digest)) continue;
        const prior = session?.blocks.get(block.digest);
        if (!prior) return undefined;
        bytes.set(block.digest, prior);
      }
    }
    if (count !== scopes.size) return undefined;
    const revision = publication.header.revision;
    this.#retainCandidate(
      {
        parent:
          this.#baseline.kind === 'present'
            ? this.#baseline.revision
            : undefined,
        configTimes: session?.configTimes,
        baseBlocks,
        references,
        index: ownedUtf8Buffer(
          JSON.stringify({
            header: { ...previous.header, revision },
            configModules: previous.configModules,
            storage: { version: ANALYSIS_STORAGE, blocks: references },
          }),
        ),
        blocks: bytes,
      },
      written,
    );
    return () => {
      this.#selectedRevision = revision;
    };
  }

  #rememberedBlocks(
    cache: NativeAnalysisCache,
    snapshot: SnapshotPublication,
    token: symbol,
  ): EncodedBlock[] | undefined {
    if (
      this.#batchTokens.get(cache) !== token ||
      this.#baseline.kind !== 'absent' ||
      !this.#selectedRevision ||
      cache.previous ||
      !cache.configModules.complete ||
      cache.inputs.changedPaths.size > 0 ||
      cache.inputs.toolchainChanged ||
      requestSignal()?.aborted
    )
      return undefined;
    this.#batchTokens.delete(cache);
    const candidate = residentAnalysis()?.borrow<MemoryCandidate>(
      this.#candidateKey(),
      (entry) => entry.batchToken === token,
    );
    if (
      !candidate ||
      candidate.parent !== undefined ||
      candidate.baseBlocks.length > 0
    )
      return undefined;
    const { references, blocks, index } = candidate;
    const scopes = new Set(references.map(({ scope }) => scope));
    scopes.delete(null);
    if (
      scopes.size !== snapshot.projectScopes.length ||
      snapshot.projectScopes.some((scope) => !scopes.has(scope))
    )
      return undefined;
    const expected = JSON.stringify({
      header: {
        ...snapshot.header,
        revision: this.#selectedRevision,
        baselineTime: undefined,
      },
      configModules: snapshot.configModules,
      storage: { version: ANALYSIS_STORAGE, blocks: references },
    });
    if (!index.equals(Buffer.from(expected))) return undefined;
    const encoded: EncodedBlock[] = [];
    try {
      for (const reference of references) {
        const bytes = blocks.get(reference.digest);
        if (!bytes) return undefined;
        checkBlockDigest(reference, bytes);
        encoded.push({ reference: { ...reference }, bytes });
      }
    } catch {
      return undefined;
    }
    return encoded;
  }

  async remember(
    cache: NativeAnalysisCache,
    firstBatch?: symbol,
  ): Promise<void> {
    const resident = residentAnalysis();
    const base = this.#baseline;
    if (
      !resident ||
      base.kind === 'unavailable' ||
      (base.kind === 'present' && !this.#baseBlocks) ||
      this.#publicationBlocker(cache) !== undefined ||
      !cache.configModules.complete ||
      requestSignal()?.aborted
    )
      return;
    if (cache.previous && cache.isUnchanged()) return;
    const baseBlocks = this.#baseBlocks ?? [];
    const reservations: (() => void)[] = [];
    const staged = stageResidentPublication();
    try {
      const snapshot = snapshotPublication(cache);
      const inherited = new Set(baseBlocks.map((block) => block.digest));
      const previous = resident.borrow<MemoryCandidate>(this.#candidateKey());
      const bytes = new Map<string, Buffer>();
      let written = 0;
      const scopes = captureProjectScopes(
        snapshot,
        (block, rows, sharedCoverage) => {
          if (!inherited.has(block.reference.digest)) {
            // Previously owned bytes are immutable. A matching digest is
            // sufficient for storage sharing, never for input admission.
            const existing = previous?.blocks.get(block.reference.digest);
            if (existing && existing.length === block.reference.bytes) {
              checkBlockDigest(block.reference, existing);
              bytes.set(block.reference.digest, existing);
              return block.reference;
            }
            written += block.bytes.length;
            const release = resident.reserveStaging(block.bytes.length);
            if (!release) throw new Error('Resident delta generation changed.');
            reservations.push(release);
            bytes.set(block.reference.digest, copyOwnedBuffer(block.bytes));
            if (rows) staged?.capture(block, rows, sharedCoverage);
          }
          return block.reference;
        },
        undefined,
        { shareCoverageIndexes: true },
      );
      const batch = activeProjectBatch();
      const signal = requestSignal();
      let step = scopes.next();
      while (!step.done) {
        if (batch) await setImmediate(undefined, { signal });
        step = scopes.next();
      }
      const blocks = step.value;
      // The new index alone selects live scopes. Keep every physical parent
      // block for verification, including scopes retired by this batch.
      const index = ownedUtf8Buffer(
        JSON.stringify({
          header: {
            ...snapshot.header,
            baselineTime: cache.previous?.header.baselineTime,
          },
          configModules: snapshot.configModules,
          storage: { version: ANALYSIS_STORAGE, blocks },
        }),
      );
      const candidate: MemoryCandidate = {
        residentContentCutoff: base.kind === 'absent' ? Date.now() : undefined,
        batchToken:
          firstBatch &&
          batch &&
          !previous &&
          base.kind === 'absent' &&
          !cache.previous &&
          baseBlocks.length === 0 &&
          cache.allowResidentReuse
            ? firstBatch
            : undefined,
        parent: base.kind === 'present' ? base.revision : undefined,
        baseBlocks,
        references: blocks,
        configTimes: cache.inputs.configTimes(),
        index,
        blocks: bytes,
      };
      if (this.#isBaselineCurrent() && !requestSignal()?.aborted) {
        staged?.commit();
        this.#selectedRevision = snapshot.header.revision;
        for (const release of reservations) release();
        this.#retainCandidate(candidate, written);
        if (candidate.batchToken)
          this.#batchTokens.set(cache, candidate.batchToken);
      }
    } catch {
      // A non-publishable read-only projection cannot fail a completed analysis.
    } finally {
      for (const release of reservations) release();
      staged?.close();
    }
  }

  get publishedBaselineRevision(): string | undefined {
    return this.#storedRevision !== undefined &&
      this.#baseline.kind === 'present'
      ? this.#baseline.revision
      : undefined;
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
    const capture = options.captureStartup;
    const residentContentCutoff =
      source.kind === 'session' ? source.residentContentCutoff : undefined;
    const snapshot = this.#decodeSnapshot(source, shouldRestore, {
      captureStartup:
        capture && residentContentCutoff !== undefined
          ? (startup) => capture({ ...startup, residentContentCutoff })
          : capture,
      physicalLookup,
      skipCode: shouldRestore ? undefined : 'force-skip-restore',
    });
    this.candidateOrigin =
      source.kind === 'disk'
        ? 'prior-disk'
        : source.baseBlocks.length === 0
          ? 'invocation-memory'
          : 'mixed';
    this.#publishedIndex = undefined;
    this.#selectedRevision = snapshot?.header.revision;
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

  // A client may publish after the batch finishes. Bind the exact staged
  // index to a separate reader, keeping the original writer's CAS baseline.
  publishedReader(
    index: AnalysisSnapshotIndex,
  ): Pick<AnalysisCacheStore, 'readSelection'> {
    const reader = new AnalysisCacheStore(this.#options);
    reader.#baseline = {
      kind: 'present',
      revision: physicalRevision(Buffer.from(`${JSON.stringify(index)}\n`))!,
    };
    reader.#baseBlocks = index.storage.blocks;
    // Staging already checked pre-existing blocks against their digests.
    // Newly written blocks have no matching proof until their first read.
    for (const block of index.storage.blocks) {
      const stamp = this.#parentStamps.get(block);
      if (stamp) reader.#parentStamps.set(block, stamp);
    }
    reader.#selectedRevision = index.header.revision;
    return reader;
  }

  // Open a read-only slice of the exact publication that supplied this view.
  // The same decoder checks the physical parent, schema, block digests and
  // cross-page joins. A slice never replaces the writer's complete baseline.
  readSelection(
    scopes: ReadonlySet<string>,
    retire: ReadonlySet<string>,
    captureStartup: CaptureStoredStartup,
  ): AnalysisSelection | undefined {
    if (
      !this.#selectedRevision ||
      !residentAnalysis() ||
      this.#options.blockReadFilter
    )
      return undefined;
    const index = this.#readBytes('read-bytes');
    if (!this.#matchesBaseline(index)) return undefined;
    const source = this.#source(index, true, scopes);
    const snapshot = this.#decodeSnapshot(source, true, {
      selection: { scopes },
      captureStartup,
    });
    if (snapshot?.header.revision !== this.#selectedRevision) return undefined;
    const baseBlocks = this.#baseBlocks ?? [];
    if (
      source.kind === 'disk' &&
      (baseBlocks.length === 0 || !this.#validateParent(baseBlocks, scopes))
    )
      return undefined;
    return {
      snapshot,
      liveConfigTimes:
        source.kind === 'session' ? source.configTimes : undefined,
      stage: (cache) =>
        this.#stageSelection(cache, source, scopes, retire, baseBlocks),
    };
  }

  stageDetachedPublication(
    cache: NativeAnalysisCache,
    firstBatch?: symbol,
  ): StagedDetachedPublication {
    const candidateKey = this.#candidateKey();
    const blocker = this.#publicationBlocker(cache);
    if (blocker !== undefined) {
      return {
        candidateKey,
        payload: { kind: 'not-publishable', reason: blocker },
      };
    }
    const baseline: DetachedCacheBaseline =
      this.#baseline.kind === 'present'
        ? { kind: 'present', revision: this.#baseline.revision }
        : { kind: 'absent' };
    if (this.#isStoredModelUnchanged(cache)) {
      return {
        candidateKey,
        payload: {
          kind: 'unchanged',
          baseline,
          configPath: this.#options.configPath,
        },
      };
    }
    const staged = stageResidentPublication();
    try {
      const snapshot = snapshotPublication(cache);
      snapshot.header.baselineTime = Date.now();
      const { index, blocks } = this.#blocks.stage(
        snapshot,
        staged,
        this.#parentStamps,
        firstBatch && this.#rememberedBlocks(cache, snapshot, firstBatch),
        this.#verifiedParentStamps(),
      );
      return {
        candidateKey,
        payload: {
          kind: 'write',
          baseline,
          blocks,
          configPath: this.#options.configPath,
          configVersion: this.#options.configVersion,
          identity: this.identity,
          index,
        },
        staged,
      };
    } catch (error) {
      staged?.close();
      throw error;
    }
  }

  async publish(
    cache: NativeAnalysisCache,
    assertCurrent: (replay?: EpochInputReplay) => void | Promise<void> = () => {
      // Direct callers have no additional invocation observations.
    },
    assertEpoch?: () => void,
  ): Promise<void> {
    const blocker = this.#publicationBlocker(cache);
    if (blocker !== undefined) {
      await this.#assertCurrentWithInputs(cache, assertCurrent);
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

export async function publishDetachedAnalysisCache(options: {
  assertCurrent: () => void | Promise<void>;
  namespace: LiminaArtifactNamespace;
  publication: DetachedCachePublicationPayload;
  readBlock?: (digest: string, size: number) => Promise<Buffer>;
}): Promise<{
  lastWriteFailed: boolean;
  published: boolean;
  publishedIndexBytes?: Buffer;
}> {
  const { assertCurrent, namespace, publication } = options;
  const profile = currentProfile();
  if (publication.kind === 'not-publishable') {
    await assertCurrent();
    profile?.decision(
      'analysis-snapshot',
      {
        stage: 'publication',
        outcome: 'not-published',
        causes: [{ code: publication.reason }],
      },
      undefined,
    );
    return { lastWriteFailed: false, published: false };
  }
  const indexPath = resolveArtifactNamespacePath(
    namespace,
    'cache',
    'analysis-v2',
    analysisHash(publication.configPath),
    'index.liminainfo',
  );
  if (publication.kind === 'unchanged') {
    await assertCurrent();
    profile?.decision(
      'analysis-snapshot',
      {
        stage: 'publication',
        outcome: 'not-published',
        causes: [{ code: 'snapshot-unchanged' }],
      },
      profile.path(publication.configPath),
    );
    return { lastWriteFailed: false, published: false };
  }
  const readDiskRevision = ():
    | { kind: 'absent' }
    | { kind: 'present'; revision: string }
    | { kind: 'unavailable' } => {
    try {
      const bytes = readAnalysisCacheFile(
        namespace,
        indexPath,
        'check-baseline',
      );
      return bytes === undefined
        ? { kind: 'absent' }
        : { kind: 'present', revision: physicalRevision(bytes)! };
    } catch (error) {
      return { kind: isAbsent(error) ? 'absent' : 'unavailable' };
    }
  };
  const isBaselineMatching = (): boolean => {
    const current = readDiskRevision();
    return publication.baseline.kind === 'present'
      ? current.kind === 'present' &&
          current.revision === publication.baseline.revision
      : current.kind === 'absent';
  };
  await assertArtifactPathOperationSafe(namespace, indexPath);
  const lease = await acquireCrossProcessWriteLease(
    namespace.canonicalRootDir,
    { leaseName: `analysis-${analysisHash(publication.configPath)}` },
  );
  const blocks = new AnalysisCacheBlocks(namespace, path.dirname(indexPath));
  const start = profile === undefined ? undefined : performance.now();
  let encoded = '';
  let isCommitted = false;
  let writtenPaths: readonly string[] = [];
  try {
    await assertCurrent();
    if (!isBaselineMatching()) {
      profile?.decision(
        'analysis-snapshot',
        {
          stage: 'publication',
          outcome: 'not-published',
          causes: [{ code: 'writer-superseded' }],
        },
        profile.path(publication.configPath),
      );
      return { lastWriteFailed: false, published: false };
    }
    const written = await blocks.writePreparedBlocks(
      publication.index,
      publication.blocks,
      publication.deferred ? options.readBlock : undefined,
    );
    writtenPaths = written.writtenPaths;
    try {
      await writeJsonAtomically(namespace, indexPath, publication.index, {
        observePayloadWrite: snapshotWriteObserver('write-index'),
        serialize: () => {
          encoded = JSON.stringify(publication.index);
          return encoded;
        },
        rename: async (from, to) => {
          await assertPublicationCurrent(assertCurrent);
          if (!isBaselineMatching()) {
            throw new Error(
              'Analysis snapshot revision changed before publication.',
            );
          }
          renameSync(from, to);
          isCommitted = true;
          if (profile !== undefined && start !== undefined)
            recordSnapshotPublication(
              profile,
              performance.now() - start,
              Buffer.byteLength(encoded) + 1 + written.writtenBytes,
            );
          profile?.decision(
            'analysis-snapshot',
            { stage: 'publication', outcome: 'published' },
            profile.path(publication.configPath),
          );
        },
      });
    } catch (error) {
      if (
        !isCommitted &&
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string'
      ) {
        throw new CacheStorageWriteError(error as Error & { code: string });
      }
      throw error;
    }
    const publishedIndexBytes = ownedUtf8Buffer(`${encoded}\n`);
    await blocks.sweepUnreachable(publication.index.storage.blocks);
    return { lastWriteFailed: false, published: true, publishedIndexBytes };
  } catch (error) {
    if (!isCommitted) blocks.rollbackWrittenBlocks(writtenPaths);
    if (!isStorageError(error)) throw error;
    return { lastWriteFailed: !isCommitted, published: false };
  } finally {
    await lease.release();
  }
}
