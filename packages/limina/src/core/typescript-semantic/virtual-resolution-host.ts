import {
  observeAnalysisRead,
  readAnalysisInput,
  withoutAnalysisReads,
} from '#utils/analysis-input';
import { normalizeAbsolutePath } from '#utils/path';
import { randomUUID } from 'node:crypto';
import path from 'pathe';
import type ts from 'typescript';

/**
Staged files and compiler-planned outputs expose their directory ancestry.
Planned outputs supply no file content, membership, or write authority.
*/
export function withVirtualResolutionFiles<T extends ts.ModuleResolutionHost>(
  host: T,
  files: ReadonlyMap<string, string> | undefined,
  plannedOutputs: readonly string[] = [],
  options?: { observeStaged: true },
): T {
  if (!files?.size && plannedOutputs.length === 0) return host;
  const exists = host.fileExists.bind(host);
  const read = host.readFile.bind(host);
  const directoryExists = host.directoryExists?.bind(host);
  const realpath = host.realpath?.bind(host);
  const stagedScope = options?.observeStaged ? randomUUID() : undefined;
  const directories = new Set<string>();
  const staged = files?.keys() ?? [];
  for (const file of staged) addDirectories(directories, file);
  for (const file of plannedOutputs)
    addDirectories(directories, normalizeAbsolutePath(file));
  return {
    ...host,
    ...(stagedScope !== undefined &&
      realpath !== undefined && {
        // The compiler still chooses the canonical path. Materialization may add
        // the planned regular file, while a link change alters its selection.
        realpath: (file: string) =>
          files?.has(normalizeAbsolutePath(file))
            ? readAnalysisInput(
                file,
                () => withoutAnalysisReads(() => realpath(file)),
                'staged-realpath',
              )
            : realpath(file),
      }),
    fileExists: (file) => {
      const stagedPath = normalizeAbsolutePath(file);
      if (files?.has(stagedPath) !== true) return exists(file);
      observeOverlayFile(stagedScope, stagedPath, 'exists', true, () =>
        files.has(stagedPath),
      );
      return true;
    },
    readFile: (file) => {
      const stagedPath = normalizeAbsolutePath(file);
      const value = files?.get(stagedPath);
      if (value === undefined) return read(file);
      observeOverlayFile(stagedScope, stagedPath, 'read', value, () =>
        files?.get(stagedPath),
      );
      return value;
    },
    directoryExists: (directory) =>
      directories.has(normalizeAbsolutePath(directory)) ||
      directoryExists?.(directory) === true,
  };
}

function observeOverlayFile(
  scope: string | undefined,
  file: string,
  kind: 'exists' | 'read',
  value: boolean | string,
  read: () => boolean | string | undefined,
): void {
  if (scope === undefined) return;
  observeAnalysisRead({
    path: file,
    key: JSON.stringify(['staged-file', scope, kind, file]),
    value,
    read,
    virtual: true,
    stagedFile: true,
  });
}

function addDirectories(directories: Set<string>, file: string): void {
  let directory = path.dirname(file);
  while (!directories.has(directory)) {
    directories.add(directory);
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
}
