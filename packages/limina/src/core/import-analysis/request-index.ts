import { normalizeAbsolutePath } from '#utils/path';
import {
  createLazyModuleResolutionRecord,
  createModuleResolutionRequestKey,
  getModuleResolverIdentity,
} from './resolver-caches';
import { normalizeContextInput } from './resolver-profile';
import type {
  ImportAnalysisCaches,
  ImportAnalysisMetricsRecorder,
  ImportResolutionArguments,
  LazyModuleResolutionRecord,
  NormalizedModuleResolutionRequest,
} from './types';

type ResolutionKind = 'internal-import' | 'oxc' | 'typescript';

export interface ModuleResolutionRequestIndex {
  getRequest(
    ...arguments_: ImportResolutionArguments
  ): NormalizedModuleResolutionRequest;
  recordIndexAccess(kind: ResolutionKind, isHit: boolean): void;
  recordRequest(kind: ResolutionKind): void;
}

function recordRequest(options: {
  kind: ResolutionKind;
  metrics: ImportAnalysisMetricsRecorder | undefined;
}): void {
  options.metrics?.record({
    kind: options.kind,
    name: 'module-resolution-request',
    provider: 'import-analysis',
  });
}

function recordIndexAccess(options: {
  hit: boolean;
  kind: ResolutionKind;
  metrics: ImportAnalysisMetricsRecorder | undefined;
}): void {
  options.metrics?.record({
    kind: options.kind,
    name: options.hit
      ? 'module-resolution-index-hit'
      : 'module-resolution-index-miss',
    provider: 'import-analysis',
  });
}

function getOrCreateRecord(options: {
  cacheKey: string;
  caches: ImportAnalysisCaches;
}) {
  const cached = options.caches.moduleResolutionIndex.get(options.cacheKey);
  if (cached !== undefined) return cached;
  const record = createLazyModuleResolutionRecord();
  options.caches.moduleResolutionIndex.set(options.cacheKey, record);
  return record;
}

export function createModuleResolutionRequestIndex(options: {
  caches: ImportAnalysisCaches;
  metrics: ImportAnalysisMetricsRecorder | undefined;
}): ModuleResolutionRequestIndex {
  return {
    getRequest: (...arguments_) => {
      const [specifier, containingFile, compilerOptions, contextOrExtensions] =
        arguments_;
      const normalizedContainingFile = normalizeAbsolutePath(containingFile);
      const context = normalizeContextInput(contextOrExtensions);
      const resolverIdentity = getModuleResolverIdentity(options.caches, {
        compilerOptions,
        context,
      });
      let record: LazyModuleResolutionRecord | undefined;
      return {
        compilerOptions,
        containingFile: normalizedContainingFile,
        context,
        get record() {
          return (record ??= getOrCreateRecord({
            cacheKey: createModuleResolutionRequestKey({
              containingFile: normalizedContainingFile,
              resolverIdentity,
              specifier,
            }),
            caches: options.caches,
          }));
        },
        resolverIdentity,
        specifier,
      };
    },
    recordIndexAccess: (kind, hit) =>
      recordIndexAccess({ hit, kind, metrics: options.metrics }),
    recordRequest: (kind) => recordRequest({ kind, metrics: options.metrics }),
  };
}
