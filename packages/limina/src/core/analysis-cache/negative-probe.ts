import { normalizeAbsolutePath } from '#utils/path';
import { optionalLstat, pathBindingHash } from '#utils/path-binding';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync, type Stats, statSync } from 'node:fs';
import path from 'pathe';
import ts from 'typescript';
import { analysisHash } from './identity';

export interface ResolvedNegativeProbe {
  readonly dir: string;
  readonly child: string;
  readonly childPath: string;
}

interface DirectoryChildren {
  readonly isDir: boolean;
  readonly names: ReadonlySet<string>;
  readonly foldedNames?: ReadonlySet<string>;
}

const emptyNames: ReadonlySet<string> = new Set();
const directoryRounds = new AsyncLocalStorage<Map<string, DirectoryChildren>>();

function isMissingError(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes(
    String((error as NodeJS.ErrnoException).code),
  );
}

function optionalStat(filePath: string): Stats | undefined {
  try {
    return statSync(filePath);
  } catch (error) {
    if (isMissingError(error)) return undefined;
    throw error;
  }
}

function foldCaseName(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

function readDirectoryChildren(directory: string): DirectoryChildren {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if (isMissingError(error)) return { isDir: false, names: emptyNames };
    throw error;
  }
  const names = new Set(entries);
  if (ts.sys.useCaseSensitiveFileNames) return { isDir: true, names };
  const foldedNames = new Set<string>();
  for (const entry of entries) foldedNames.add(foldCaseName(entry));
  return { isDir: true, names, foldedNames };
}

function cachedDirectoryChildren(
  directory: string,
): DirectoryChildren | undefined {
  const round = directoryRounds.getStore();
  if (round === undefined) return undefined;
  let cached = round.get(directory);
  if (cached === undefined) {
    cached = readDirectoryChildren(directory);
    round.set(directory, cached);
  }
  return cached;
}

/**
 * Reuses a single `readdirSync` per directory across one synchronous or
 * asynchronous validation round, avoiding redundant syscalls across sibling
 * negative probes. Never retain across filesystem mutations.
 */
export class DirectoryChildrenReplay {
  readonly #round = new Map<string, DirectoryChildren>();

  run<T>(operation: () => T): T {
    return directoryRounds.run(this.#round, operation);
  }
}

function isManagedArtifactSegment(filePath: string): boolean {
  return (
    filePath.endsWith('/.limina') ||
    filePath.includes('/.limina/') ||
    filePath === '.limina'
  );
}

/**
 * Collapses an absent path to its deepest existing directory ancestor `dir`
 * and the immediate missing entry `child` inside `dir`.
 *
 * Returns `null` when `filePath` itself exists (including as a directory or
 * dangling symlink), when the path crosses Limina's managed `.limina` artifact
 * directory, when the deepest existing ancestor is not a directory (e.g. a
 * regular file or dangling symlink), or when reaching filesystem root.
 * Callers must fall back to full path-level observation in those cases.
 */
export function resolveNegativeProbe(
  filePath: string,
): ResolvedNegativeProbe | null {
  const target = normalizeAbsolutePath(filePath);
  if (isManagedArtifactSegment(target) || optionalLstat(target) !== undefined)
    return null;
  let child = target;
  let parent = path.dirname(child);
  while (parent !== child) {
    const parentStat = optionalLstat(parent);
    if (parentStat === undefined) {
      child = parent;
      parent = path.dirname(child);
      continue;
    }
    const isDirectory =
      parentStat.isDirectory() ||
      (parentStat.isSymbolicLink() &&
        (optionalStat(parent)?.isDirectory() ?? false));
    if (!isDirectory) return null;
    const childName = path.basename(child);
    if (childName === '.limina') return null;
    return {
      dir: parent,
      child: childName,
      childPath: child,
    };
  }
  return null;
}

function inspectDirectoryChild(
  directory: string,
  child: string,
): 'non-dir' | 'present' | 'absent' {
  const cached = cachedDirectoryChildren(directory);
  if (cached !== undefined) {
    if (!cached.isDir) return 'non-dir';
    return cached.names.has(child) ||
      (cached.foldedNames !== undefined &&
        cached.foldedNames.has(foldCaseName(child)))
      ? 'present'
      : 'absent';
  }
  if (!optionalStat(directory)?.isDirectory()) return 'non-dir';
  return optionalLstat(path.join(directory, child)) === undefined
    ? 'absent'
    : 'present';
}

export function readMissingChildVersion(childPath: string): string {
  const normalized = normalizeAbsolutePath(childPath);
  const directory = path.dirname(normalized);
  if (directory === normalized)
    return `non-dir:${pathBindingHash(normalized, analysisHash)}`;
  const child = path.basename(normalized);
  const directoryBinding = pathBindingHash(directory, analysisHash);
  const state = inspectDirectoryChild(directory, child);
  return `${state}:${directoryBinding}`;
}

export function isAbsentMissingChildVersion(version: string): boolean {
  return version.startsWith('absent:');
}
