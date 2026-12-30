import type { AnalysisReadDescriptor } from '#utils/analysis-input';
import { digestFile } from '#utils/file-digest';
import { normalizeAbsolutePath } from '#utils/path';
import {
  readPhysicalFileBinding,
  readPhysicalFileIdentity,
  readReplayStat,
  resolvePhysicalPath,
} from '#utils/physical-file-identity';
import { readPhysicalTypeScriptContent } from '#utils/typescript-bom';
import {
  getTypeScriptDirectoriesWithReplay,
  readTypeScriptDirectoryWithReplay,
} from '#utils/typescript-directory-replay';
import { readFileSync } from 'node:fs';
import { glob } from 'tinyglobby';
import ts from 'typescript';
import { createLexicalDirectoryFs } from '../workspace/lexical-directory-fs';
import { readMissingChildVersion } from './negative-probe';

const defaultTypeScriptDirectoryExists = ts.sys.directoryExists;
const defaultTypeScriptGetDirectories = ts.sys.getDirectories;
const defaultTypeScriptReadDirectory = ts.sys.readDirectory;
const defaultTypeScriptRealpath = ts.sys.realpath;

function hasTypeScriptDirectory(file: string): boolean {
  return ts.sys.directoryExists === defaultTypeScriptDirectoryExists
    ? (readReplayStat(file)?.isDirectory() ?? false)
    : ts.sys.directoryExists(file);
}

function readTypeScriptRealpath(file: string): string {
  if (
    ts.sys.realpath === defaultTypeScriptRealpath &&
    process.platform !== 'win32' &&
    file === normalizeAbsolutePath(file)
  ) {
    try {
      return resolvePhysicalPath(file);
    } catch {
      return file;
    }
  }
  return ts.sys.realpath!(file);
}
function readContent(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (
      ['ENOENT', 'ENOTDIR'].includes(
        String((error as NodeJS.ErrnoException).code),
      )
    )
      return undefined;
    throw error;
  }
}
function optional<T>(value: T | null): T | undefined {
  return value ?? undefined;
}
function readDirectory(
  descriptor: Extract<AnalysisReadDescriptor, { kind: 'ts-directory' }>,
): string[] {
  const [root, extensions, excludes, includes, depth] = descriptor.arguments;
  const canUseReplay =
    ts.sys.readDirectory === defaultTypeScriptReadDirectory &&
    ts.sys.realpath === defaultTypeScriptRealpath;
  return readTypeScriptDirectoryWithReplay(ts, canUseReplay, [
    root,
    optional(extensions),
    optional(excludes),
    optional(includes),
    optional(depth),
  ]);
}
function readGlob(
  descriptor: Extract<AnalysisReadDescriptor, { kind: 'glob' }>,
): Promise<string[]> {
  const options = {
    ...descriptor.options,
    ...(descriptor.lexicalDirectories && { fs: createLexicalDirectoryFs() }),
  };
  return glob(descriptor.patterns, options);
}
const readers = {
  'file-binding': (descriptor: { path: string }) =>
    readPhysicalFileBinding(descriptor.path),
  'file-identity': (descriptor: { path: string }) =>
    readPhysicalFileIdentity(descriptor.path),
  'missing-child': (descriptor: { path: string }) =>
    readMissingChildVersion(descriptor.path),
  directory: (descriptor: { path: string }) =>
    hasTypeScriptDirectory(descriptor.path),
  directories: (descriptor: { path: string }) =>
    getTypeScriptDirectoriesWithReplay(
      ts,
      ts.sys.getDirectories === defaultTypeScriptGetDirectories,
      descriptor.path,
    ),
  realpath: (descriptor: { path: string }) =>
    readTypeScriptRealpath(descriptor.path),
  'staged-realpath': (descriptor: { path: string }) =>
    readTypeScriptRealpath(descriptor.path),
  file: (descriptor: Extract<AnalysisReadDescriptor, { kind: 'file' }>) =>
    readReplayStat(descriptor.path)?.isFile() ?? false,
  content: (descriptor: Extract<AnalysisReadDescriptor, { kind: 'content' }>) =>
    readContent(descriptor.path),
  'file-size': (descriptor: { path: string }) =>
    ts.sys.getFileSize?.(descriptor.path),
  'file-digest': (descriptor: { path: string }) =>
    digestFile(descriptor.path).hash,
  'source-digest': (descriptor: { path: string }) =>
    digestFile(descriptor.path).hash,
  'typescript-content': (
    descriptor: Extract<AnalysisReadDescriptor, { kind: 'typescript-content' }>,
  ) =>
    descriptor.reader === 'physical'
      ? readPhysicalTypeScriptContent(descriptor.path)
      : ts.sys.readFile(descriptor.path),
  'config-text': (descriptor: { path: string }) =>
    ts.sys.readFile(descriptor.path),
  'ts-directory': readDirectory,
  glob: readGlob,
};
export async function replayDiscoveryRead(
  descriptor: AnalysisReadDescriptor,
): Promise<unknown> {
  const read = readers[descriptor.kind] as (
    input: AnalysisReadDescriptor,
  ) => unknown;
  return read(descriptor);
}

export function replaySynchronousDiscoveryRead(
  descriptor: Exclude<AnalysisReadDescriptor, { kind: 'glob' }>,
): unknown {
  const read = readers[descriptor.kind] as (
    input: typeof descriptor,
  ) => unknown;
  return read(descriptor);
}
