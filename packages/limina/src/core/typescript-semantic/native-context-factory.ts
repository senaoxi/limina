import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import { recordBatchFallback } from '../analysis-cache/batch-observation';
import { captureBoundedContext } from '../analysis-cache/bounded-context-capture';
import type { BoundedObservationPlan } from '../analysis-cache/bounded-observation-plan';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { retainContextExecutionInputs } from '../analysis-cache/execution-inputs';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import { recordCacheHit } from '../analysis-cache/profile-decisions';
import {
  retainQualifiedNativeContext,
  storedContextFacts,
} from '../analysis-cache/restored-context';
import { restoreBoundedObservationQueries } from '../analysis-cache/retained-bounded-queries';
import { nativeCompilerPathPolicy } from './compiler-path-key';
import type {
  TypeScriptSemanticDependencyContext,
  TypeScriptSemanticProject,
} from './contracts';
import {
  extractFileDependencyFacts,
  type FileDependencyFactsReader,
} from './file-dependency-facts';
import { composeNativeContext } from './native-context-composition';
import { failedNativeDependencyContext } from './native-context-failure';
import { nativeContextInputs } from './native-context-inputs';
import { NativeDependencyContext } from './native-dependency-context';
import {
  nativeSourceTextVersion,
  withNativeFingerprintRecords,
} from './native-file-identity';
import {
  NativeObservationAdapter,
  type NativeProgramObservationOptions,
} from './native-observation-adapter';
import { nativeObservationFailureKind } from './native-observation-failure';
import { NativeProgramFrontier } from './native-program-frontier';
import { reserveProgram } from './program-budget';
import type { CaptureNativeRuntimeModuleQuery } from './runtime-module-queries';

type CollectedContext = TypeScriptSemanticDependencyContext & {
  dispose(): void;
};

/**
The publication scope receives only the reads of an accepted collection.
*/
export function createNativeDependencyContext(
  project: TypeScriptSemanticProject,
  cache?: NativeAnalysisCache,
  metrics?: AnalysisMetricsRecorder,
  options?: {
    collectFileDependencyFacts?: boolean;
    syntaxFileNames?: readonly string[];
    captureRuntimeModuleQuery?: CaptureNativeRuntimeModuleQuery;
    runtimeProgram?: 'initial' | 'reopen';
  },
): CollectedContext {
  const reads = new EpochInputs(cache?.inputs);
  const input = reads.collect(() => ({
    ...nativeContextInputs(
      { ...project, admissionMode: 'coverage-bounded' },
      cache,
    ),
    syntaxFiles:
      cache === undefined && options?.collectFileDependencyFacts === true
        ? new Set(
            (options.syntaxFileNames ?? project.fileNames).map(
              normalizeAbsolutePath,
            ),
          )
        : undefined,
    metrics,
  }));
  if (cache && input.queries && options?.runtimeProgram === undefined) {
    const plan = cache.observationPlan(input.project);
    if (plan !== undefined) {
      const partial = observeChangedImporters(input, cache, reads, plan);
      if (partial !== undefined) {
        const { adapter } = partial;
        if (adapter)
          options?.captureRuntimeModuleQuery?.(
            adapter.createRuntimeModuleQuery(),
            // An unchanged root can also be loaded transitively by the partial Program.
            (file) =>
              !partial.restoredFiles.has(normalizeAbsolutePath(file)) &&
              adapter.program.getSourceFile(file) !== undefined,
          );
        return partial.context;
      }
      recordBatchFallback();
      cache.fallback('partial-inventory-unqualified');
      input.queries.ids.clear();
    }
  }
  const context = reads.collect(() => {
    try {
      const observed = observeProgram(
        input,
        cache,
        options?.collectFileDependencyFacts === true,
      );
      options?.captureRuntimeModuleQuery?.(
        observed.adapter.createRuntimeModuleQuery(),
      );
      return observed.context;
    } catch (error) {
      if (nativeObservationFailureKind(error) === 'input-drift') throw error;
      return failedNativeDependencyContext(input, error);
    }
  });
  const ids =
    input.queries?.ids ??
    (input.captureStagedOutput ? new Set<string>() : undefined);
  const stagedFiles =
    input.project.stagedOutputIdentity === undefined
      ? undefined
      : reads.stagedFiles();
  // The borrowed context remains authoritative. A temporary Program
  // needed for a runtime miss must not supersede its evidence or binding.
  const record =
    ids &&
    cache &&
    (options?.runtimeProgram === 'reopen'
      ? undefined
      : captureBoundedContext({
          project: input.project,
          context,
          cache,
          queryIds: ids,
          discovery: reads.snapshot({
            physicalOnly: input.captureStagedOutput,
          }),
          stagedFiles,
        }));
  retainContextExecutionInputs(
    context.nativeEvidence,
    input.project.configPath,
    reads,
    ids &&
      cache && { cache, ids, environment: record?.environment.dependencies },
    stagedFiles,
  );
  return context;
}

