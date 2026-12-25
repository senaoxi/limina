import { analysisHash } from '#utils/analysis-hash';
import { mkdir, rm } from 'node:fs/promises';
import {
  assertArtifactPathOperationSafe,
  type LiminaArtifactNamespace,
  resolveArtifactNamespacePath,
} from '../../domain/artifacts/namespace';

export function resolveKnipPackageCacheDirectory(options: {
  readonly configPath: string;
  readonly namespace: LiminaArtifactNamespace;
  readonly packageDirectory: string;
}): string {
  return resolveArtifactNamespacePath(
    options.namespace,
    'cache',
    'knip-v1',
    analysisHash(options.configPath),
    analysisHash(options.packageDirectory),
  );
}

export async function clearKnipPackageCacheDirectory(options: {
  readonly cacheDirectory: string;
  readonly namespace: LiminaArtifactNamespace;
}): Promise<void> {
  await assertArtifactPathOperationSafe(
    options.namespace,
    options.cacheDirectory,
    {
      phase: 'immediate',
      targetKind: 'directory',
    },
  );
  await rm(options.cacheDirectory, { force: true, recursive: true });
}

export async function prepareKnipPackageCacheDirectory(options: {
  readonly cacheDirectory: string;
  readonly clearCache: boolean;
  readonly namespace: LiminaArtifactNamespace;
}): Promise<string> {
  if (options.clearCache) {
    await clearKnipPackageCacheDirectory({
      cacheDirectory: options.cacheDirectory,
      namespace: options.namespace,
    });
  } else {
    await assertArtifactPathOperationSafe(
      options.namespace,
      options.cacheDirectory,
      {
        phase: 'immediate',
        targetKind: 'directory',
      },
    );
  }
  await mkdir(options.cacheDirectory, { recursive: true });
  await assertArtifactPathOperationSafe(
    options.namespace,
    options.cacheDirectory,
    {
      phase: 'immediate',
      targetKind: 'directory',
    },
  );
  return options.cacheDirectory;
}
