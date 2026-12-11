import {
  resolveCheckerSourceModuleName,
  type ResolvedCheckerModuleName,
} from '#checkers';
import { workflowMode } from '#utils/workflow-mode';
import { serialize } from 'node:v8';
import { hasVueOccurrenceResolution } from '../analysis-cache/vue-graph-facts';
import { createFrameworkSemanticFailure } from '../framework-semantic/contracts';
import { resolveSvelteSemanticImport } from '../svelte-semantic/resolution';
import { NativeDependencyContext } from '../typescript-semantic/native-dependency-context';
import { resolveAstroSemanticPair } from './astro-pair-resolution';
import type { ImportRecord } from './records';
import type { ProviderDependencies } from './resolution-provider-types';
import { resolveTypeScriptResult } from './resolution-results';
import { cloneCanonicalImportResolutionEvidence } from './resolver-caches';
import { classifyImportRuntimeEvidence } from './runtime-evidence';
import { classifyAstroSemanticEligibility } from './semantic-eligibility';
import type {
  CanonicalImportResolutionEvidence,
  ImportAnalysisContext,
  ModuleResolutionPair,
  NormalizedModuleResolutionRequest,
} from './types';
import { resolveVueSemanticPair } from './vue-pair-resolution';

const NATIVE_TYPESCRIPT_CHANNEL_KINDS = new Set<ImportRecord['kind']>([
  'environment-pragma',
  'jsx-import-source',
  'triple-slash-path',
  'triple-slash-types',
]);

function createCacheKey(options: {
  importRecord: ImportRecord;
  request: NormalizedModuleResolutionRequest;
}): string {
  return JSON.stringify({
    containingFile: options.request.containingFile,
    domain: options.importRecord.domain,
    kind: options.importRecord.kind,
    locator: options.importRecord.locator,
    semanticFamily: options.request.context.semanticFamily ?? 'typescript',
    specifier: options.importRecord.specifier,
  });
}

function resolveCheckerSourceTarget(
  request: NormalizedModuleResolutionRequest,
): ResolvedCheckerModuleName | null {
  return resolveCheckerSourceModuleName({
    compilerOptions: request.compilerOptions,
    containingFile: request.containingFile,
    extensions: request.context.extensions,
    specifier: request.specifier,
  });
}

function resolveNativeTypeScriptTarget(options: {
  dependencies: ProviderDependencies;
  importRecord: ImportRecord;
  request: NormalizedModuleResolutionRequest;
}): ResolvedCheckerModuleName | null {
  const semanticContext = options.request.context.typeScriptSemanticContext;
  if (semanticContext === undefined) {
    return resolveTypeScriptResult(options.dependencies, options.request);
  }
  const target = (
    semanticContext.readImportResolution?.(options.importRecord) ??
    semanticContext.resolveImportRecord(options.importRecord)
  ).target;
  return target === null ? resolveCheckerSourceTarget(options.request) : target;
}

function resolveTypeScriptPair(options: {
  dependencies: ProviderDependencies;
  importRecord: ImportRecord;
  request: NormalizedModuleResolutionRequest;
}): ModuleResolutionPair {
  options.dependencies.requests.recordRequest('typescript');
  return {
    oxc: null,
    typescript: resolveNativeTypeScriptTarget(options),
  };
}

function createMissingContextPair(options: {
  framework: 'astro' | 'svelte' | 'vue';
  reason: string;
  request: NormalizedModuleResolutionRequest;
}): ModuleResolutionPair {
  return {
    oxc: null,
    semanticFailure: createFrameworkSemanticFailure({
      framework: options.framework,
      reason: options.reason,
      scopeIdentity:
        options.request.context.configPath ?? options.request.containingFile,
      stage: 'context-creation',
    }),
    typescript: null,
  };
}

function resolveVuePair(options: {
  dependencies: ProviderDependencies;
  importRecord: ImportRecord;
  request: NormalizedModuleResolutionRequest;
}): ModuleResolutionPair {
  const identity = options.request.context.vueSemanticIdentity;
  if (identity === undefined) {
    return createMissingContextPair({
      framework: 'vue',
      reason:
        'Locked Vue semantic authority has no Vue project semantic identity.',
      request: options.request,
    });
  }
  if (!hasVueOccurrenceResolution(options.importRecord)) {
    return resolveTypeScriptPair(options);
  }
  options.dependencies.requests.recordRequest('typescript');
  return resolveVueSemanticPair({
    identity,
    importRecord: options.importRecord,
    manager: options.dependencies.vueSemanticContexts,
    oxc: null,
  });
}