function createProgramSyntaxReader(
  input: NativeProgramObservationOptions,
  cache: NativeAnalysisCache | undefined,
  shouldCollectFileDependencyFacts: boolean,
): FileDependencyFactsReader | undefined {
  if (cache !== undefined) {
    return (file: string, text: string, sourceFile?: ts.SourceFile) => {
      const project = input.project;
      const hasPhysicalWitness =
        input.queries !== undefined ||
        (project.stagedOutputIdentity !== undefined &&
          !project.virtualFiles?.has(file));
      return cache.captureFileSyntax(
        file,
        text,
        hasPhysicalWitness ? project : undefined,
        sourceFile,
      );
    };
  }
  return shouldCollectFileDependencyFacts
    ? (file: string, text: string, sourceFile?: ts.SourceFile) =>
        extractFileDependencyFacts(
          file,
          text,
          nativeSourceTextVersion(text, sourceFile),
          sourceFile,
        )
    : undefined;
}

function observeProgram(
  input: NativeProgramObservationOptions,
  cache?: NativeAnalysisCache,
  shouldCollectFileDependencyFacts = false,
) {
  if (cache !== undefined) {
    input.metrics?.record({
      name: 'analysis-cache',
      kind: 'context-rebuilt',
      provider: 'typescript',
      context: input.project.configPath,
      count: 1,
    });
    cache.recordProgram();
  }
  return withNativeFingerprintRecords(() => {
    const budget = reserveProgram(
      input.observationRootNames ?? input.project.fileNames,
      input.project.virtualFiles,
    );
    try {
      const adapter = new NativeObservationAdapter(
        {
          ...input,
          collectSyntaxParents:
            cache !== undefined || shouldCollectFileDependencyFacts,
        },
        undefined,
        budget,
      );
      const context = new NativeDependencyContext(
        input,
        adapter,
        createProgramSyntaxReader(
          input,
          cache,
          shouldCollectFileDependencyFacts,
        ),
      );
      return { adapter, context };
    } finally {
      budget?.release();
    }
  });
}

function observeChangedImporters(
  input: NativeProgramObservationOptions,
  cache: NativeAnalysisCache,
  baseReads: EpochInputs,
  plan: BoundedObservationPlan,
):
  | {
      adapter?: NativeObservationAdapter;
      context: NativeDependencyContext;
      restoredFiles: ReadonlySet<string>;
    }
  | undefined {
  const reads = new EpochInputs(cache.inputs);
  reads.append(baseReads);
  const result = reads.run(() => {
    const observed =
      plan.observationRoots.length > 0
        ? observeProgram(
            { ...input, observationRootNames: plan.observationRoots },
            cache,
          )
        : undefined;
    const { project } = input;
    const composed = composeNativeContext({
      adapter: observed?.adapter ?? {
        options: input,
        references: new Map(),
        frontier: new NativeProgramFrontier(
          project.coverageConfigPath ??
            project.sourceConfigPath ??
            project.configPath,
          project.fileNames,
          input.coverage,
          project.declarationContextValidation,
          nativeCompilerPathPolicy().key,
        ),
      },
      observed: observed?.context,
      previous: storedContextFacts(
        input.context.id,
        plan.record,
        cache.previous!.importers,
      ),
      reusableFiles: plan.reusableFiles,
      readPreviousSyntax: (file) =>
        cache.previousFileSyntax(input.project, file),
    });
    return composed && { ...composed, adapter: observed?.adapter };
  });
  if (result === undefined) return undefined;
  reads.append(plan.priorDiscovery);
  const ids = restoreBoundedObservationQueries(
    cache,
    plan,
    input.queries!.ids,
    result.restoredFiles,
    result.restoredLibraryNames,
  );
  const { context } = result;
  const record = captureBoundedContext({
    project: input.project,
    context,
    cache,
    queryIds: ids,
    discovery: reads.snapshot(),
    requireComplete: true,
  });
  if (record === undefined) return undefined;
  retainContextExecutionInputs(
    context.nativeEvidence,
    input.project.configPath,
    reads,
    { cache, ids, environment: record.environment.dependencies },
  );
  retainQualifiedNativeContext(context);
  reads.publish();
  cache.increment('partialContexts');
  for (const file of result.restoredFiles) {
    cache.increment('restoredImporters');
    recordCacheHit('importer-facts', cache.previousOrigin, file);
  }
  return result;
}
