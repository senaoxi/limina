import { analysisHash } from '#utils/analysis-hash';
import { requestSignal } from '#utils/request-signal';
import { lstatSync, readdirSync, realpathSync, renameSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  ArtifactNamespaceContainmentError,
  assertArtifactPathOperationSafe,
  type LiminaArtifactNamespace,
  normalizeArtifactAbsolutePath,
  resolveArtifactNamespacePath,
  toArtifactNamespaceRelativePath,
} from '../../domain/artifacts/namespace';
import { acquireCrossProcessWriteLease } from '../../utils/mutation/cross-process-lease';

interface KnipPackageCache {
  readonly configPath: string;
  readonly namespace: LiminaArtifactNamespace;
  readonly packageDirectory: string;
}

export type KnipPackageCachePolicy = 'clear' | 'refresh' | 'reuse';

export function resolveKnipPackageCacheDirectory(
  options: KnipPackageCache,
): string {
  return resolveArtifactNamespacePath(
    options.namespace,
    'cache',
    'knip-v1',
    analysisHash(options.configPath),
    analysisHash(options.packageDirectory),
  );
}

async function assertDirectorySafe(
  namespace: LiminaArtifactNamespace,
  directory: string,
): Promise<void> {
  await assertArtifactPathOperationSafe(namespace, directory, {
    phase: 'immediate',
    targetKind: 'directory',
  });
  const root = normalizeArtifactAbsolutePath(
    realpathSync.native(namespace.configRootDir),
  );
  if (root !== path.dirname(namespace.canonicalRootDir))
    throw new ArtifactNamespaceContainmentError(
      `Knip cache root changed: ${namespace.configRootDir}.`,
    );
}

function directoryIdentity(directory: string): string {
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) {
    throw new ArtifactNamespaceContainmentError(
      `Invalid Knip cache directory: ${directory}.`,
    );
  }
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function assertSameDirectory(directory: string, identity: string): void {
  if (directoryIdentity(directory) !== identity)
    throw new ArtifactNamespaceContainmentError(
      `Knip cache directory changed: ${directory}.`,
    );
}

// Knip opens the files itself. A link inside an otherwise safe directory
// can redirect those writes outside the namespace.
function assertCacheContentsSafe(directory: string): void {
  for (const entry of readdirSync(directory)) {
    const file = path.join(directory, entry);
    const stat = lstatSync(file, { bigint: true });
    if (stat.isDirectory()) {
      assertCacheContentsSafe(file);
    } else if (!stat.isFile() || stat.nlink !== 1n) {
      throw new ArtifactNamespaceContainmentError(
        `Unexpected link or special file in Knip cache: ${file}.`,
      );
    }
  }
}

async function prepareParent(
  namespace: LiminaArtifactNamespace,
  directory: string,
): Promise<string> {
  await assertDirectorySafe(namespace, directory);
  const parent = path.dirname(directory);
  await mkdir(parent, { recursive: true });
  await assertDirectorySafe(namespace, directory);
  return directoryIdentity(parent);
}

function moveCache(options: {
  source: string;
  destination: string;
  sourceIdentity: string;
  parentIdentity: string;
}): void {
  const { source, destination, sourceIdentity, parentIdentity } = options;
  assertSameDirectory(source, sourceIdentity);
  assertCacheContentsSafe(source);
  assertSameDirectory(path.dirname(destination), parentIdentity);
  if (lstatSync(destination, { throwIfNoEntry: false })) {
    throw new ArtifactNamespaceContainmentError(
      `Knip cache destination changed: ${destination}.`,
    );
  }
  requestSignal()?.throwIfAborted();
  renameSync(source, destination);
}

async function withPrivateCache<T>(
  options: {
    namespace: LiminaArtifactNamespace;
    stable: string;
    work: string;
    reuse: boolean;
  },
  run: (cacheLocation: string) => Promise<T>,
): Promise<T> {
  const { namespace, stable, work } = options;
  const stableParent = await prepareParent(namespace, stable);
  const workParent = await prepareParent(namespace, work);
  let identity: string;
  if (options.reuse && lstatSync(stable, { throwIfNoEntry: false })) {
    await assertDirectorySafe(namespace, stable);
    identity = directoryIdentity(stable);
    moveCache({
      source: stable,
      destination: work,
      sourceIdentity: identity,
      parentIdentity: workParent,
    });
  } else {
    await mkdir(work, { mode: 0o700 });
    identity = directoryIdentity(work);
  }
  try {
    await assertDirectorySafe(namespace, work);
    assertSameDirectory(work, identity);
    requestSignal()?.throwIfAborted();
    const result = await run(work);
    await assertDirectorySafe(namespace, stable);
    await assertDirectorySafe(namespace, work);
    moveCache({
      source: work,
      destination: stable,
      sourceIdentity: identity,
      parentIdentity: stableParent,
    });
    return result;
  } catch (error) {
    await assertDirectorySafe(namespace, work);
    if (
      lstatSync(work, { throwIfNoEntry: false }) &&
      directoryIdentity(work) === identity
    )
      await rm(work, { recursive: true, force: true });
    throw error;
  }
}

export async function withKnipPackageCache<T>(
  options: KnipPackageCache & { readonly policy: KnipPackageCachePolicy },
  run: (cacheLocation: string | undefined) => Promise<T>,
): Promise<T> {
  const { namespace, policy } = options;
  const stable = resolveKnipPackageCacheDirectory(options);
  const key = toArtifactNamespaceRelativePath(namespace, stable);
  const leaseName = `knip-${analysisHash(key)}`;
  requestSignal()?.throwIfAborted();
  for (const slot of ['readers', 'writer']) {
    await assertDirectorySafe(
      namespace,
      resolveArtifactNamespacePath(
        namespace,
        '.state',
        'leases',
        leaseName,
        slot,
      ),
    );
  }
  const lease = await acquireCrossProcessWriteLease(
    namespace.canonicalRootDir,
    { leaseName },
  );
  try {
    requestSignal()?.throwIfAborted();
    if (policy !== 'reuse') {
      await assertDirectorySafe(namespace, stable);
      requestSignal()?.throwIfAborted();
      await rm(stable, { recursive: true, force: true });
    }
    if (policy !== 'clear') {
      // A child can outlive the lease owner. Never reuse or sweep its working path.
      const work = resolveArtifactNamespacePath(
        namespace,
        'cache',
        'knip-work',
        lease.owner.token,
      );
      return await withPrivateCache(
        { namespace, stable, work, reuse: policy === 'reuse' },
        run,
      );
    }
  } finally {
    await lease.release();
  }
  requestSignal()?.throwIfAborted();
  return run(undefined);
}
