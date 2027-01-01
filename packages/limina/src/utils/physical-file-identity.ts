import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type BigIntStats,
  type Dirent,
  lstatSync,
  opendirSync,
  readdirSync,
  realpathSync,
  type Stats,
  statSync,
} from 'node:fs';
import { compareCodeUnits } from './collections';
import {
  normalizeAbsolutePath,
  normalizedBaseName,
  normalizedJoinChild,
  normalizedParentDirectory,
} from './path';

export type PhysicalFileIdentity =
  | {
      state: 'verified';
      canonicalPath: string;
      canonicalId: string;
      size: string;
      mtime: string;
      ctime: string;
    }
  | { state: 'unavailable'; reason: string };

export interface PhysicalFileSystemEntries {
  readonly files: readonly string[];
  readonly directories: readonly string[];
}

export interface PhysicalDirectoryListing {
  readonly isDir: boolean;
  readonly names: ReadonlySet<string>;
  dirents?: readonly Dirent[];
  fsEntries?: PhysicalFileSystemEntries;
  foldedNames?: ReadonlySet<string>;
  asciiNamesOnly?: boolean;
  maxMissingPathLength?: number;
}

interface PhysicalRound {
  readonly reuseAbsentListings: boolean;
  paths: Map<string, string>;
  parentHits: Map<string, number>;
  parentMisses?: Map<string, number>;
  siblingCounts?: ReadonlyMap<string, number>;
  parents: Map<string, string>;
  listings: Map<string, PhysicalDirectoryListing | null>;
  relativeEntries?: Map<string, PhysicalFileSystemEntries>;
  identities: Map<string, PhysicalFileIdentity>;
  lstats: Map<string, BigIntStats | null>;
  stats: Map<string, BigIntStats | null>;
}
const physicalRounds = new AsyncLocalStorage<PhysicalRound>();
const PARENT_AMORTIZE_THRESHOLD = 8;
const PROJECTED_PARENT_AMORTIZE_THRESHOLD = 2;
const SIBLING_MISS_THRESHOLD = 32;
const MAX_MISS_LISTING_ENTRIES = 64;
const emptyDirectoryNames: ReadonlySet<string> = new Set();
const emptyFileSystemEntries: PhysicalFileSystemEntries = Object.freeze({
  files: Object.freeze([]),
  directories: Object.freeze([]),
});

function isMissingDirectoryError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isAsciiName(name: string): boolean {
  for (let index = 0; index < name.length; index += 1) {
    if (name.codePointAt(index)! >= 0x80) return false;
  }
  return true;
}

