import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import type { Stats } from 'node:fs';
import path from 'pathe';
import type { SourceKnipWorkspaceConfigRecord } from './workspace-config';

export function resolveKnipCacheDependencies(
  record: SourceKnipWorkspaceConfigRecord,
): readonly string[] {
  return uniqueCodeUnitSortedStrings(
    (record.dependencies ?? []).map((file) =>
      normalizeAbsolutePath(path.resolve(record.owner.directory, file)),
    ),
  );
}

export function assertKnipCacheDependencyFile(
  file: string,
  info: Pick<Stats, 'isFile'> | undefined,
): void {
  if (info && !info.isFile())
    throw new Error(
      `Invalid source.knip dependencies entry. Expected a file at ${file}.`,
    );
}
