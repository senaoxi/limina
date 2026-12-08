import { compareCodeUnits } from '#utils/collections';
import { lstat } from 'node:fs/promises';
import {
  type LiminaArtifactNamespace,
  toArtifactNamespaceRelativePath,
} from '../../domain/artifacts/namespace';
import type { GeneratedGraphWriteContext } from './types';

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

async function addStaleArtifact(options: {
  context: GeneratedGraphWriteContext;
  filePath: string;
}): Promise<void> {
  if (
    options.context.expectedFiles.has(options.filePath) ||
    !(await isFileExists(options.filePath))
  ) {
    return;
  }
  options.context.changes.push({
    path: options.filePath,
    status: 'delete',
  });
  options.context.changed = true;
}

export async function removeStaleGeneratedFiles(options: {
  context: GeneratedGraphWriteContext;
  previousOwnedPaths: readonly string[];
}): Promise<void> {
  for (const filePath of options.previousOwnedPaths) {
    await addStaleArtifact({ context: options.context, filePath });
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