function foldDirectoryName(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

function ensureFoldedNames(
  listing: PhysicalDirectoryListing,
): ReadonlySet<string> {
  if (listing.foldedNames !== undefined) return listing.foldedNames;
  const folded = new Set<string>();
  let hasOnlyAsciiNames = true;
  for (const name of listing.names) {
    folded.add(foldDirectoryName(name));
    if (hasOnlyAsciiNames && !isAsciiName(name)) hasOnlyAsciiNames = false;
  }
  listing.asciiNamesOnly = hasOnlyAsciiNames;
  listing.foldedNames = folded;
  return folded;
}

/**
Only an explicit read-only replay owns these observations.
*/
export class PhysicalFileReplay {
  readonly #round: PhysicalRound;

  constructor(options: { reuseAbsentListings?: boolean } = {}) {
    this.#round = {
      reuseAbsentListings: options.reuseAbsentListings === true,
      paths: new Map(),
      parentHits: new Map(),
      parents: new Map(),
      listings: new Map(),
      identities: new Map(),
      lstats: new Map(),
      stats: new Map(),
    };
  }

  isActive(): boolean {
    return physicalRounds.getStore() === this.#round;
  }

  run<T>(operation: () => T): T {
    return physicalRounds.run(this.#round, operation);
  }
}

export function hasActivePhysicalFileReplay(): boolean {
  return physicalRounds.getStore() !== undefined;
}

export function preparePhysicalPathBatch(files: Iterable<string>): void {
  const round = physicalRounds.getStore();
  if (round === undefined || process.platform === 'win32') return;
  const counts = new Map<string, number>();
  for (const file of files) {
    const parent = normalizedParentDirectory(file);
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  round.siblingCounts = counts;
}

// Reuse the collector's physical round if it has one. Only eager root lists
// can be counted before enumeration without consuming a caller's iterator.
export function withPhysicalRootBatch<T>(
  files: Iterable<string>,
  enumerate: () => T,
): T {
  if (
    process.platform === 'win32' ||
    !Array.isArray(files) ||
    files.length < PARENT_AMORTIZE_THRESHOLD ||
    physicalRounds.getStore() !== undefined
  )
    return enumerate();
  return new PhysicalFileReplay().run(() => {
    preparePhysicalPathBatch(files);
    return enumerate();
  });
}

function isKnownDirentType(entry: Dirent): boolean {
  return (
    entry.isFile() ||
    entry.isDirectory() ||
    entry.isSymbolicLink() ||
    entry.isBlockDevice() ||
    entry.isCharacterDevice() ||
    entry.isFIFO() ||
    entry.isSocket()
  );
}

function resolveReplayEntryStat(filePath: string): BigIntStats | undefined {
  try {
    return readReplayStat(filePath);
  } catch {
    return undefined;
  }
}

function buildFileSystemEntries(
  directory: string,
  dirents: readonly Dirent[],
): PhysicalFileSystemEntries {
  const files: string[] = [];
  const directories: string[] = [];
  for (const dirent of dirents) {
    const entry = dirent.name;
    if (entry === '.' || entry === '..') continue;
    let stat: Pick<Stats, 'isFile' | 'isDirectory'> | undefined;
    if (dirent.isSymbolicLink() || !isKnownDirentType(dirent)) {
      const child =
        directory === '.' ? entry : normalizedJoinChild(directory, entry);
      stat = resolveReplayEntryStat(child);
      if (stat === undefined) continue;
    } else {
      stat = dirent;
    }
    if (stat.isFile()) files.push(entry);
    else if (stat.isDirectory()) directories.push(entry);
  }
  files.sort(compareCodeUnits);
  directories.sort(compareCodeUnits);
  return { files, directories };
}

function isAbsoluteReplayPath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:\//u.test(value);
}

function readListing(
  directory: string,
  round: PhysicalRound,
): PhysicalDirectoryListing | null {
  if (round.listings.has(directory)) return round.listings.get(directory)!;
  let listing: PhysicalDirectoryListing | null;
  try {
    // Wait for a native miss to establish how long a missing path the
    // filesystem will accept through this parent.
    const dirents = readdirSync(directory, { withFileTypes: true });
    const names = new Set<string>();
    for (const dirent of dirents) names.add(dirent.name);
    listing = {
      isDir: true,
      names,
      dirents,
      maxMissingPathLength: 0,
    };
  } catch (error) {
    // Searching an executable directory need not require listing permission.
    listing = isMissingDirectoryError(error)
      ? { isDir: false, names: emptyDirectoryNames }
      : null;
  }
  round.listings.set(directory, listing);
  return listing;
}

/**
Share one `readdirSync(..., { withFileTypes: true })` per directory across
TypeScript directory scans, negative probes, and physical path resolution
inside the active read-only replay round. Returns `undefined` when no replay
is active.
*/
export function readPhysicalFileSystemEntries(
  directory: string,
): PhysicalFileSystemEntries | undefined {
  const round = physicalRounds.getStore();
  if (round === undefined) return undefined;
  const target = directory || '.';
  if (!isAbsoluteReplayPath(target)) {
    round.relativeEntries ??= new Map();
    const cached = round.relativeEntries.get(target);
    if (cached !== undefined) return cached;
    let entries: PhysicalFileSystemEntries;
    try {
      entries = buildFileSystemEntries(
        target,
        readdirSync(target, { withFileTypes: true }),
      );
    } catch {
      entries = emptyFileSystemEntries;
    }
    round.relativeEntries.set(target, entries);
    return entries;
  }
  const normalized = normalizeAbsolutePath(target);
  const listing = readListing(normalized, round);
  if (listing === null || !listing.isDir) return emptyFileSystemEntries;
  if (listing.fsEntries !== undefined) return listing.fsEntries;
  let dirents = listing.dirents;
  if (dirents === undefined) {
    try {
      dirents = readdirSync(normalized, { withFileTypes: true });
      listing.dirents = dirents;
    } catch {
      listing.fsEntries = emptyFileSystemEntries;
      return emptyFileSystemEntries;
    }
  }
  const entries = buildFileSystemEntries(normalized, dirents);
  listing.fsEntries = entries;
  return entries;
}

/**
Share one directory listing across negative probes and physical resolution in
the active replay round. Returns `undefined` when no replay is active, or `null`
when listing failed with a non-missing error (e.g. EACCES).
*/
export function readPhysicalDirectoryListing(
  directory: string,
  requiresFoldedNames: boolean,
): PhysicalDirectoryListing | null | undefined {
  const round = physicalRounds.getStore();
  if (round === undefined) return undefined;
  const listing = readListing(directory, round);
  if (requiresFoldedNames && listing?.isDir) ensureFoldedNames(listing);
  return listing;
}

function smallDirectoryNames(parent: string): Set<string> | undefined {
  const directory = opendirSync(parent);
  try {
    const names = new Set<string>();
    for (let count = 0; count <= MAX_MISS_LISTING_ENTRIES; count++) {
      const entry = directory.readSync();
      if (entry === null) return names;
      if (!isAsciiName(entry.name)) break;
      names.add(entry.name);
    }
    return undefined;
  } finally {
    directory.closeSync();
  }
}

function noteMissingChild(file: string, round: PhysicalRound): void {
  if (
    !round.reuseAbsentListings ||
    process.platform === 'win32' ||
    file !== normalizeAbsolutePath(file)
  )
    return;
  const parent = normalizedParentDirectory(file);
  const listing = round.listings.get(parent);
  if (listing !== undefined) {
    if (listing?.maxMissingPathLength !== undefined)
      listing.maxMissingPathLength = Math.max(
        listing.maxMissingPathLength,
        file.length,
      );
    return;
  }
  round.parentMisses ??= new Map();
  const count = (round.parentMisses.get(parent) ?? 0) + 1;
  round.parentMisses.set(parent, count);
  if (count !== SIBLING_MISS_THRESHOLD) return;
  try {
    const names = smallDirectoryNames(parent);
    if (names !== undefined)
      round.listings.set(parent, {
        isDir: true,
        names,
        maxMissingPathLength: file.length,
      });
  } catch {
    // A directory may be searchable without being readable.
  }
}

/**
Return true only when an already-cached parent directory listing in the active
replay round proves that `file` does not exist on disk (even case-insensitively).
Never performs new filesystem I/O.
*/
export function isKnownAbsentInPhysicalReplay(file: string): boolean {
  const round = physicalRounds.getStore();
  if (
    round === undefined ||
    !round.reuseAbsentListings ||
    process.platform === 'win32' ||
    file !== normalizeAbsolutePath(file)
  )
    return false;
  const parent = normalizedParentDirectory(file);
  if (parent === file) return false;
  const listing = round.listings.get(parent);
  if (listing === undefined || listing === null) return false;
  if (!listing.isDir) return true;
  const base = normalizedBaseName(file);
  return (
    base !== '.' &&
    base !== '..' &&
    // A symlink can expand a short parent beyond the native path limit.
    (listing.maxMissingPathLength === undefined ||
      file.length <= listing.maxMissingPathLength) &&
    !base.includes('\0') &&
    isAsciiName(base) &&
    !listing.names.has(base) &&
    !ensureFoldedNames(listing).has(base.toLowerCase()) &&
    // Filesystem case folding can equate non-ASCII names with ASCII spellings.
    listing.asciiNamesOnly === true
  );
}

function parentNames(
  parent: string,
  round: PhysicalRound,
): ReadonlySet<string> | null {
  const listing = readListing(parent, round);
  return listing?.isDir ? listing.names : null;
}

function rawLstatBigInt(file: string): BigIntStats | undefined {
  try {
    return lstatSync(file, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    if (isMissingDirectoryError(error)) return undefined;
    throw error;
  }
}

function rawStatBigInt(file: string): BigIntStats | undefined {
  try {
    return statSync(file, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    if (isMissingDirectoryError(error)) return undefined;
    throw error;
  }
}

/**
 * Share one `lstat` per path across a read-only `PhysicalFileReplay` round.
 * Non-symlink entries also populate the round's `stat` table directly.
 */
export function readReplayLstat(file: string): BigIntStats | undefined {
  const round = physicalRounds.getStore();
  if (round === undefined) return rawLstatBigInt(file);
  if (round.lstats.has(file)) return round.lstats.get(file) ?? undefined;
  if (isKnownAbsentInPhysicalReplay(file)) {
    round.lstats.set(file, null);
    round.stats.set(file, null);
    return undefined;
  }
  const stat = rawLstatBigInt(file);
  round.lstats.set(file, stat ?? null);
  if (stat === undefined) {
    round.stats.set(file, null);
    noteMissingChild(file, round);
  } else if (!stat.isSymbolicLink()) round.stats.set(file, stat);
  return stat;
}

/**
 * Share one `stat` per path across a read-only `PhysicalFileReplay` round,
 * reusing a non-symlink `lstat` when already observed.
 */
export function readReplayStat(file: string): BigIntStats | undefined {
  const round = physicalRounds.getStore();
  if (round === undefined) return rawStatBigInt(file);
  if (round.stats.has(file)) return round.stats.get(file) ?? undefined;
  const linkStat = readReplayLstat(file);
  if (linkStat === undefined) return undefined;
  if (!linkStat.isSymbolicLink()) return linkStat;
  const targetStat = rawStatBigInt(file);
  round.stats.set(file, targetStat ?? null);
  return targetStat;
}

// Distinguish a current miss from a failed stat or an unusable stamp.
export function hasMissingReplayStat(file: string): boolean {
  return physicalRounds.getStore()?.stats.get(file) === null;
}

/**
 * Propagate exact identity prefixes (`realpath(p) === p`) into the round's
 * path and parent caches: if every component along `file` is neither a symlink
 * nor differently cased on disk, the same holds for every ancestor prefix.
 */
function recordCanonicalPath(
  round: PhysicalRound,
  file: string,
  canonical: string,
  isLink: boolean,
): void {
  round.paths.set(file, canonical);
  if (isLink) return;
  if (canonical === file) {
    let cursor = normalizedParentDirectory(file);
    while (cursor !== file) {
      const hasParent = round.parents.has(cursor);
      if (!hasParent) round.parents.set(cursor, cursor);
      if (!round.paths.has(cursor)) round.paths.set(cursor, cursor);
      if (hasParent) break;
      const next = normalizedParentDirectory(cursor);
      if (next === cursor) break;
      cursor = next;
    }
    return;
  }
  const parent = normalizedParentDirectory(file);
  if (parent !== file && !round.parents.has(parent)) {
    round.parents.set(parent, normalizedParentDirectory(canonical));
  }
}

/**
Native resolution remains authoritative for aliases and unknown spellings.
*/
export function resolvePhysicalPath(file: string, isLink?: boolean): string {
  const round = physicalRounds.getStore();
  if (round === undefined)
    return normalizeAbsolutePath(realpathSync.native(file));
  const cached = round.paths.get(file) ?? round.parents.get(file);
  if (cached !== undefined) return cached;
  // Native resolution owns dot segments and trailing directory symlinks.
  if (process.platform === 'win32' || file !== normalizeAbsolutePath(file)) {
    const canonical = normalizeAbsolutePath(realpathSync.native(file));
    round.paths.set(file, canonical);
    return canonical;
  }
  const parent = normalizedParentDirectory(file);
  const isSymbolicLink =
    isLink ?? readReplayLstat(file)?.isSymbolicLink() ?? true;
  if (parent === file || isSymbolicLink) {
    const canonical = normalizeAbsolutePath(realpathSync.native(file));
    round.paths.set(file, canonical);
    return canonical;
  }
  // Reuse an already-cached parent directory listing + canonical parent
  // without issuing additional realpath or readdir syscalls.
  const existingListing = round.listings.get(parent);
  const existingCanonicalParent =
    round.parents.get(parent) ?? round.paths.get(parent);
  if (
    existingCanonicalParent !== undefined &&
    existingListing?.isDir === true
  ) {
    const base = normalizedBaseName(file);
    if (existingListing.names.has(base)) {
      const canonical = normalizedJoinChild(existingCanonicalParent, base);
      recordCanonicalPath(round, file, canonical, false);
      return canonical;
    }
  }
  // Avoid expensive readdirSync on large lightly-queried directories;
  // amortize parent canonicalization + readdirSync once enough siblings are queried.
  const hits = round.parentHits.get(parent) ?? 0;
  const nativeLookups =
    (round.siblingCounts?.get(parent) ?? 0) >= PARENT_AMORTIZE_THRESHOLD
      ? 1
      : PARENT_AMORTIZE_THRESHOLD;
  if (hits < nativeLookups) {
    round.parentHits.set(parent, hits + 1);
    const canonical = normalizeAbsolutePath(realpathSync.native(file));
    recordCanonicalPath(round, file, canonical, false);
    return canonical;
  }
  const names = parentNames(parent, round);
  const base = normalizedBaseName(file);
  if (!names?.has(base)) {
    const canonical = normalizeAbsolutePath(realpathSync.native(file));
    recordCanonicalPath(round, file, canonical, false);
    return canonical;
  }
  let canonicalParent = round.parents.get(parent) ?? round.paths.get(parent);
  if (canonicalParent === undefined) {
    canonicalParent = normalizeAbsolutePath(realpathSync.native(parent));
    recordCanonicalPath(round, parent, canonicalParent, false);
  }
  const canonical = normalizedJoinChild(canonicalParent, base);
  recordCanonicalPath(round, file, canonical, false);
  return canonical;
}

export interface CanonicalProjectedPathCache {
  readonly existing: Map<string, string>;
  readonly absent: Set<string>;
  readonly parentEntries?: Map<string, ReadonlyMap<string, boolean> | null>;
  readonly parentHits?: Map<string, number>;
  readonly parentLowerNames?: Map<string, ReadonlySet<string> | null>;
}

export function createCanonicalProjectedPathCache(): CanonicalProjectedPathCache {
  return {
    existing: new Map(),
    absent: new Set(),
    parentEntries: new Map(),
    parentHits: new Map(),
    parentLowerNames: new Map(),
  };
}

function recordProjectedParentEntries(
  parent: string,
  dirents: readonly Dirent[],
  cache: CanonicalProjectedPathCache,
): ReadonlyMap<string, boolean> {
  const entries = buildProjectedParentEntryMap(dirents);
  cache.parentEntries?.set(parent, entries);
  if (cache.parentLowerNames !== undefined) {
    const lowerNames = new Set<string>();
    for (const dirent of dirents) {
      // A native Unicode fold can match an ASCII spelling, e.g. Straße/strasse.
      if (!isAsciiName(dirent.name)) {
        cache.parentLowerNames.set(parent, null);
        return entries;
      }
      lowerNames.add(dirent.name.toLowerCase());
    }
    cache.parentLowerNames.set(parent, lowerNames);
  }
  return entries;
}

function readProjectedParentEntries(
  parent: string,
  cache: CanonicalProjectedPathCache,
): ReadonlyMap<string, boolean> | null | undefined {
  const parentEntries = cache.parentEntries;
  if (parentEntries === undefined) return undefined;
  const cached = parentEntries.get(parent);
  if (cached !== undefined) return cached;
  const round = physicalRounds.getStore();
  if (round !== undefined) {
    const existing = round.listings.get(parent);
    if (existing !== undefined) {
      if (existing === null || !existing.isDir) {
        parentEntries.set(parent, null);
        cache.parentLowerNames?.set(parent, null);
        return null;
      }
      if (existing.dirents !== undefined) {
        return recordProjectedParentEntries(parent, existing.dirents, cache);
      }
    }
  }
  const hits = (cache.parentHits?.get(parent) ?? 0) + 1;
  cache.parentHits?.set(parent, hits);
  if (hits < PROJECTED_PARENT_AMORTIZE_THRESHOLD) return undefined;
  if (round !== undefined) {
    const listing = readListing(parent, round);
    if (listing === null || !listing.isDir) {
      parentEntries.set(parent, null);
      cache.parentLowerNames?.set(parent, null);
      return null;
    }
    if (listing.dirents !== undefined) {
      return recordProjectedParentEntries(parent, listing.dirents, cache);
    }
  }
  try {
    const dirents = readdirSync(parent, { withFileTypes: true });
    return recordProjectedParentEntries(parent, dirents, cache);
  } catch {
    parentEntries.set(parent, null);
    cache.parentLowerNames?.set(parent, null);
    return null;
  }
}

function buildProjectedParentEntryMap(
  dirents: readonly Dirent[],
): Map<string, boolean> {
  const entries = new Map<string, boolean>();
  for (const dirent of dirents) {
    entries.set(
      dirent.name,
      dirent.isSymbolicLink() || !isKnownDirentType(dirent),
    );
  }
  return entries;
}

function joinProjectedSuffix(base: string, suffix: readonly string[]): string {
  if (suffix.length === 0) return base;
  const first = suffix.at(-1)!;
  if (base === '/' && /^[A-Za-z]:$/u.test(first)) {
    let result = `${first}/`;
    for (let index = suffix.length - 2; index >= 0; index -= 1) {
      result =
        index === suffix.length - 2
          ? `${result}${suffix[index]!}`
          : `${result}/${suffix[index]!}`;
    }
    return result;
  }
  let result = base;
  for (let index = suffix.length - 1; index >= 0; index -= 1) {
    result = normalizedJoinChild(result, suffix[index]!);
  }
  return result;
}

function lstatIfPresentSync(targetPath: string): Stats | undefined {
  try {
    return lstatSync(targetPath, { throwIfNoEntry: false });
  } catch (error) {
    if (isMissingDirectoryError(error)) return undefined;
    throw error;
  }
}

function recordProjectedCanonicalPrefix(
  existing: Map<string, string>,
  cursor: string,
  canonical: string,
  isLink: boolean,
): void {
  existing.set(cursor, canonical);
  if (isLink) return;
  if (canonical === cursor) {
    let ancestor = normalizedParentDirectory(cursor);
    while (ancestor !== cursor) {
      if (existing.has(ancestor)) break;
      existing.set(ancestor, ancestor);
      const next = normalizedParentDirectory(ancestor);
      if (next === ancestor) break;
      ancestor = next;
    }
    return;
  }
  const parent = normalizedParentDirectory(cursor);
  if (parent !== cursor && !existing.has(parent)) {
    existing.set(parent, normalizedParentDirectory(canonical));
  }
}

export function canonicalProjectedPathSync(
  targetPath: string,
  cache?: CanonicalProjectedPathCache,
): string {
  return projectNormalizedPathSync(normalizeAbsolutePath(targetPath), cache);
}

export function projectNormalizedPathSync(
  normalizedTarget: string,
  cache?: CanonicalProjectedPathCache,
): string {
  const suffix: string[] = [];
  let cursor = normalizedTarget;
  for (;;) {
    if (cache !== undefined) {
      const cached = cache.existing.get(cursor);
      if (cached !== undefined) {
        return joinProjectedSuffix(cached, suffix);
      }
      if (cache.absent.has(cursor)) {
        const parent = normalizedParentDirectory(cursor);
        if (parent === cursor) return normalizedTarget;
        suffix.push(normalizedBaseName(cursor));
        cursor = parent;
        continue;
      }
      // A directory already proven absent in this cache cannot contain an
      // existing child; skip the syscall and continue walking up.
      const parent = normalizedParentDirectory(cursor);
      if (parent !== cursor && cache.absent.has(parent)) {
        cache.absent.add(cursor);
        suffix.push(normalizedBaseName(cursor));
        cursor = parent;
        continue;
      }
      // Reuse a POSIX listing for exact non-link entries and unambiguous
      // ASCII misses. Links and ambiguous spellings require native lookups.
      if (
        parent !== cursor &&
        cache.parentEntries !== undefined &&
        process.platform !== 'win32'
      ) {
        const canonicalParent = cache.existing.get(parent);
        if (canonicalParent !== undefined) {
          const entries = readProjectedParentEntries(parent, cache);
          if (entries !== undefined && entries !== null) {
            const base = normalizedBaseName(cursor);
            if (entries.get(base) === false) {
              const canonical = normalizedJoinChild(canonicalParent, base);
              cache.existing.set(cursor, canonical);
              return joinProjectedSuffix(canonical, suffix);
            }
            if (
              !entries.has(base) &&
              isAsciiName(base) &&
              cache.parentLowerNames?.get(parent)?.has(base.toLowerCase()) ===
                false
            ) {
              cache.absent.add(cursor);
              suffix.push(base);
              cursor = parent;
              continue;
            }
          }
        }
      }
    }
    const stats = lstatIfPresentSync(cursor);
    if (stats !== undefined) {
      try {
        const canonical = normalizeAbsolutePath(realpathSync.native(cursor));
        if (cache !== undefined) {
          recordProjectedCanonicalPrefix(
            cache.existing,
            cursor,
            canonical,
            stats.isSymbolicLink(),
          );
        }
        return joinProjectedSuffix(canonical, suffix);
      } catch (error) {
        if (!isMissingDirectoryError(error)) throw error;
      }
    } else if (cache !== undefined) {
      cache.absent.add(cursor);
    }
    const parent = normalizedParentDirectory(cursor);
    if (parent === cursor) return normalizedTarget;
    suffix.push(normalizedBaseName(cursor));
    cursor = parent;
  }
}

/**
Membership and canonical binding do not assert content freshness.
*/
export function readPhysicalFileBinding(
  file: string,
):
  | Pick<
      Extract<PhysicalFileIdentity, { state: 'verified' }>,
      'state' | 'canonicalPath' | 'canonicalId'
    >
  | Extract<PhysicalFileIdentity, { state: 'unavailable' }> {
  const identity = readPhysicalFileIdentity(file);
  return identity.state === 'unavailable'
    ? identity
    : {
        state: identity.state,
        canonicalPath: identity.canonicalPath,
        canonicalId: identity.canonicalId,
      };
}

/**
Replayable physical identity; no analysis epoch or owner is manufactured.
*/
export function readPhysicalFileIdentity(file: string): PhysicalFileIdentity {
  const identities = physicalRounds.getStore()?.identities;
  const previous = identities?.get(file);
  if (previous !== undefined) return { ...previous };
  const current = observePhysicalFileIdentity(file);
  identities?.set(file, current);
  return { ...current };
}

function observePhysicalFileIdentity(file: string): PhysicalFileIdentity {
  try {
    const linkStat = readReplayLstat(file);
    if (linkStat === undefined)
      return { state: 'unavailable', reason: 'ENOENT' };
    const isLink = linkStat.isSymbolicLink();
    const canonicalPath = resolvePhysicalPath(file, isLink);
    const stat = isLink ? readReplayStat(canonicalPath) : linkStat;
    if (stat === undefined) return { state: 'unavailable', reason: 'ENOENT' };
    if (!isVerifiedFile(stat))
      return { state: 'unavailable', reason: 'unverified-file-identity' };
    return {
      state: 'verified',
      canonicalPath,
      canonicalId: `${stat.dev}:${stat.ino}`,
      size: String(stat.size),
      mtime: String(stat.mtimeNs),
      ctime: String(stat.ctimeNs),
    };
  } catch (error) {
    return { state: 'unavailable', reason: identityFailure(error) };
  }
}

function isVerifiedFile(stat: { isFile(): boolean; ino: bigint }): boolean {
  return stat.isFile() && stat.ino !== 0n;
}

function identityFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'file-identity-unavailable';
  return 'code' in error ? String(error.code) : 'file-identity-unavailable';
}
