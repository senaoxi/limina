import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'pathe';
import {
  assertArtifactPathOperationSafe,
  ensureArtifactParentDirectory,
  type LiminaArtifactNamespace,
  resolveArtifactNamespacePath,
} from '../domain/artifacts/namespace';
import {
  acquireCrossProcessWriteLease,
  type CrossProcessLease,
} from '../utils/mutation/cross-process-lease';

export interface VerdictPublication {
  readonly namespace: LiminaArtifactNamespace;
  readonly assertCurrent?: () => void;
  readonly canPublish?: () => boolean;
  readonly beforePublish?: () => Promise<void>;
  readonly onPublished?: (revision: string) => Promise<void>;
}

function revision(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// Even an invalid encoding is a physical parent. Only ENOENT permits creation.
export function observeVerdict(file: string): {
  readonly bytes?: Buffer;
  readonly revision: string | undefined;
} {
  try {
    const bytes = readFileSync(file);
    return { bytes, revision: revision(bytes) };
  } catch (error) {
    const isMissing =
      error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return { revision: isMissing ? 'missing' : undefined };
  }
}

async function acquireLease(
  namespace: LiminaArtifactNamespace,
  file: string,
  leaseName: string,
) {
  const readers = resolveArtifactNamespacePath(
    namespace,
    '.state',
    'leases',
    leaseName,
    'readers',
  );
  await assertArtifactPathOperationSafe(namespace, readers, {
    targetKind: 'directory',
  });
  await ensureArtifactParentDirectory(namespace, file);
  // Contention should only discard an optional cache write, never stall a check.
  return acquireCrossProcessWriteLease(namespace.canonicalRootDir, {
    leaseName,
    timeoutMs: 0,
  });
}

export async function publishVerdict(
  scope: VerdictPublication,
  file: string,
  baseline: string,
  bytes: Buffer,
): Promise<string | undefined> {
  const leaseName = `governance-${path.basename(path.dirname(file))}-${path.basename(file)}`;
  let lease: CrossProcessLease;
  try {
    lease = await acquireLease(scope.namespace, file, leaseName);
  } catch {
    return undefined;
  }
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}-${randomUUID()}.tmp`,
  );
  let isStaged = false;
  try {
    if (observeVerdict(file).revision !== baseline) return undefined;
    try {
      writeFileSync(temporary, bytes, { flag: 'wx' });
      isStaged = true;
    } catch {
      return undefined;
    }
    // Execution drift must reach the caller. Only storage and late receipt
    // failures are optional once an invocation has begun producing effects.
    await scope.beforePublish?.();
    try {
      await assertArtifactPathOperationSafe(scope.namespace, file, {
        targetKind: 'file',
      });
    } catch {
      return undefined;
    }
    scope.assertCurrent?.();
    if (scope.canPublish?.() === false) return undefined;
    if (observeVerdict(file).revision !== baseline) return undefined;
    try {
      renameSync(temporary, file);
      isStaged = false;
    } catch {
      return undefined;
    }
  } finally {
    if (isStaged) {
      try {
        unlinkSync(temporary);
      } catch {
        // The failed candidate is never used as a parent.
      }
    }
    try {
      await lease.release();
    } catch {
      // A failed release cannot invalidate an atomically published file.
    }
  }
  const published = revision(bytes);
  try {
    await scope.onPublished?.(published);
  } catch {
    // Loss of the optional acknowledgement cannot replay a committed write.
  }
  return published;
}
