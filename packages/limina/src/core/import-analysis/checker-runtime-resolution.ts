import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { vueResolutionRequest } from '../analysis-cache/vue-graph-facts';
import { astroRuntimeResolutionKey } from '../astro-semantic/cache';
import { createAstroCheckerResolution } from '../astro-semantic/resolution-candidate';
import type { FrameworkSemanticKind } from '../framework-semantic/contracts';
import {
  isFrameworkRuntimeCandidate,
  resolveFrameworkRuntimeOccurrence,
} from '../framework-semantic/runtime-dependencies';
import { createSvelteModuleTarget } from '../svelte-semantic/module-resolution';
import { isModuleImportRecord } from '../typescript-semantic/import-record';
import { createVueCheckerResolution } from '../vue-semantic/resolution';
import { lockedCheckerEvidence } from './checker-resolution-provider';
import type { ProviderDependencies } from './resolution-provider-types';
import type { ImportAnalysisContext, ModuleResolutionPair } from './types';

type RuntimeResolver = NonNullable<
  ImportAnalysisContext['resolveCheckerRuntimeImportEvidence']
>;
type RuntimeOptions = Parameters<RuntimeResolver>[0];

function missingContextPair(
  framework: FrameworkSemanticKind,
  identityId: string,
): ModuleResolutionPair {
  return {
    oxc: null,
    semanticFailure: {
      framework,
      reason: 'The locked checker has no runtime module resolution context.',
      scopeIdentity: identityId,
      stage: 'context-creation',
    },
    typescript: null,
  };
}

function runtimeFailurePair(
  framework: FrameworkSemanticKind,
  identityId: string,
  error: unknown,
): ModuleResolutionPair {
  return {
    oxc: null,
    semanticFailure: {
      framework,
      reason: error instanceof Error ? error.message : String(error),
      scopeIdentity: identityId,
      stage: 'module-resolution',
    },
    typescript: null,
  };
}

function resolveVueRuntimePair(
  dependencies: ProviderDependencies,
  options: RuntimeOptions,
  identityId: string,
): ModuleResolutionPair {
  const identity = options.context.vueSemanticIdentity;
  const manager = dependencies.vueSemanticContexts;
  if (identity === undefined || manager === undefined)
    return missingContextPair('vue', identityId);
  let failure: ModuleResolutionPair | undefined;
  const resolved = manager.query({
    identity,
    kind: 'runtime-resolution',
    request: vueResolutionRequest(options.importRecord),
    collect: () => {
      let result:
        | ReturnType<typeof resolveFrameworkRuntimeOccurrence>
        | undefined;
      try {
        const context = manager.acquire(identity);
        result = resolveFrameworkRuntimeOccurrence({
          compiler: context.tsModule,
          compilerRequests: context.compilerRequests,
          program: context.program,
          resolve: context.resolveRuntimeModule,
          target: (resolvedModule) =>
            createVueCheckerResolution({ context, resolvedModule }),
          occurrence: options.importRecord,
        });
      } catch (error) {
        failure = runtimeFailurePair('vue', identityId, error);
      }
      return result;
    },
  });
  if (resolved === undefined) return failure!;
  return {
    oxc: null,
    semanticEvidence: {
      framework: 'vue',
      identityId,
      provenance: 'direct-source',
      resolutionMode: resolved.resolutionMode,
      semanticSpecifier: options.importRecord.specifier,
      sourceRecord: options.importRecord,
      target: resolved.target,
    },
    typescript: resolved.target,
  };
}

function svelteRuntimeAdapter(
  dependencies: ProviderDependencies,
  options: RuntimeOptions,
):
  | Omit<Parameters<typeof resolveFrameworkRuntimeOccurrence>[0], 'occurrence'>
  | undefined {
  const project = options.context.svelteSemanticProject;
  if (project === undefined) return undefined;
  const context = dependencies.svelteSemanticContexts?.acquire(project);
  if (context === undefined) return undefined;
  const bounded = context.runtimeProgram(options.importRecord);
  return {
    compiler: context.toolchain.tsModule,
    compilerRequests: bounded.compilerRequests,
    program: bounded.program,
    resolve: bounded.resolveRuntimeModule,
    target: (resolved) =>
      createSvelteModuleTarget(resolved, context.toolchain.tsModule)!,
  };
}