function resolveAstroPair(options: {
  dependencies: ProviderDependencies;
  importRecord: ImportRecord;
  request: NormalizedModuleResolutionRequest;
}): ModuleResolutionPair {
  if (NATIVE_TYPESCRIPT_CHANNEL_KINDS.has(options.importRecord.kind)) {
    return resolveTypeScriptPair(options);
  }
  const project = options.request.context.astroSemanticProject;
  if (project === undefined) {
    return createMissingContextPair({
      framework: 'astro',
      reason: 'Locked Astro semantic authority has no Astro semantic project.',
      request: options.request,
    });
  }
  return resolveMaterializedAstroPair(options);
}

function resolveMaterializedAstroPair(options: {
  dependencies: ProviderDependencies;
  importRecord: ImportRecord;
  request: NormalizedModuleResolutionRequest;
}): ModuleResolutionPair {
  const project = options.request.context.astroSemanticProject!;
  const eligibility = classifyAstroSemanticEligibility({
    checkerExtensions: options.request.context.extensions,
    importRecord: options.importRecord,
    oxcResolvedFilePath: null,
    project,
    specifier: options.importRecord.specifier,
  });
  if (eligibility.kind !== 'eligible') {
    return resolveTypeScriptPair(options);
  }
  options.dependencies.requests.recordRequest('typescript');
  return resolveAstroSemanticPair({
    dependencies: options.dependencies,
    importRecord: options.importRecord,
    oxc: null,
    request: options.request,
  });
}

interface SveltePairOptions {
  dependencies: ProviderDependencies;
  importRecord: ImportRecord;
  request: NormalizedModuleResolutionRequest;
}

function getSvelteSemanticContext(options: SveltePairOptions) {
  const project = options.request.context.svelteSemanticProject;
  if (project === undefined) return null;
  const manager = options.dependencies.svelteSemanticContexts;
  return manager === undefined ? null : { manager, project };
}

function createSveltePair(options: {
  importRecord: ImportRecord;
  manager: NonNullable<ProviderDependencies['svelteSemanticContexts']>;
  project: NonNullable<
    NormalizedModuleResolutionRequest['context']['svelteSemanticProject']
  >;
}): ModuleResolutionPair {
  const semantic = resolveSvelteSemanticImport(options);
  if (semantic.kind === 'unsupported') {
    return {
      oxc: null,
      semanticFailure: createFrameworkSemanticFailure({
        framework: 'svelte',
        reason: semantic.reason,
        scopeIdentity: options.project.configPath,
        stage: semantic.stage,
      }),
      typescript: null,
    };
  }
  return {
    oxc: null,
    semanticEvidence: {
      framework: 'svelte',
      identityId: options.project.configPath,
      provenance: semantic.fact.provenance,
      resolutionMode: semantic.fact.resolutionMode,
      semanticSpecifier: semantic.fact.semanticSpecifier,
      sourceRecord: semantic.fact.importRecord,
      target: semantic.fact.target,
    },
    typescript: semantic.fact.target,
  };
}

function resolveSveltePair(options: SveltePairOptions): ModuleResolutionPair {
  if (NATIVE_TYPESCRIPT_CHANNEL_KINDS.has(options.importRecord.kind)) {
    return resolveTypeScriptPair(options);
  }
  return options.importRecord.filePath.toLowerCase().endsWith('.svelte')
    ? resolveMaterializedSveltePair(options)
    : resolveTypeScriptPair(options);
}

function resolveMaterializedSveltePair(
  options: SveltePairOptions,
): ModuleResolutionPair {
  const context = getSvelteSemanticContext(options);
  if (context === null) {
    return createMissingContextPair({
      framework: 'svelte',
      reason:
        'Locked Svelte semantic authority has no materialized Svelte TypeScript adapter.',
      request: options.request,
    });
  }
  return createSveltePair({ ...context, importRecord: options.importRecord });
}

interface CheckerPairOptions {
  dependencies: ProviderDependencies;
  importRecord: ImportRecord;
  request: NormalizedModuleResolutionRequest;
}

const CHECKER_PAIR_RESOLVERS = {
  astro: resolveAstroPair,
  svelte: resolveSveltePair,
  typescript: resolveTypeScriptPair,
  vue: resolveVuePair,
} satisfies Record<
  NonNullable<NormalizedModuleResolutionRequest['context']['semanticFamily']>,
  (options: CheckerPairOptions) => ModuleResolutionPair
