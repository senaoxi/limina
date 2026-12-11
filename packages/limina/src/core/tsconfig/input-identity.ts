import { createHash } from 'node:crypto';
import {
  hashVirtualFiles,
  hasVirtualFileDigest,
} from '../../domain/artifacts/virtual-files';

/**
Config overlays participate in semantic cache identity; no state is persisted.
*/
export function configInputIdentity(
  files: ReadonlyMap<string, string> | undefined,
): string | undefined {
  if (files === undefined) return undefined;
  if (hasVirtualFileDigest(files))
    return hashVirtualFiles(
      files,
      files
        .keys()
        .toArray()
        .sort((left, right) => left.localeCompare(right)),
    );
  const entries = [...files].sort(([left], [right]) =>
    left.localeCompare(right),
  );
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}
