import type { ResolvedLiminaConfig } from '#config/runner';
import type { PackageArtifactProvider } from '#core';
import type { NamedWorkspacePackage } from '#core/workspace/actions';
import { normalizeAbsolutePath } from '#utils/path';
import { formatErrorMessage } from '../../../logger';
import { packOutputTarball } from '../../runner';
import type { ReleaseCheckSharedCache } from '../consistency/shared-cache';
import type {
  ContentHashDiff,
  ContentHashIgnoreRule,
  PackedArtifactContent,
  RegistryTarballFailure,
  RegistryTarballIntegrityResult,
  WorkspacePackageOutputComparison,
} from '../consistency/types';
import { RegistryTarballError } from '../consistency/types';
import type { ReleaseRegistryFacts } from '../findings/facts';
import {
  fetchRegistryTarball,
  verifyRegistryTarballIntegrity,
} from '../registry';
import type { EffectiveRegistryAuthority } from '../registry/authority';
import { resolveWorkspacePackageOutputDirectory } from './config';
import {
  createContentHashDiffs,
  hasContentHashDiffs,
  partitionContentHashDiffs,
  readPackedArtifactContent,
} from './diff';

export interface WorkspacePackageRawDiffComparison {
  readonly localOutputDirectory: string;
  readonly localVersion: string | null;
  readonly rawDiffs: readonly ContentHashDiff[];
}

export interface LoadWorkspacePackageBaselineDiffsOptions {
  authority: EffectiveRegistryAuthority;
  baselineVersion: string;
  concurrencyLimit?: number;
  config: ResolvedLiminaConfig;
  dependencyName: string;
  expectedShasum?: string;
  integrity: string;
  packageArtifacts?: PackageArtifactProvider;
  sharedCache?: ReleaseCheckSharedCache;
  tarballUrl: string;
  workspacePackage: NamedWorkspacePackage;
}

export async function loadWorkspacePackageBaselineDiffs(
  options: LoadWorkspacePackageBaselineDiffsOptions,
): Promise<WorkspacePackageRawDiffComparison> {
  const localOutDirectory = resolveWorkspacePackageOutputDirectory(
    options.config,
    options.workspacePackage,
  );
  const remoteArtifactKey = JSON.stringify([
    options.tarballUrl,
    options.integrity,
    options.expectedShasum ?? '',
  ]);
  const localArtifactKey = normalizeAbsolutePath(localOutDirectory);

  const loadRemote = async (): Promise<PackedArtifactContent> => {
    const publishedTarball = await fetchRegistryTarball(
      options.tarballUrl,
      options.authority,
    );
    verifyRegistryTarballIntegrity({
      expectedShasum: options.expectedShasum,
      integrity: options.integrity,
      packageName: options.dependencyName,
      tarball: publishedTarball,
      tarballUrl: options.tarballUrl,
      version: options.baselineVersion,
    });
    return readPackedArtifactContent(publishedTarball);
  };

  const loadLocal = async (): Promise<PackedArtifactContent> => {
    const localPackedTarball = await packOutputTarball(
      localOutDirectory,
      options.packageArtifacts,
    );
    try {
      return await readPackedArtifactContent(localPackedTarball.tarball);
    } finally {
      await localPackedTarball.cleanup();
    }
  };

  const remotePromise =
    options.sharedCache === undefined
      ? loadRemote()
      : options.sharedCache.getOrLoadRemoteArtifact(
          remoteArtifactKey,
          loadRemote,
          options.concurrencyLimit,
        );
  const localPromise =
    options.sharedCache === undefined
      ? loadLocal()
      : options.sharedCache.getOrLoadLocalArtifact(
          localArtifactKey,
          loadLocal,
          options.concurrencyLimit,
        );

  const [remoteSettled, localSettled] = await Promise.allSettled([
    remotePromise,
    localPromise,
  ]);
  if (remoteSettled.status === 'rejected') throw remoteSettled.reason;
  if (localSettled.status === 'rejected') throw localSettled.reason;

  const remoteArtifact = remoteSettled.value;
  const localArtifact = localSettled.value;
  const rawDiffs =
    options.sharedCache === undefined
      ? createContentHashDiffs({ localArtifact, remoteArtifact })
      : options.sharedCache.getOrComputeRawDiffs(
          `${remoteArtifactKey}\0${localArtifactKey}`,
          () => createContentHashDiffs({ localArtifact, remoteArtifact }),
        );

  return {
    localOutputDirectory: localOutDirectory,
    localVersion: localArtifact.packageVersion,
    rawDiffs,
  };
}

