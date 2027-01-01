import { normalizeAbsolutePath } from '#utils/path';
import type { Dirent, readdir } from 'node:fs';
import { readdir as readEntries, realpath, stat } from 'node:fs/promises';
import path from 'pathe';

interface LexicalFsState {
  readonly ancestorTargetsCache: Map<string, Promise<ReadonlySet<string>>>;
  readonly cycleDirectories: Set<string>;
  readonly realpathCache: Map<string, Promise<string>>;
  readonly targetIsDirectoryCache: Map<string, Promise<boolean>>;
}

function cachedRealpath(
  targetPath: string,
  state: LexicalFsState,
): Promise<string> {
  let pending = state.realpathCache.get(targetPath);
  if (pending === undefined) {
    pending = realpath(targetPath);
    state.realpathCache.set(targetPath, pending);
  }
  return pending;
}

async function isTargetDirectory(target: string): Promise<boolean> {
  return (await stat(target)).isDirectory();
}

function cachedTargetIsDirectory(
  target: string,
  state: LexicalFsState,
): Promise<boolean> {
  let pending = state.targetIsDirectoryCache.get(target);
  if (pending === undefined) {
    pending = isTargetDirectory(target);
    state.targetIsDirectoryCache.set(target, pending);
  }
  return pending;
}

function getAncestorTargets(
  directory: string,
  state: LexicalFsState,
): Promise<ReadonlySet<string>> {
  const normalized = normalizeAbsolutePath(directory);
  let pending = state.ancestorTargetsCache.get(normalized);
  if (pending !== undefined) return pending;
  pending = (async () => {
    const parent = path.dirname(normalized);
    const [resolved, parentTargets] = await Promise.all([
      cachedRealpath(normalized, state),
      parent === normalized
        ? Promise.resolve(undefined)
        : getAncestorTargets(parent, state),
    ]);
    const targets = new Set<string>(parentTargets);
    targets.add(resolved);
    return targets;
  })();
  state.ancestorTargetsCache.set(normalized, pending);
  return pending;
}

async function isAncestorTarget(
  directory: string,
  target: string,
  state: LexicalFsState,
): Promise<boolean> {
  return (await getAncestorTargets(directory, state)).has(target);
}

function directoryEntry(entry: Dirent, isDirectory: boolean): Dirent {
  return new Proxy(entry, {
    get(target, property) {
      if (property === 'isDirectory') return () => isDirectory;
      return property === 'isSymbolicLink'
        ? () => false
        : Reflect.get(target, property);
    },
  });
}

async function lexicalEntry(
  directory: string,
  entry: Dirent,
  state: LexicalFsState,
): Promise<Dirent> {
  if (!entry.isSymbolicLink()) return entry;
  const lexicalPath = normalizeAbsolutePath(path.join(directory, entry.name));
  const target = await cachedRealpath(lexicalPath, state);
  if (!(await cachedTargetIsDirectory(target, state))) return entry;
  await recordAncestorCycle({
    directory,
    target,
    lexicalPath,
    state,
  });
  return directoryEntry(entry, true);
}

async function recordAncestorCycle(options: {
  directory: string;
  target: string;
  lexicalPath: string;
  state: LexicalFsState;
}): Promise<void> {
  if (
    await isAncestorTarget(options.directory, options.target, options.state)
  ) {
    options.state.cycleDirectories.add(path.resolve(options.lexicalPath));
  }
}

async function lexicalEntries(
  directory: string,
  state: LexicalFsState,
): Promise<Dirent[]> {
  if (state.cycleDirectories.has(path.resolve(directory))) return [];
  const entries = await readEntries(directory, { withFileTypes: true });
  return Promise.all(
    entries.map((entry) => readableLexicalEntry(directory, entry, state)),
  );
}

/** fdir omits the symlink directory itself from onlyDirectories results.
 * Present directory links as directories, retaining aliases and guarding only
 * ancestor cycles; sibling aliases must reach physical-identity validation.
 */
export function createLexicalDirectoryFs(): { readdir: typeof readdir } {
  const state: LexicalFsState = {
    ancestorTargetsCache: new Map(),
    cycleDirectories: new Set(),
    realpathCache: new Map(),
    targetIsDirectoryCache: new Map(),
  };
  return {
    readdir: ((
      directory: string,
      _options: unknown,
      callback: (error: unknown, entries?: Dirent[]) => void,
    ) => {
      readLexicalEntries(directory, state, callback);
    }) as typeof readdir,
  };
}

async function readLexicalEntries(
  directory: string,
  state: LexicalFsState,
  callback: (error: unknown, entries?: Dirent[]) => void,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await lexicalEntries(directory, state);
  } catch (error) {
    callback(error);
    return;
  }
  callback(null, entries);
}

async function readableLexicalEntry(
  directory: string,
  entry: Dirent,
  state: LexicalFsState,
): Promise<Dirent> {
  try {
    return await lexicalEntry(directory, entry, state);
  } catch (error) {
    if (isMissingLink(error)) return directoryEntry(entry, false);
    throw error;
  }
}

function isMissingLink(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(String(error.code))
  );
}
