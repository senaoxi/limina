import { compareCodeUnits } from '#utils/collections';
import { workflowMode } from '#utils/workflow-mode';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'pathe';
import { performAtomicJsonWrite } from '../../check-reporting/atomic-write-operation';
import {
  assertArtifactScope,
  type BuildArtifactScope,
  getMaterializationLedgerRelativePath,
  materializationMarkerRelativePath,
  toOwnedArtifactRelativePath,
} from '../../domain/artifacts/build-scope';
import {
  assertArtifactPathOperationSafe,
  assertArtifactPlanPathsOperationSafe,
  type LiminaArtifactNamespace,
  resolveArtifactNamespaceRelativePath,
} from '../../domain/artifacts/namespace';
import {
  identifier,
  type MaterializationRevision,
} from '../../domain/shared/identifiers';
import { reserveEvidenceBytes } from '../../utils/evidence-budget';
import type { CrossProcessLeaseOwner } from '../../utils/mutation/cross-process-lease';
import {
  isMatchesRecordSchema,
  isNonEmptyString,
  isPositiveInteger,
  isString,
  isStringArray,
} from '../../utils/validation/record-schema';
import { readArtifactBytes } from './artifact-file-bytes';
import {
  ManifestStreamFormatError,
  readCanonicalManifestOwnedPaths,
} from './manifest-stream-binding';
import { isOwnedArtifactLedgerVersion } from './manifest-version';

export {
  getMaterializationLedgerRelativePath,
  materializationLedgerRelativePath,
  materializationMarkerRelativePath,
} from '../../domain/artifacts/build-scope';

export interface MaterializationInProgressMarker {
  version: 1;
  operationId: string;
  owner: CrossProcessLeaseOwner;
  baseRevision: MaterializationRevision;
  desiredRevision: MaterializationRevision;
  ownedPathUniverse: readonly string[];
  targetOwnedPaths: readonly string[];
}

export interface MaterializationStateSnapshot {
  ownedPaths: string[];
  revision: MaterializationRevision;
}

export class MaterializationRecoveryRequired extends Error {
  override readonly name = 'MaterializationRecoveryRequired';
}

export class CorruptMaterializationStateError extends Error {
  override readonly name = 'CorruptMaterializationStateError';
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function getMaterializationMarkerPath(
  namespace: LiminaArtifactNamespace,
  scope?: BuildArtifactScope,
): string {
  assertArtifactScope(scope, namespace);
  return resolveArtifactNamespaceRelativePath(
    namespace,
    scope === undefined
      ? materializationMarkerRelativePath
      : `${scope.directory}/${materializationMarkerRelativePath}`,
  );
}

function isLeaseOwner(value: unknown): value is CrossProcessLeaseOwner {
  return isMatchesRecordSchema(value, {
    hostname: isString,
    pid: isPositiveInteger,
    startedAt: isString,
    token: isNonEmptyString,
  });
}

function isMarker(value: unknown): value is MaterializationInProgressMarker {
  return isMatchesRecordSchema(value, {
    baseRevision: isNonEmptyString,
    desiredRevision: isNonEmptyString,
    operationId: isNonEmptyString,
    ownedPathUniverse: isStringArray,
    owner: isLeaseOwner,
    targetOwnedPaths: isStringArray,
    version: (version) => version === 1,
  });
}

function missingFileOrThrow(error: unknown): null {
  if (hasCode(error, 'ENOENT')) return null;
  throw error;
}

async function readOptionalText(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    return missingFileOrThrow(error);
  }
}

