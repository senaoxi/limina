import type { ResolvedLiminaConfig } from '#config/runner';
import type { ReleaseRegistryConfig } from '../registry/authority';
import type {
  ContentHashDiff,
  PackedArtifactContent,
  RegistryMetadataResult,
} from './types';

export const DEFAULT_RELEASE_DEPENDENCY_CONCURRENCY = 8;

export function resolveReleaseDependencyConcurrency(
  config: ResolvedLiminaConfig | undefined,
): number {
  const configured = config?.concurrency?.releaseEntries;
  return typeof configured === 'number'
    ? Math.max(1, Math.floor(configured))
    : DEFAULT_RELEASE_DEPENDENCY_CONCURRENCY;
}

class AsyncPermitPool {
  #active = 0;
  readonly #waiters: (() => void)[] = [];

  async run<T>(limit: number, task: () => Promise<T>): Promise<T> {
    const effectiveLimit = Math.max(1, Math.floor(limit));
    if (this.#active >= effectiveLimit) {
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve);
      });
    } else {
      this.#active += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.#waiters.shift();
      if (next === undefined) {
        this.#active -= 1;
      } else {
        next();
      }
    }
  }
}

function freezePackedArtifactContent(
  artifact: PackedArtifactContent,
): PackedArtifactContent {
  return Object.freeze({
    filesByPath: artifact.filesByPath,
    packageVersion: artifact.packageVersion,
  });
}

export class ReleaseCheckSharedCache {
  readonly #metadataInFlight = new Map<
    string,
    Promise<RegistryMetadataResult>
  >();
  readonly #metadataSettled = new Map<string, RegistryMetadataResult>();
  readonly #remoteArtifactInFlight = new Map<
    string,
    Promise<PackedArtifactContent>
  >();
  readonly #remoteArtifactSettled = new Map<string, PackedArtifactContent>();
  readonly #localArtifactInFlight = new Map<
    string,
    Promise<PackedArtifactContent>
  >();
  readonly #localArtifactSettled = new Map<string, PackedArtifactContent>();
  readonly #rawDiffs = new Map<string, readonly ContentHashDiff[]>();
  readonly #networkPermits = new AsyncPermitPool();
  readonly #packPermits = new AsyncPermitPool();

  async getOrLoadMetadata(
    cacheKey: string,
    load: () => Promise<RegistryMetadataResult>,
    concurrencyLimit: number = DEFAULT_RELEASE_DEPENDENCY_CONCURRENCY,
  ): Promise<RegistryMetadataResult> {
    const settled = this.#metadataSettled.get(cacheKey);
    if (settled !== undefined) return settled;

    const existing = this.#metadataInFlight.get(cacheKey);
    if (existing !== undefined) return existing;

    const promise = (async () => {
      const result = await this.#networkPermits.run(concurrencyLimit, load);
      // Do not persist transient transport/HTTP failures so failed requests
      // cannot poison subsequent checks or unrelated retries.
      if (result.kind !== 'failure') {
        this.#metadataSettled.set(cacheKey, result);
      }
      return result;
    })();
    this.#metadataInFlight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      this.#metadataInFlight.delete(cacheKey);
    }
  }

  async getOrLoadRemoteArtifact(
    cacheKey: string,
    load: () => Promise<PackedArtifactContent>,
    concurrencyLimit: number = DEFAULT_RELEASE_DEPENDENCY_CONCURRENCY,
  ): Promise<PackedArtifactContent> {
    const settled = this.#remoteArtifactSettled.get(cacheKey);
    if (settled !== undefined) return settled;

    const existing = this.#remoteArtifactInFlight.get(cacheKey);
    if (existing !== undefined) return existing;

    const promise = (async () => {
      const artifact = freezePackedArtifactContent(
        await this.#networkPermits.run(concurrencyLimit, load),
      );
      this.#remoteArtifactSettled.set(cacheKey, artifact);
      return artifact;
    })();
    this.#remoteArtifactInFlight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      this.#remoteArtifactInFlight.delete(cacheKey);
    }
  }

  async getOrLoadLocalArtifact(
    outDirectoryKey: string,
    load: () => Promise<PackedArtifactContent>,
    concurrencyLimit: number = DEFAULT_RELEASE_DEPENDENCY_CONCURRENCY,
  ): Promise<PackedArtifactContent> {
    const settled = this.#localArtifactSettled.get(outDirectoryKey);
    if (settled !== undefined) return settled;

    const existing = this.#localArtifactInFlight.get(outDirectoryKey);
    if (existing !== undefined) return existing;

    const promise = (async () => {
      const artifact = freezePackedArtifactContent(
        await this.#packPermits.run(concurrencyLimit, load),
      );
      this.#localArtifactSettled.set(outDirectoryKey, artifact);
      return artifact;
    })();
    this.#localArtifactInFlight.set(outDirectoryKey, promise);
    try {
      return await promise;
    } finally {
      this.#localArtifactInFlight.delete(outDirectoryKey);
    }
  }

  getOrComputeRawDiffs(
    diffKey: string,
    compute: () => readonly ContentHashDiff[],
  ): readonly ContentHashDiff[] {
    const cached = this.#rawDiffs.get(diffKey);
    if (cached !== undefined) return cached;
    const computed = Object.freeze([...compute()]);
    this.#rawDiffs.set(diffKey, computed);
    return computed;
  }
}

const sharedCacheByRegistryConfig = new WeakMap<
  ReleaseRegistryConfig,
  ReleaseCheckSharedCache
>();

export function createReleaseCheckSharedCache(): ReleaseCheckSharedCache {
  return new ReleaseCheckSharedCache();
}

export function getOrCreateReleaseCheckSharedCache(
  registryConfig: ReleaseRegistryConfig,
): ReleaseCheckSharedCache {
  let cache = sharedCacheByRegistryConfig.get(registryConfig);
  if (cache === undefined) {
    cache = createReleaseCheckSharedCache();
    sharedCacheByRegistryConfig.set(registryConfig, cache);
  }
  return cache;
}
