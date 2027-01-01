import { compareCodeUnits } from '#utils/collections';
import { lstat } from 'node:fs/promises';
import {
  type LiminaArtifactNamespace,
  toArtifactNamespaceRelativePath,
} from '../../domain/artifacts/namespace';
import type { GeneratedGraphWriteContext } from './types';

const maxConcurrentStaleChecks = 16;

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function isFileExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
}

export async function removeStaleGeneratedFiles(options: {
  context: GeneratedGraphWriteContext;
  previousOwnedPaths: readonly string[];
}): Promise<void> {
  const candidates = options.previousOwnedPaths.filter(
    (filePath) => !options.context.expectedFiles.has(filePath),
  );
  if (candidates.length === 0) return;

  const existing = Array.from({ length: candidates.length }, () => false);
  let nextIndex = 0;
  let firstErrorIndex = Infinity;
  let firstError: unknown;
  const runWorker = async (): Promise<void> => {
    while (true) {
      const current = nextIndex++;
      if (current >= candidates.length || current >= firstErrorIndex) return;
      try {
        existing[current] = await isFileExists(candidates[current]!);
      } catch (error) {
        if (current < firstErrorIndex) {
          firstErrorIndex = current;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.allSettled(
    Array.from(
      { length: Math.min(maxConcurrentStaleChecks, candidates.length) },
      runWorker,
    ),
  );
  if (firstErrorIndex !== Infinity) {
    throw firstError;
  }

  for (const [index, filePath] of candidates.entries()) {
    if (!existing[index]) continue;
    options.context.changes.push({
      path: filePath,
      status: 'delete',
    });
    options.context.changed = true;
  }
}

export function createOwnedArtifactLedger(options: {
  artifactNamespace: LiminaArtifactNamespace;
  expectedFiles: ReadonlySet<string>;
  manifestPath: string;
}): string[] {
  return [...options.expectedFiles, options.manifestPath]
    .map((filePath) =>
      toArtifactNamespaceRelativePath(options.artifactNamespace, filePath),
    )
    .sort(compareCodeUnits);
}