function resolveAstroRuntimePair(
  dependencies: ProviderDependencies,
  options: RuntimeOptions,
  identityId: string,
): ModuleResolutionPair {
  const project = options.context.astroSemanticProject;
  const manager = dependencies.astroSemanticContexts;
  if (project === undefined || manager === undefined)
    return missingContextPair('astro', identityId);
  const key = astroRuntimeResolutionKey(options.importRecord);
  manager.tryRestore(project);
  const cached = manager.cache.getRuntimeResolution(project.seed.id, key);
  if (cached !== undefined) {
    cached.reads.publish();
    if (cached.kind === 'failed') {
      return runtimeFailurePair('astro', identityId, new Error(cached.reason));
    }
    return {
      oxc: null,
      semanticEvidence: {
        framework: 'astro',
        identityId,
        provenance: 'direct-source',
        resolutionMode: cached.resolutionMode,
        semanticSpecifier: options.importRecord.specifier,
        sourceRecord: options.importRecord,
        target: cached.target,
      },
      typescript: cached.target,
    };
  }
  const reads = new EpochInputs();
  try {
    const context = manager.acquire(project);
    const { resolutionMode, target } = reads.collect(() =>
      resolveFrameworkRuntimeOccurrence({
        compiler: context.toolchain.tsModule,
        compilerRequests: context.compilerRequests,
        occurrence: options.importRecord,
        program: context.program,
        resolve: context.resolveRuntimeModule,
        target: (resolvedModule) =>
          createAstroCheckerResolution({
            project: context.project,
            resolvedModule,
          }),
      }),
    );
    manager.cache.setRuntimeResolution(project.seed.id, key, {
      kind: 'resolved',
      reads,
      resolutionMode,
      target,
    });
    return {
      oxc: null,
      semanticEvidence: {
        framework: 'astro',
        identityId,
        provenance: 'direct-source',
        resolutionMode,
        semanticSpecifier: options.importRecord.specifier,
        sourceRecord: options.importRecord,
        target,
      },
      typescript: target,
    };
  } catch (error) {
    manager.cache.setRuntimeResolution(project.seed.id, key, {
      kind: 'failed',
      reads,
      reason: error instanceof Error ? error.message : String(error),
    });
    return runtimeFailurePair('astro', identityId, error);
  }
}

function resolveRuntimePair(
  dependencies: ProviderDependencies,
  options: RuntimeOptions,
  framework: FrameworkSemanticKind,
): ModuleResolutionPair {
  const { importRecord, context } = options;
  const identityId =
    context.vueSemanticIdentity?.id ??
    context.astroSemanticProject?.seed.id ??
    context.svelteSemanticProject?.configPath ??
    context.configPath ??
    importRecord.filePath;
  if (framework === 'vue')
    return resolveVueRuntimePair(dependencies, options, identityId);
  if (framework === 'astro')
    return resolveAstroRuntimePair(dependencies, options, identityId);
  try {
    const adapter = svelteRuntimeAdapter(dependencies, options);
    if (adapter === undefined) return missingContextPair(framework, identityId);
    const { resolutionMode, target } = resolveFrameworkRuntimeOccurrence({
      ...adapter,
      occurrence: importRecord,
    });
    return {
      oxc: null,
      semanticEvidence: {
        framework,
        identityId,
        provenance: 'direct-source',
        resolutionMode,
        semanticSpecifier: importRecord.specifier,
        sourceRecord: importRecord,
        target,
      },
      typescript: target,
    };
  } catch (error) {
    return runtimeFailurePair(framework, identityId, error);
  }
}

function isDirectFrameworkImport(
  framework: RuntimeOptions['context']['semanticFamily'],
  record: RuntimeOptions['importRecord'],
): framework is FrameworkSemanticKind {
  return (
    framework !== undefined &&
    framework !== 'typescript' &&
    (isFrameworkRuntimeCandidate(record) ||
      (framework !== 'vue' &&
        record.domain === 'typescript' &&
        record.kind !== 'module-augmentation' &&
        isModuleImportRecord(record)))
  );
}

export function createCheckerRuntimeResolver(
  dependencies: ProviderDependencies,
): RuntimeResolver {
  return (options) => {
    const framework = options.context.semanticFamily;
    let evidence: ReturnType<RuntimeResolver>;
    if (isDirectFrameworkImport(framework, options.importRecord)) {
      dependencies.requests.recordRequest('typescript');
      evidence = lockedCheckerEvidence(
        resolveRuntimePair(dependencies, options, framework),
        {
          compilerOptions: options.compilerOptions,
          containingFile: options.importRecord.filePath,
          context: options.context,
        },
        options.importRecord,
      );
    }
    return evidence;
  };
}