>;

function resolveCheckerPair(options: CheckerPairOptions): ModuleResolutionPair {
  const family = options.request.context.semanticFamily ?? 'typescript';
  return CHECKER_PAIR_RESOLVERS[family](options);
}

export function lockedCheckerEvidence(
  pair: ModuleResolutionPair,
  request: {
    compilerOptions: NormalizedModuleResolutionRequest['compilerOptions'];
    containingFile: string;
    context: { extensions: readonly string[] };
  },
  record: ImportRecord,
): CanonicalImportResolutionEvidence {
  return {
    eligibility: {
      kind: 'not-applicable',
      reason: 'Resolution is governed by a locked checker semantic context.',
    },
    oxcResolvedFilePath: null,
    runtimeEvidence: classifyImportRuntimeEvidence({
      compilerOptions: request.compilerOptions,
      containingFile: request.containingFile,
      extensions: request.context.extensions,
      oxcResolvedFilePath: null,
      specifier: record.specifier,
      typeScriptResolution: pair.typescript,
    }),
    semanticEvidence: pair.semanticEvidence,
    semanticFailure: pair.semanticFailure,
    typeScriptResolution: pair.typescript,
  };
}

const maxSharedTargets = 4096;
const unresolvedPair = Object.freeze({ oxc: null, typescript: null });

function shareNativePair(
  targets: Map<string, ModuleResolutionPair>,
  request: NormalizedModuleResolutionRequest,
  pair: ModuleResolutionPair,
): ModuleResolutionPair {
  const {
    typeScriptSemanticContext,
    semanticFamily,
    configPath,
    resolverConfigPath,
  } = request.context;
  if (
    semanticFamily !== 'typescript' ||
    configPath === resolverConfigPath ||
    !(typeScriptSemanticContext instanceof NativeDependencyContext) ||
    workflowMode() !== 'active'
  )
    return pair;
  const proof = typeScriptSemanticContext.nativeEvidence.contexts[0];
  if (
    proof?.authority.phase !== 'locked' ||
    proof.authority.family !== 'typescript' ||
    proof.inputs.config !== configPath ||
    proof.inputs.sourceConfig !== resolverConfigPath
  )
    return pair;
  const target = pair.typescript;
  if (target === null) return unresolvedPair;
  if (target.resolvedBy !== 'typescript') return pair;
  const prior = targets.get(target.resolvedFileName);
  if (prior && serialize(target).equals(serialize(prior.typescript)))
    return prior;
  const copy = structuredClone(target);
  if (copy.resolutionOrigin) Object.freeze(copy.resolutionOrigin);
  const shared = Object.freeze({ oxc: null, typescript: Object.freeze(copy) });
  if (prior === undefined && targets.size < maxSharedTargets)
    targets.set(copy.resolvedFileName, shared);
  return shared;
}

export function createCheckerSemanticResolver(
  dependencies: ProviderDependencies,
): ImportAnalysisContext['resolveCheckerImportEvidence'] {
  const targets = new Map<string, ModuleResolutionPair>();
  return (...arguments_) => {
    const [importRecord, containingFile, compilerOptions, context] = arguments_;
    const request = dependencies.requests.getRequest(
      importRecord.specifier,
      containingFile,
      compilerOptions,
      context,
    );
    const cacheKey = createCacheKey({ importRecord, request });
    const index = dependencies.caches.checkerResolutionIndex;
    let occurrences = index.get(request.resolverIdentity);
    if (occurrences === undefined) {
      occurrences = Object.create(null) as Record<string, ModuleResolutionPair>;
      index.set(request.resolverIdentity, occurrences);
    }
    let pair = occurrences[cacheKey];
    if (pair === undefined) {
      pair = shareNativePair(
        targets,
        request,
        resolveCheckerPair({ dependencies, importRecord, request }),
      );
      occurrences[cacheKey] = pair;
    }
    // Runtime evidence observes the current filesystem on every read.
    const evidence = cloneCanonicalImportResolutionEvidence(
      lockedCheckerEvidence(pair, request, importRecord),
      null,
    );
    const target = evidence.typeScriptResolution;
    if (target?.resolutionOrigin && Object.isFrozen(pair))
      target.resolutionOrigin = { ...target.resolutionOrigin };
    return evidence;
  };
}
