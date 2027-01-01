import { normalizeAbsolutePath } from '#utils/path';
import {
  hasActivePhysicalFileReplay,
  type PhysicalFileSystemEntries,
  readPhysicalFileSystemEntries,
  resolvePhysicalPath,
} from '#utils/physical-file-identity';
import type ts from 'typescript';

interface TypeScriptMatchFilesApi {
  matchFiles?: (
    path: string,
    extensions: readonly string[] | undefined,
    excludes: readonly string[] | undefined,
    includes: readonly string[] | undefined,
    isCaseSensitiveFileNames: boolean,
    currentDirectory: string,
    depth: number | undefined,
    getFileSystemEntries: (path: string) => PhysicalFileSystemEntries,
    realpath: (path: string) => string,
  ) => string[];
}

function replayRealpath(compiler: typeof ts, directory: string): string {
  if (
    process.platform !== 'win32' &&
    directory === normalizeAbsolutePath(directory)
  ) {
    try {
      return resolvePhysicalPath(directory);
    } catch {
      return directory;
    }
  }
  return compiler.sys.realpath ? compiler.sys.realpath(directory) : directory;
}

/**
Executes `ts.sys.readDirectory` through TypeScript's own `matchFiles` backed by
the active `PhysicalFileReplay` directory and realpath caches whenever stock
`ts.sys.readDirectory` and `ts.sys.realpath` are active.
*/
export function readTypeScriptDirectoryWithReplay(
  compiler: typeof ts,
  canUseReplay: boolean,
  arguments_: Parameters<typeof ts.sys.readDirectory>,
): string[] {
  const matchFiles = (compiler as typeof ts & TypeScriptMatchFilesApi)
    .matchFiles;
  if (
    !canUseReplay ||
    typeof matchFiles !== 'function' ||
    !hasActivePhysicalFileReplay()
  ) {
    return compiler.sys.readDirectory(...arguments_);
  }
  const [root, extensions, excludes, includes, depth] = arguments_;
  return matchFiles(
    root,
    extensions,
    excludes,
    includes,
    compiler.sys.useCaseSensitiveFileNames,
    compiler.sys.getCurrentDirectory(),
    depth,
    (directory) => readPhysicalFileSystemEntries(directory)!,
    (directory) => replayRealpath(compiler, directory),
  );
}

/**
Executes `ts.sys.getDirectories` through the active `PhysicalFileReplay`
directory entry cache whenever stock `ts.sys.getDirectories` is active.
*/
export function getTypeScriptDirectoriesWithReplay(
  compiler: typeof ts,
  canUseReplay: boolean,
  directory: string,
): string[] {
  if (!canUseReplay) return compiler.sys.getDirectories(directory);
  const entries = readPhysicalFileSystemEntries(directory);
  return entries === undefined
    ? compiler.sys.getDirectories(directory)
    : [...entries.directories];
}
