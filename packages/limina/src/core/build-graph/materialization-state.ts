import { compareCodeUnits } from '#utils/collections';
import { workflowMode } from '#utils/workflow-mode';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'pathe';
import { performAtomicJsonWrite } from '../../check-reporting/atomic-write-operation';
import {
  type LiminaArtifactNamespace,
  resolveArtifactNamespaceRelativePath,
} from '../../domain/artifacts/namespace';
import { createMaterializationRevision } from '../../domain/artifacts/plan';
import type { MaterializationRevision } from '../../domain/shared/identifiers';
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

export const materializationMarkerRelativePath: string = path.join(
  '.state',
  'generated-artifacts',
  'in-progress.json',
);
export const materializationLedgerRelativePath: string = path.join(
  '.state',
  'generated-artifacts',
  'manifest.json',
);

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
): string {
  return path.join(namespace.rootDir, materializationMarkerRelativePath);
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

function assertMarkerPaths(
  namespace: LiminaArtifactNamespace,
  marker: MaterializationInProgressMarker,
): void {
  const paths = [...marker.ownedPathUniverse, ...marker.targetOwnedPaths];
  for (const relativePath of paths) {
    resolveArtifactNamespaceRelativePath(namespace, relativePath);
  }
}

function parseMarker(
  namespace: LiminaArtifactNamespace,
  text: string,
): MaterializationInProgressMarker {
  const value: unknown = JSON.parse(text);
  if (!isMarker(value)) throw new Error('invalid marker shape');
  assertMarkerPaths(namespace, value);
  return value;
}

function corruptMarker(error: unknown): CorruptMaterializationStateError {
  return new CorruptMaterializationStateError(
    `Generated-artifact recovery marker is corrupt: ${String(error)}`,
  );
}

export async function readMaterializationMarker(
  namespace: LiminaArtifactNamespace,
): Promise<MaterializationInProgressMarker | null> {
  const markerPath = getMaterializationMarkerPath(namespace);
  return readParsedOptional(markerPath, (text) => {
    try {
      return parseMarker(namespace, text);
    } catch (error) {
      throw corruptMarker(error);
    }
  });
}

export async function writeMaterializationMarker(options: {
  marker: MaterializationInProgressMarker;
  namespace: LiminaArtifactNamespace;
}): Promise<void> {
  await performAtomicJsonWrite({
    namespace: options.namespace,
    options: {},
    targetPath: getMaterializationMarkerPath(options.namespace),
    value: options.marker,
  });
}

export async function removeMaterializationMarker(
  namespace: LiminaArtifactNamespace,
): Promise<void> {
  await rm(getMaterializationMarkerPath(namespace), { force: false });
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
): Promise<string[]> {
  const read = (filePath: string) =>
    readParsedOptional(filePath, (text) => {
      try {
        return parseManifest(text);
      } catch (error) {
        throw corruptManifest(error);
      }
    });
  const ledger = await read(
    path.join(namespace.rootDir, materializationLedgerRelativePath),
  );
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

async function readRevisionEntry(options: {
  namespace: LiminaArtifactNamespace;
  relativePath: string;
}) {
  const absolutePath = resolveArtifactNamespaceRelativePath(
    options.namespace,
    options.relativePath,
  );
  try {
    return {
      content: await readFile(absolutePath),
      path: options.relativePath,
    };
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return { content: null, path: options.relativePath };
    }
    throw error;
  }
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
const revisionCache = new Map<string, CachedMaterializationRevision>();

function artifactRevisionStamp(absolutePath: string): string | undefined {
  try {
    const stat = lstatSync(absolutePath, { bigint: true });
    return !stat.isFile() ||
      stat.ino === 0n ||
      stat.ctimeNs <= 0n ||
      stat.ctimeNs % 1_000_000n === 0n
      ? undefined
      : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    return hasCode(error, 'ENOENT') ? 'missing' : undefined;
  }
}

function captureRevisionStamps(
  absolutePaths: readonly string[],
): string[] | undefined {
  const stamps: string[] = [];
  for (const absolutePath of absolutePaths) {
    const stamp = artifactRevisionStamp(absolutePath);
    if (stamp === undefined) return undefined;
    stamps.push(stamp);
  }
  return stamps;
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

function hasUnchangedStamps(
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

export async function readMaterializationStateSnapshot(
  namespace: LiminaArtifactNamespace,
): Promise<MaterializationStateSnapshot> {
  const ownedPaths = await readManifestOwnedPaths(namespace);
  const absolutePaths = ownedPaths.map((relativePath) =>
    resolveArtifactNamespaceRelativePath(namespace, relativePath),
  );
  const cached = revisionCache.get(namespace.rootDir);
  if (
    cached !== undefined &&
    hasMatchingRevisionCache(cached, ownedPaths, absolutePaths)
  ) {
    return {
      ownedPaths,
      revision: cached.revision,
    };
  }
  const beforeStamps = captureRevisionStamps(absolutePaths);
  const entries =
    workflowMode() === 'active'
      ? ownedPaths.map((relativePath, index) => ({
          content: {
            chunks: () => readRevisionBytes(absolutePaths[index]!),
          },
          path: relativePath,
        }))
      : await Promise.all(
          ownedPaths.map((relativePath) =>
            readRevisionEntry({ namespace, relativePath }),
          ),
        );
  const revision = createMaterializationRevision(entries);
  if (
    beforeStamps !== undefined &&
    hasUnchangedStamps(absolutePaths, beforeStamps)
  ) {
    storeRevisionCache(namespace.rootDir, {
      ownedPaths: [...ownedPaths],
      stamps: beforeStamps,
      revision,
    });
  }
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
