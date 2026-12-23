import type { ResolvedLiminaConfig } from '#config/runner';
import { analysisHash } from '#utils/analysis-hash';
import type { ConfigModuleSnapshot } from '../core/analysis-cache/contracts';
import type { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import {
  captureSourceQueries,
  type SourceQueryHistory,
} from '../core/analysis-cache/source-query-history';
import type { LiminaArtifactNamespace } from '../domain/artifacts/namespace';
import {
  readVerdictCache,
  type VerdictCacheScope,
  writeVerdictCache,
} from '../governance/verdict-cache';

export type SourceQuerySeed = 'standalone' | SourceQueryHistory;

// A fresh Program still has to request the same module in the same compiler
// context. Policy text in the config entry is not a module resolver input.
// Keep helpers, declared dependencies and non-standard loader output bound.
function queryIdentity(
  config: ResolvedLiminaConfig,
  identity: string,
  modules: ConfigModuleSnapshot,
): string {
  const explicit = new Set(
    modules.dependencies.map((item) => item.resolvedPath),
  );
  const files = modules.files.map((file) => {
    const isEntry =
      file.path === config.configPath &&
      file.role === 'module' &&
      !explicit.has(file.path) &&
      file.sourceKind === 'disk';
    return [
      file.path,
      file.role,
      file.binding,
      file.logicalPath,
      file.logicalBinding,
      file.format,
      file.sourceKind,
      file.metadata.kind,
      isEntry ? undefined : file.contentHash,
      file.loadedSource?.contentHash,
    ];
  });
  return analysisHash([
    'source-queries-v1',
    identity,
    config.regions,
    config.package,
    modules.loader,
    modules.resolutions,
    modules.dependencies,
    files,
  ]);
}

export function projectSourceQueries(
  config: ResolvedLiminaConfig,
  cache: NativeAnalysisCache | undefined,
  selection: 'all' | 'runtime' = 'all',
): SourceQueryHistory | undefined {
  return cache?.allowResidentReuse &&
    cache.configVersion !== undefined &&
    !cache.hasIncompleteNativeCollection &&
    (selection === 'all' || Object.keys(cache.runtimeQueries).length > 0)
    ? captureSourceQueries(
        cache,
        queryIdentity(config, cache.identity, cache.configModules),
        selection,
      )
    : undefined;
}

export class SourceQueryProjection {
  readonly #scope?: VerdictCacheScope & { beforePublish?: () => Promise<void> };
  readonly #seed?: SourceQueryHistory;
  readonly #config: ResolvedLiminaConfig;
  constructor(
    config: ResolvedLiminaConfig,
    namespace: LiminaArtifactNamespace,
    seed: SourceQuerySeed,
  ) {
    this.#config = config;
    if (seed === 'standalone') {
      this.#scope = { config, namespace, enabled: true };
      this.#seed = readVerdictCache<SourceQueryHistory>(
        this.#scope,
        'source-queries',
      );
    } else this.#seed = seed;
  }
  get origin(): 'prior-disk' | 'invocation-memory' {
    return this.#scope ? 'prior-disk' : 'invocation-memory';
  }
  qualified(
    identity: string,
    modules: ConfigModuleSnapshot,
  ): SourceQueryHistory | undefined {
    if (!this.#seed || !modules.complete) return undefined;
    return this.#seed.identity ===
      queryIdentity(this.#config, identity, modules)
      ? this.#seed
      : undefined;
  }
  async publish(
    cache: NativeAnalysisCache,
    beforePublish: () => Promise<void>,
  ): Promise<void> {
    if (!this.#scope) return;
    const data = projectSourceQueries(this.#config, cache);
    if (!data) return;
    this.#scope.beforePublish = beforePublish;
    await writeVerdictCache(this.#scope, 'source-queries', data);
  }
}
