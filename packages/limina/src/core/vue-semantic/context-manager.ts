import type { VueProjectSemanticIdentity } from '#checkers';
import { availableEvidenceMemoryBytes } from '#utils/evidence-budget';
import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import { currentProfile } from '../../application/analysis/observability';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import type {
  VueQuery,
  VueQueryKind,
  VueQueryResults,
} from '../analysis-cache/vue-contracts';
import { retainVueExecutionInputs } from '../analysis-cache/vue-execution-inputs';
import type { VueGraphFactReader } from '../analysis-cache/vue-graph-facts';
import type { VueInputTrace } from '../analysis-cache/vue-inputs';
import { observeWork } from '../analysis-profile';
import type { ImportRecord } from '../import-analysis/records';
import { VueSemanticContext } from './context-handle';
import { vueProfileConfigPath } from './output-identity';

interface ProcessWideVueContextEntry {
  readonly configKey: string;
  readonly context: VueSemanticContext;
  readonly owners: Set<VueSemanticContextManager>;
}

const MAX_PROCESS_WIDE_VUE_CONTEXTS = 12;
const processWideVueContexts = new Map<string, ProcessWideVueContextEntry>();

function maxProcessWideVueContexts(): number {
  const budgetSlots = Math.floor(
    availableEvidenceMemoryBytes() / (192 * 1024 ** 2),
  );
  return Math.max(1, Math.min(MAX_PROCESS_WIDE_VUE_CONTEXTS, budgetSlots));
}

function disposeContextEntry(
  id: string,
  entry: ProcessWideVueContextEntry,
): void {
  processWideVueContexts.delete(id);
  entry.owners.clear();
  entry.context.dispose();
}

function getReusableEntry(
  identity: VueProjectSemanticIdentity,
  trace: VueInputTrace | undefined,
): ProcessWideVueContextEntry | undefined {
  const entry = processWideVueContexts.get(identity.id);
  if (entry === undefined) return undefined;
  if (entry.context.analysisTrace !== trace) {
    disposeContextEntry(identity.id, entry);
    return undefined;
  }
  entry.context.assertActive();
  // Refresh LRU order.
  processWideVueContexts.delete(identity.id);
  processWideVueContexts.set(identity.id, entry);
  return entry;
}

function evictStaleOrExcessContexts(
  configKey: string,
  maxContexts: number,
): void {
  for (const [id, entry] of processWideVueContexts) {
    if (entry.configKey === configKey) {
      disposeContextEntry(id, entry);
    }
  }
  while (processWideVueContexts.size >= maxContexts) {
    const oldest = processWideVueContexts.entries().next().value;
    if (oldest === undefined) break;
    disposeContextEntry(oldest[0], oldest[1]);
  }
}

function recordProgramCreation(options: {
  elapsedMs: number;
  metrics: AnalysisMetricsRecorder | undefined;
  program: ts.Program;
}): void {
  if (options.metrics === undefined) return;
  options.metrics.record({
    durationMs: Math.max(0, options.elapsedMs),
    name: 'program-create-duration',
    provider: 'vue',
  });
  options.metrics.record({ name: 'vue-program-create', provider: 'vue' });
  options.metrics.record({
    count: options.program.getSourceFiles().length,
    name: 'program-source-file-count',
    provider: 'vue',
  });
}

function releaseIdentityOwner(
  manager: VueSemanticContextManager,
  identityId: string,
): void {
  const entry = processWideVueContexts.get(identityId);
  if (entry === undefined) return;
  entry.owners.delete(manager);
  if (entry.owners.size === 0) {
    disposeContextEntry(identityId, entry);
  }
}

function releaseAllManagerOwners(manager: VueSemanticContextManager): void {
  for (const [id, entry] of processWideVueContexts) {
    if (!entry.owners.delete(manager)) continue;
    if (entry.owners.size === 0) {
      disposeContextEntry(id, entry);
    }
  }
}