export function buildWorkspacePackageOutputComparison(options: {
  ignoreRules: readonly ContentHashIgnoreRule[];
  rawComparison: WorkspacePackageRawDiffComparison;
}): WorkspacePackageOutputComparison {
  const partition = partitionContentHashDiffs({
    diffs: options.rawComparison.rawDiffs,
    ignoreRules: options.ignoreRules,
  });
  return {
    ignoredDiffGroups: partition.ignoredDiffGroups,
    localOutputDirectory: options.rawComparison.localOutputDirectory,
    localVersion: options.rawComparison.localVersion,
    matchesBaseline: !hasContentHashDiffs(partition.releaseRelevantDiffs),
    releaseRelevantDiffs: partition.releaseRelevantDiffs,
  };
}

export async function compareLocalWorkspacePackageOutputToBaseline(
  options: LoadWorkspacePackageBaselineDiffsOptions & {
    ignoreRules: readonly ContentHashIgnoreRule[];
  },
): Promise<WorkspacePackageOutputComparison> {
  const rawComparison = await loadWorkspacePackageBaselineDiffs(options);
  return buildWorkspacePackageOutputComparison({
    ignoreRules: options.ignoreRules,
    rawComparison,
  });
}

function getRegistryTarballFailure(
  error: unknown,
): RegistryTarballFailure | null {
  return error instanceof RegistryTarballError ? error.failure : null;
}

function getFailureValue<T>(
  failure: RegistryTarballFailure | null,
  selector: (value: RegistryTarballFailure) => T | undefined,
  fallback: T,
): T {
  return failure === null ? fallback : (selector(failure) ?? fallback);
}

function getOptionalFailureValue<T>(
  failure: RegistryTarballFailure | null,
  selector: (value: RegistryTarballFailure) => T | undefined,
): T | undefined {
  return failure === null ? undefined : selector(failure);
}

export function createRegistryComparisonFailure(options: {
  baselineTag: string;
  baselineVersion: string;
  dependencyName: string;
  error: unknown;
  importerName: string;
  integrityResult: Extract<RegistryTarballIntegrityResult, { kind: 'found' }>;
  registryUrl: string;
  tarballUrl: string;
}): { errorMessage: string; facts: ReleaseRegistryFacts } {
  const failure = getRegistryTarballFailure(options.error);
  const errorMessage = formatErrorMessage(options.error);
  return {
    errorMessage,
    facts: {
      maxBytes: getOptionalFailureValue(failure, (value) => value.maxBytes),
      receivedBytes: getOptionalFailureValue(
        failure,
        (value) => value.receivedBytes,
      ),
      actualIntegrity: getOptionalFailureValue(
        failure,
        (value) => value.actualIntegrity,
      ),
      actualShasum: getOptionalFailureValue(
        failure,
        (value) => value.actualShasum,
      ),
      dependencyName: options.dependencyName,
      errorMessage: getFailureValue(
        failure,
        (value) => value.errorMessage,
        errorMessage,
      ),
      expectedIntegrity: getFailureValue(
        failure,
        (value) => value.expectedIntegrity,
        options.integrityResult.integrity,
      ),
      expectedShasum: getFailureValue(
        failure,
        (value) => value.expectedShasum,
        options.integrityResult.expectedShasum,
      ),
      importerName: options.importerName,
      integritySource: options.integrityResult.source,
      kind: getFailureValue(
        failure,
        (value) => value.kind,
        'comparison-failed',
      ),
      registryIntegrity: options.integrityResult.registryIntegrity,
      registryShasum: options.integrityResult.registryShasum,
      registryUrl: options.registryUrl,
      requestedDistTag: options.baselineTag,
      requestedVersion: options.baselineVersion,
      statusCode: getOptionalFailureValue(failure, (value) => value.statusCode),
      statusText: getOptionalFailureValue(failure, (value) => value.statusText),
      tarballUrl: getFailureValue(
        failure,
        (value) => value.tarballUrl,
        options.tarballUrl,
      ),
      timeoutMs: getOptionalFailureValue(failure, (value) => value.timeoutMs),
    },
  };
}
