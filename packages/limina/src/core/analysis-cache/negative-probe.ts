import {
  normalizeAbsolutePath,
  normalizedBaseName,
  normalizedJoinChild,
  normalizedParentDirectory,
} from '#utils/path';
import { optionalLstat, pathBindingHash } from '#utils/path-binding';
import { readPhysicalDirectoryListing } from '#utils/physical-file-identity';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync, type Stats, statSync } from 'node:fs';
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

interface DirectoryRound {
  readonly children: Map<string, DirectoryChildren>;
  readonly probeCounts: Map<string, number>;
  readonly probes: Map<string, ResolvedNegativeProbe | null>;
  readonly entryKinds: Map<string, 'dir' | 'non-dir' | 'missing'>;
}

const emptyNames: ReadonlySet<string> = new Set();
const directoryRounds = new AsyncLocalStorage<DirectoryRound>();
const DIRECTORY_READDIR_THRESHOLD = 4;

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function optionalStat(filePath: string): Stats | undefined {
  try {
    return statSync(filePath, { throwIfNoEntry: false });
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
  let cached = round.children.get(directory);
  if (cached === undefined) {
    cached =
      readPhysicalDirectoryListing(
        directory,
        !ts.sys.useCaseSensitiveFileNames,
      ) ?? readDirectoryChildren(directory);
    round.children.set(directory, cached);
  }
  return cached;
}

/**
 * Reuses a single `readdirSync` per directory across one synchronous or
 * asynchronous validation round, avoiding redundant syscalls across sibling
 * negative probes. Never retain across filesystem mutations.
 */
export class DirectoryChildrenReplay {
  readonly #round: DirectoryRound = {
    children: new Map(),
    probeCounts: new Map(),
    probes: new Map(),
    entryKinds: new Map(),
  };

  isActive(): boolean {
    return directoryRounds.getStore() === this.#round;
  }

  run<T>(operation: () => T): T {
    return directoryRounds.run(this.#round, operation);
  }
}

export function hasActiveDirectoryChildrenReplay(): boolean {
  return directoryRounds.getStore() !== undefined;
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
function probeEntryKind(
  entryPath: string,
  round: DirectoryRound | undefined,
): 'dir' | 'non-dir' | 'missing' {
  const cached = round?.entryKinds.get(entryPath);
  if (cached !== undefined) return cached;
  const stat = optionalLstat(entryPath);
  let kind: 'dir' | 'non-dir' | 'missing';
  if (stat === undefined) kind = 'missing';
  else if (
    stat.isDirectory() ||
    (stat.isSymbolicLink() && (optionalStat(entryPath)?.isDirectory() ?? false))
  )
    kind = 'dir';
  else kind = 'non-dir';
  round?.entryKinds.set(entryPath, kind);
  return kind;
}

export function resolveNegativeProbe(
  filePath: string,
): ResolvedNegativeProbe | null {
  const target = normalizeAbsolutePath(filePath);
  const round = directoryRounds.getStore();
  if (round !== undefined && round.probes.has(target))
    return round.probes.get(target)!;
  const resolved = computeNegativeProbe(target, round);
  round?.probes.set(target, resolved);
  return resolved;
}

function computeNegativeProbe(
  target: string,
  round: DirectoryRound | undefined,
): ResolvedNegativeProbe | null {
  if (
    isManagedArtifactSegment(target) ||
    probeEntryKind(target, round) !== 'missing'
  )
    return null;
  let child = target;
  let parent = normalizedParentDirectory(child);
  while (parent !== child) {
    const parentKind = probeEntryKind(parent, round);
    if (parentKind === 'missing') {
      child = parent;
      parent = normalizedParentDirectory(child);
      continue;
    }
    if (parentKind !== 'dir') return null;
    const childName = normalizedBaseName(child);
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
  const round = directoryRounds.getStore();
  if (round !== undefined) {
    const existing = round.children.get(directory);
    if (existing !== undefined) {
      return classifyDirectoryChild(existing, child);
    }
    const probes = (round.probeCounts.get(directory) ?? 0) + 1;
    round.probeCounts.set(directory, probes);
    if (probes < DIRECTORY_READDIR_THRESHOLD) {
      if (probeEntryKind(directory, round) !== 'dir') return 'non-dir';
      return probeEntryKind(normalizedJoinChild(directory, child), round) ===
        'missing'
        ? 'absent'
        : 'present';
    }
    const cached = cachedDirectoryChildren(directory);
    if (cached !== undefined) return classifyDirectoryChild(cached, child);
  }
  if (!optionalStat(directory)?.isDirectory()) return 'non-dir';
  return optionalLstat(normalizedJoinChild(directory, child)) === undefined
    ? 'absent'
    : 'present';
}

function classifyDirectoryChild(
  directory: DirectoryChildren,
  child: string,
): 'non-dir' | 'present' | 'absent' {
  if (!directory.isDir) return 'non-dir';
  return directory.names.has(child) ||
    (directory.foldedNames !== undefined &&
      directory.foldedNames.has(foldCaseName(child)))
    ? 'present'
    : 'absent';
}

export function readMissingChildVersion(childPath: string): string {
  const normalized = normalizeAbsolutePath(childPath);
  const directory = normalizedParentDirectory(normalized);
  if (directory === normalized)
    return `non-dir:${pathBindingHash(normalized, analysisHash)}`;
  const child = normalizedBaseName(normalized);
  const directoryBinding = pathBindingHash(directory, analysisHash);
  const state = inspectDirectoryChild(directory, child);
  return `${state}:${directoryBinding}`;
}

export function isAbsentMissingChildVersion(version: string): boolean {
  return version.startsWith('absent:');
}