export class VueSemanticContextManager {
  readonly #metrics: AnalysisMetricsRecorder | undefined;

  #disposed = false;

  readonly analysisCache: NativeAnalysisCache | undefined;
  constructor(
    metrics?: AnalysisMetricsRecorder,
    analysisCache?: NativeAnalysisCache,
  ) {
    this.analysisCache = analysisCache;
    this.#metrics = metrics;
  }

  #assertActive(): void {
    if (this.#disposed) {
      throw new Error('Vue semantic context manager was disposed.');
    }
  }

  acquire(identity: VueProjectSemanticIdentity): VueSemanticContext {
    this.#assertActive();
    const trace = this.analysisCache?.vue.trace(identity);
    const reusable = getReusableEntry(identity, trace);
    if (reusable !== undefined) {
      retainVueExecutionInputs(reusable.context.identity, identity);
      reusable.owners.add(this);
      return reusable.context;
    }
    const configKey = normalizeAbsolutePath(vueProfileConfigPath(identity));
    evictStaleOrExcessContexts(configKey, maxProcessWideVueContexts());
    const observer = currentProfile();
    const project = observer?.project(vueProfileConfigPath(identity));
    const context = observeWork(
      observer,
      'vue-context-create',
      () =>
        new VueSemanticContext(
          identity,
          ({ durationMs, program }) =>
            recordProgramCreation({
              elapsedMs: durationMs,
              metrics: this.#metrics,
              program,
            }),
          trace,
        ),
      project === undefined ? undefined : ['project', project],
    );
    context.profileScope(observer);
    processWideVueContexts.set(identity.id, {
      configKey,
      context,
      owners: new Set([this]),
    });
    return context;
  }

  graphFacts(
    identity: VueProjectSemanticIdentity,
  ): VueGraphFactReader | undefined {
    this.#assertActive();
    return this.analysisCache?.vue.graphFacts(identity, () => !this.#disposed);
  }

  hasActiveContext(identity: VueProjectSemanticIdentity): boolean {
    this.#assertActive();
    const active = processWideVueContexts.get(identity.id)?.context;
    if (active === undefined) return false;
    const trace = this.analysisCache?.vue.existingTrace(identity);
    return active.analysisTrace === trace;
  }

  hasActiveCachedContext(identity: VueProjectSemanticIdentity): boolean {
    this.#assertActive();
    const active = processWideVueContexts.get(identity.id)?.context;
    const cache = this.analysisCache;
    return (
      cache !== undefined &&
      !cache.inputs.toolchainChanged &&
      active?.analysisTrace !== undefined &&
      active.analysisTrace === cache.vue.existingTrace(identity)
    );
  }

  readExistingCompilerSource(
    identity: VueProjectSemanticIdentity,
    file: string,
  ): readonly ImportRecord[] | undefined {
    this.#assertActive();
    return this.analysisCache?.vue.readExistingCompilerSource(identity, file);
  }

  readExistingCompilerResolution(
    identity: VueProjectSemanticIdentity,
    record: ImportRecord,
  ): VueQueryResults['resolution'] | undefined {
    this.#assertActive();
    return this.analysisCache?.vue.readExistingCompilerResolution(
      identity,
      record,
    );
  }

  query<K extends VueQueryKind>(
    query: VueQuery<K>,
  ): VueQueryResults[K] | undefined {
    this.#assertActive();
    return this.analysisCache === undefined
      ? query.collect()
      : this.analysisCache.vue.query(query);
  }

  readQuery<K extends VueQueryKind>(
    query: VueQuery<K>,
  ): VueQueryResults[K] | undefined {
    this.#assertActive();
    return this.analysisCache === undefined
      ? query.collect()
      : this.analysisCache.vue.readQuery(query);
  }

  release(identity: VueProjectSemanticIdentity): void {
    this.#assertActive();
    releaseIdentityOwner(this, identity.id);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    releaseAllManagerOwners(this);
  }
}
