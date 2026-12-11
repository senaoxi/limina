import type { ResolvedCheckerModuleName } from '#checkers';
import type { ResolverFactory } from 'oxc-resolver';
import ts from 'typescript';
import type { FrameworkSemanticFailure } from '../framework-semantic/contracts';
import { getResolverExtensions } from './resolver-profile';
import type {
  CanonicalImportResolutionEvidence,
  ImportAnalysisCaches,
  LazyModuleResolutionRecord,
  ResolvedImportContext,
} from './types';

export function createImportAnalysisCaches(): ImportAnalysisCaches {
  return {
    importsCache: new Map(),
    importsPromiseCache: new Map(),
    canonicalResolutionIndex: new Map(),
    checkerResolutionIndex: new Map(),
    moduleResolutionIndex: new Map(),
    moduleResolverIdentityCache: new Map(),
    nextModuleResolverIdentity: 0,
    resolverCache: new Map<string, ResolverFactory>(),
    sourceTextCache: new Map(),
    typeScriptModuleResolutionCache: new Map(),
  };
}

function optionalString(value: string | undefined): string | null {
  return value === undefined ? null : value;
}

function getVueSemanticIdentityId(
  context: ResolvedImportContext,
): string | null {
  const identity = context.vueSemanticIdentity;
  return identity === undefined ? null : identity.id;
}

function getAstroSemanticIdentityId(
  context: ResolvedImportContext,
): string | null {
  return context.astroSemanticProject?.seed.id ?? null;
}

function getSvelteSemanticIdentityId(
  context: ResolvedImportContext,
): string | null {
  const project = context.svelteSemanticProject;
  if (project === undefined) return null;
  return JSON.stringify({
    adapterVersion: project.adapterVersion,
    configPath: project.configPath,
    generation: project.generation,
    packageRootDir: project.packageRootDir,
  });
}

function createBaseResolverCacheKeyFields(options: {
  compilerOptions: ts.CompilerOptions;
  context: ResolvedImportContext;
}): Record<string, unknown> {
  return {
    astroSemanticIdentity: getAstroSemanticIdentityId(options.context),
    compilerOptions: options.compilerOptions,
    configPath: optionalString(options.context.configPath),
    extensions: getResolverExtensions(options),
    resolverConfigPath: optionalString(options.context.resolverConfigPath),
    semanticFamily: optionalString(options.context.semanticFamily),
    svelteSemanticIdentity: getSvelteSemanticIdentityId(options.context),
    typeScriptSemanticIdentity:
      options.context.typeScriptSemanticContext?.identity ?? null,
    vueSemanticIdentity: getVueSemanticIdentityId(options.context),
  };
}

function createTypeScriptModuleResolutionCacheKey(options: {
  compilerOptions: ts.CompilerOptions;
  context: ResolvedImportContext;
}): string {
  return JSON.stringify(createBaseResolverCacheKeyFields(options));
}

function createResolverIdentityKey(options: {
  compilerOptions: ts.CompilerOptions;
  context: ResolvedImportContext;
}): string {
  return JSON.stringify({
    ...createBaseResolverCacheKeyFields(options),
    checkerPresets: options.context.checkerPresets,
  });
}

export function getModuleResolverIdentity(
  caches: ImportAnalysisCaches,
  options: {
    compilerOptions: ts.CompilerOptions;
    context: ResolvedImportContext;
  },
): number {
  const cacheKey = createResolverIdentityKey(options);
  const cached = caches.moduleResolverIdentityCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const identity = caches.nextModuleResolverIdentity;
  caches.nextModuleResolverIdentity += 1;
  caches.moduleResolverIdentityCache.set(cacheKey, identity);
  return identity;
}

export function createModuleResolutionRequestKey(options: {
  containingFile: string;
  resolverIdentity: number;
  specifier: string;
}): string {
  return JSON.stringify(options);
}

export function createLazyModuleResolutionRecord(): LazyModuleResolutionRecord {
  return {
    hasInternalImportResult: false,
    hasOxcResult: false,
    hasTypeScriptResult: false,
    internalImportResult: null,
    oxcResult: null,
    typeScriptResult: null,
  };
}

export function cloneTypeScriptResolution(
  resolution: ResolvedCheckerModuleName | null,
): ResolvedCheckerModuleName | null {
  return resolution === null ? null : { ...resolution };
}

function cloneFrameworkFailure(
  failure: FrameworkSemanticFailure | undefined,
): FrameworkSemanticFailure | undefined {
  return failure === undefined ? undefined : { ...failure };
}

export function cloneCanonicalImportResolutionEvidence(
  evidence: CanonicalImportResolutionEvidence,
  oxcResolvedFilePath: string | null = evidence.oxcResolvedFilePath,
): CanonicalImportResolutionEvidence {
  return {
    eligibility: { ...evidence.eligibility },
    oxcResolvedFilePath,
    runtimeEvidence: {
      ...evidence.runtimeEvidence,
      runtime: { ...evidence.runtimeEvidence.runtime },
    },
    semanticEvidence:
      evidence.semanticEvidence === undefined
        ? undefined
        : {
            ...evidence.semanticEvidence,
            sourceRecord: {
              ...evidence.semanticEvidence.sourceRecord,
              locator: { ...evidence.semanticEvidence.sourceRecord.locator },
            },
            target:
              evidence.semanticEvidence.target === null
                ? null
                : { ...evidence.semanticEvidence.target },
          },
    semanticFailure: cloneFrameworkFailure(evidence.semanticFailure),
    typeScriptResolution: cloneTypeScriptResolution(
      evidence.typeScriptResolution,
    ),
  };
}

function createCanonicalFileName(fileName: string): string {
  return ts.sys.useCaseSensitiveFileNames ? fileName : fileName.toLowerCase();
}

export function getTypeScriptModuleResolutionCache(
  caches: ImportAnalysisCaches,
  options: {
    compilerOptions: ts.CompilerOptions;
    context: ResolvedImportContext;
  },
): ts.ModuleResolutionCache {
  const cacheKey = createTypeScriptModuleResolutionCacheKey(options);
  const cached = caches.typeScriptModuleResolutionCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const cache = ts.createModuleResolutionCache(
    ts.sys.getCurrentDirectory(),
    createCanonicalFileName,
    options.compilerOptions,
  );
  caches.typeScriptModuleResolutionCache.set(cacheKey, cache);
  return cache;
}

export function clearOxcResolverCaches(caches: ImportAnalysisCaches): void {
  for (const resolver of caches.resolverCache.values()) resolver.clearCache();
}