function readBudgetedText(
  filePath: string,
  reservation: ReturnType<typeof reserveEvidenceBytes>,
): string | null {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let text = '';
  try {
    for (const chunk of readArtifactBytes(filePath)) {
      reservation.resize((text.length + chunk.byteLength) * 16);
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    return missingFileOrThrow(error);
  }
}

async function readParsedOptional<T>(
  filePath: string,
  parse: (text: string) => T,
): Promise<T | null> {
  if (workflowMode() !== 'active') {
    const text = await readOptionalText(filePath);
    return text === null ? null : parse(text);
  }
  const reservation = reserveEvidenceBytes('decode', 0);
  try {
    const text = readBudgetedText(filePath, reservation);
    return text === null ? null : parse(text);
  } finally {
    reservation.release();
  }
}

function resolveOwnedPath(
  namespace: LiminaArtifactNamespace,
  relativePath: string,
  scope?: BuildArtifactScope,
): string {
  const absolutePath = resolveArtifactNamespaceRelativePath(
    namespace,
    relativePath,
    'strict',
  );
  toOwnedArtifactRelativePath(namespace, absolutePath, scope);
  return absolutePath;
}

function assertMarkerPaths(
  namespace: LiminaArtifactNamespace,
  marker: MaterializationInProgressMarker,
  scope?: BuildArtifactScope,
): void {
  const paths = [...marker.ownedPathUniverse, ...marker.targetOwnedPaths];
  for (const relativePath of paths) {
    resolveOwnedPath(namespace, relativePath, scope);
  }
}

function parseMarker(
  namespace: LiminaArtifactNamespace,
  text: string,
  scope?: BuildArtifactScope,
): MaterializationInProgressMarker {
  const value: unknown = JSON.parse(text);
  if (!isMarker(value)) throw new Error('invalid marker shape');
  assertMarkerPaths(namespace, value, scope);
  return value;
}

function corruptMarker(error: unknown): CorruptMaterializationStateError {
  return new CorruptMaterializationStateError(
    `Generated-artifact recovery marker is corrupt: ${String(error)}`,
  );
}

export async function readMaterializationMarker(
  namespace: LiminaArtifactNamespace,
  scope?: BuildArtifactScope,
): Promise<MaterializationInProgressMarker | null> {
  const markerPath = getMaterializationMarkerPath(namespace, scope);
  if (scope !== undefined) {
    await assertArtifactPathOperationSafe(namespace, markerPath, {
      targetKind: 'file',
    });
  }
  return readParsedOptional(markerPath, (text) => {
    try {
      return parseMarker(namespace, text, scope);
    } catch (error) {
      throw corruptMarker(error);
    }
  });
}

export async function writeMaterializationMarker(options: {
  marker: MaterializationInProgressMarker;
  namespace: LiminaArtifactNamespace;
  scope?: BuildArtifactScope;
}): Promise<void> {
  assertMarkerPaths(options.namespace, options.marker, options.scope);
  await performAtomicJsonWrite({
    namespace: options.namespace,
    options: {},
    targetPath: getMaterializationMarkerPath(options.namespace, options.scope),
    value: options.marker,
  });
}

export async function removeMaterializationMarker(
  namespace: LiminaArtifactNamespace,
  scope?: BuildArtifactScope,
): Promise<void> {
  const markerPath = getMaterializationMarkerPath(namespace, scope);
  await assertArtifactPathOperationSafe(namespace, markerPath, {
    targetKind: 'file',
  });
  await rm(markerPath, { force: false });
}

function isManifest(value: unknown): value is {
  generatedBy: 'limina';
  ownedArtifacts: string[];
  version: number;
} {
  return isMatchesRecordSchema(value, {
    generatedBy: (generatedBy) => generatedBy === 'limina',
    ownedArtifacts: isStringArray,
    version: isOwnedArtifactLedgerVersion,
  });
}

function parseManifest(text: string): string[] {
  const value: unknown = JSON.parse(text);
  if (!isManifest(value)) throw new Error('invalid manifest shape');
  return [...new Set(value.ownedArtifacts)].sort(compareCodeUnits);
}

function corruptManifest(error: unknown): CorruptMaterializationStateError {
  return new CorruptMaterializationStateError(
    `Generated-artifact manifest is corrupt: ${String(error)}`,
  );
}

async function readManifestOwnedPaths(
  namespace: LiminaArtifactNamespace,
  scope?: BuildArtifactScope,
): Promise<string[]> {
  const read = (filePath: string) =>
    readParsedOptional(filePath, (text) => {
      try {
        return parseManifest(text);
      } catch (error) {
        throw corruptManifest(error);
      }
    });
  const ledgerPath = resolveArtifactNamespaceRelativePath(
    namespace,
    getMaterializationLedgerRelativePath(scope),
  );
  // Only the workspace owner can inherit pre-ledger manifest ownership.
  if (scope !== undefined) {
    await assertArtifactPathOperationSafe(namespace, ledgerPath, {
      targetKind: 'file',
    });
    return (await read(ledgerPath)) ?? [];
  }
  const ledger = await read(ledgerPath);
  if (ledger !== null) return ledger;
  const incumbent = path.join(namespace.rootDir, 'manifest.json');
  if (workflowMode() === 'active') {
    try {
      const ownedPaths = readCanonicalManifestOwnedPaths(
        readArtifactBytes(incumbent),
      );
      if (ownedPaths !== undefined) return ownedPaths.sort(compareCodeUnits);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return [];
      if (
        error instanceof ManifestStreamFormatError ||
        error instanceof SyntaxError ||
        hasCode(error, 'ERR_ENCODING_INVALID_ENCODED_DATA')
      )
        throw corruptManifest(error);
      throw error;
    }
  }
  return (await read(incumbent)) ?? [];
}

function* readRevisionBytes(file: string): Generator<string | Uint8Array> {
  try {
    yield* readArtifactBytes(file);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    yield 'missing';
  }
}

interface CachedMaterializationRevision {
  readonly ownedPaths: readonly string[];
  readonly stamps: readonly string[];
  readonly revision: MaterializationRevision;
}

const MAX_REVISION_CACHE_ENTRIES = 8;
const MAX_INLINE_REVISION_FILE_BYTES = 256 * 1024;
const MAX_CONCURRENT_REVISION_READS = 16;
const revisionCache = new Map<string, CachedMaterializationRevision>();

interface RevisionFileProbe {
  readonly stamp: string | undefined;
  readonly byteLength: number | undefined;
}

function probeArtifactRevisionFile(absolutePath: string): RevisionFileProbe {
  try {
    const stat = lstatSync(absolutePath, { bigint: true });
    if (!stat.isFile()) return { stamp: undefined, byteLength: undefined };
    const byteLength =
      stat.size <= BigInt(MAX_INLINE_REVISION_FILE_BYTES)
        ? Number(stat.size)
        : undefined;
    const stamp =
      stat.ino === 0n || stat.ctimeNs <= 0n || stat.ctimeNs % 1_000_000n === 0n
        ? undefined
        : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    return { stamp, byteLength };
  } catch (error) {
    return hasCode(error, 'ENOENT')
      ? { stamp: 'missing', byteLength: -1 }
      : { stamp: undefined, byteLength: undefined };
  }
}

function artifactRevisionStamp(absolutePath: string): string | undefined {
  return probeArtifactRevisionFile(absolutePath).stamp;
}

export function captureRevisionStampsAndSizes(
  absolutePaths: readonly string[],
): {
  readonly stamps: string[] | undefined;
  readonly byteLengths: (number | undefined)[];
} {
  const stamps: string[] = [];
  const byteLengths: (number | undefined)[] = [];
  let areAllStamped = true;
  for (const absolutePath of absolutePaths) {
    const probe = probeArtifactRevisionFile(absolutePath);
    byteLengths.push(probe.byteLength);
    if (probe.stamp === undefined) {
      areAllStamped = false;
    } else if (areAllStamped) {
      stamps.push(probe.stamp);
    }
  }
  return { stamps: areAllStamped ? stamps : undefined, byteLengths };
}

function hasMatchingRevisionCache(
  cached: CachedMaterializationRevision,
  ownedPaths: readonly string[],
  absolutePaths: readonly string[],
): boolean {
  if (cached.ownedPaths.length !== ownedPaths.length) return false;
  for (const [index, ownedPath] of ownedPaths.entries()) {
    if (cached.ownedPaths[index] !== ownedPath) return false;
  }
  for (const [index, absolutePath] of absolutePaths.entries()) {
    if (artifactRevisionStamp(absolutePath) !== cached.stamps[index])
      return false;
  }
  return true;
}

export function hasUnchangedStamps(
  absolutePaths: readonly string[],
  beforeStamps: readonly string[],
): boolean {
  for (const [index, absolutePath] of absolutePaths.entries()) {
    if (artifactRevisionStamp(absolutePath) !== beforeStamps[index])
      return false;
  }
  return true;
}

function storeRevisionCache(
  key: string,
  entry: CachedMaterializationRevision,
): void {
  if (revisionCache.has(key)) revisionCache.delete(key);
  else if (revisionCache.size >= MAX_REVISION_CACHE_ENTRIES) {
    const oldest = revisionCache.keys().next().value;
    if (oldest !== undefined) revisionCache.delete(oldest);
  }
  revisionCache.set(key, entry);
}

export function recordVerifiedMaterializationRevision(
  namespace: LiminaArtifactNamespace,
  ownedPaths: readonly string[],
  absolutePaths: readonly string[],
  beforeStamps: readonly string[] | undefined,
  revision: MaterializationRevision,
  scope?: BuildArtifactScope,
): readonly string[] | undefined {
  if (
    beforeStamps !== undefined &&
    hasUnchangedStamps(absolutePaths, beforeStamps)
  ) {
    storeRevisionCache(revisionCacheKey(namespace, scope), {
      ownedPaths: [...ownedPaths],
      stamps: [...beforeStamps],
      revision,
    });
    return beforeStamps;
  }
  return undefined;
}

function revisionCacheKey(
  namespace: LiminaArtifactNamespace,
  scope?: BuildArtifactScope,
): string {
  return scope === undefined
    ? namespace.rootDir
    : path.join(namespace.rootDir, scope.directory);
}

type SmallRevisionReadOutcome =
  | { readonly ok: true; readonly content: Buffer | null }
  | { readonly ok: false; readonly error: unknown };

async function readSmallRevisionFile(
  absolutePath: string,
  shouldAllowMissing: boolean,
): Promise<SmallRevisionReadOutcome> {
  try {
    return { ok: true, content: await readFile(absolutePath) };
  } catch (error) {
    return shouldAllowMissing && hasCode(error, 'ENOENT')
      ? { ok: true, content: null }
      : { ok: false, error };
  }
}

export async function createMaterializationRevisionFromFiles(
  entries: readonly {
    readonly path: string;
    readonly absolutePath: string;
    readonly byteLength?: number;
  }[],
  options: { readonly shouldAllowMissing: boolean },
): Promise<MaterializationRevision> {
  const ordered = [...entries].sort((left, right) =>
    compareCodeUnits(left.path, right.path),
  );
  const hash = createHash('sha256');
  const windowSize = Math.min(MAX_CONCURRENT_REVISION_READS, ordered.length);
  const prefetched = Array.from<Promise<SmallRevisionReadOutcome> | undefined>({
    length: windowSize,
  });
  const startPrefetch = (index: number): void => {
    const entry = ordered[index];
    if (entry === undefined) return;
    const slot = index % windowSize;
    prefetched[slot] =
      entry.byteLength !== undefined && entry.byteLength >= 0
        ? readSmallRevisionFile(entry.absolutePath, options.shouldAllowMissing)
        : undefined;
  };
  for (let index = 0; index < windowSize; index += 1) {
    startPrefetch(index);
  }
  for (let index = 0; index < ordered.length; index += 1) {
    const entry = ordered[index]!;
    const slot = index % windowSize;
    const pending = prefetched[slot];
    prefetched[slot] = undefined;
    if (index + windowSize < ordered.length) {
      startPrefetch(index + windowSize);
    }
    hash.update(entry.path);
    hash.update('\0');
    if (pending !== undefined) {
      const outcome = await pending;
      if (!outcome.ok) throw outcome.error;
      if (outcome.content === null) {
        hash.update('missing');
      } else {
        hash.update(outcome.content);
      }
    } else if (options.shouldAllowMissing && entry.byteLength === -1) {
      // Re-verify on disk in case the file appeared between lstat and hash.
      for (const chunk of readRevisionBytes(entry.absolutePath)) {
        hash.update(chunk);
      }
    } else {
      const chunks = options.shouldAllowMissing
        ? readRevisionBytes(entry.absolutePath)
        : readArtifactBytes(entry.absolutePath);
      for (const chunk of chunks) {
        hash.update(chunk);
      }
    }
    hash.update('\0');
  }
  return identifier<'MaterializationRevision'>(hash.digest('hex'));
}

export async function readMaterializationStateSnapshot(
  namespace: LiminaArtifactNamespace,
  scope?: BuildArtifactScope,
): Promise<MaterializationStateSnapshot> {
  assertArtifactScope(scope, namespace);
  const ownedPaths = await readManifestOwnedPaths(namespace, scope);
  const absolutePaths = ownedPaths.map((relativePath) =>
    resolveOwnedPath(namespace, relativePath, scope),
  );
  if (scope !== undefined) {
    await assertArtifactPlanPathsOperationSafe(namespace, absolutePaths);
  }
  const cached = revisionCache.get(revisionCacheKey(namespace, scope));
  if (
    cached !== undefined &&
    hasMatchingRevisionCache(cached, ownedPaths, absolutePaths)
  ) {
    return {
      ownedPaths,
      revision: cached.revision,
    };
  }
  const { stamps: beforeStamps, byteLengths } =
    captureRevisionStampsAndSizes(absolutePaths);
  const revision = await createMaterializationRevisionFromFiles(
    ownedPaths.map((relativePath, index) => ({
      path: relativePath,
      absolutePath: absolutePaths[index]!,
      byteLength: byteLengths[index],
    })),
    { shouldAllowMissing: true },
  );
  recordVerifiedMaterializationRevision(
    namespace,
    ownedPaths,
    absolutePaths,
    beforeStamps,
    revision,
    scope,
  );
  return {
    ownedPaths,
    revision,
  };
}

export function createMaterializationMarker(options: {
  baseRevision: MaterializationRevision;
  desiredRevision: MaterializationRevision;
  oldMarker: MaterializationInProgressMarker | null;
  owner: CrossProcessLeaseOwner;
  planBaseOwnedPaths: readonly string[];
  planDeletePaths: readonly string[];
  currentOwnedPaths: readonly string[];
  targetOwnedPaths: readonly string[];
}): MaterializationInProgressMarker {
  const oldOwnedPaths =
    options.oldMarker === null
      ? []
      : [
          ...options.oldMarker.ownedPathUniverse,
          ...options.oldMarker.targetOwnedPaths,
        ];
  return {
    version: 1,
    operationId: randomUUID(),
    owner: {
      ...options.owner,
      hostname: hostname(),
      pid: process.pid,
    },
    baseRevision: options.baseRevision,
    desiredRevision: options.desiredRevision,
    ownedPathUniverse: [
      ...new Set([
        ...options.currentOwnedPaths,
        ...oldOwnedPaths,
        ...options.planBaseOwnedPaths,
        ...options.planDeletePaths,
        ...options.targetOwnedPaths,
      ]),
    ].sort(compareCodeUnits),
    targetOwnedPaths: [...new Set(options.targetOwnedPaths)].sort(
      compareCodeUnits,
    ),
  };
}
