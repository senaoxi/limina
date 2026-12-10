import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { readPhysicalFileBinding } from '#utils/physical-file-identity';
import { createHash } from 'node:crypto';
import type ts from 'typescript';
import type { NativeFileIdentity } from '../../domain/analysis/native-coverage';
import { isPublishedNativeData } from '../../domain/analysis/native-evidence-freeze';
import { observePathRead } from '../analysis-cache/physical-probe';
import {
  isDecodedRecord,
  isRecordTableData,
} from '../analysis-cache/record-table';

const fingerprints = new WeakMap<object, string>();

function isImmutableFingerprintData(value: unknown): value is object {
  return (
    isPublishedNativeData(value) ||
    isRecordTableData(value) ||
    (isDecodedRecord(value) &&
      !(value instanceof Map) &&
      !(value instanceof Set))
  );
}

interface FingerprintRecordScope {
  readonly digests: WeakMap<object, string>;
  readonly canonical: WeakMap<object, unknown>;
}

const recordScopes: FingerprintRecordScope[] = [];

export function withNativeFingerprintRecords<T>(collect: () => T): T {
  if (recordScopes.length > 0) return collect();
  recordScopes.push({ digests: new WeakMap(), canonical: new WeakMap() });
  try {
    return collect();
  } finally {
    recordScopes.pop();
  }
}

function isFlatPrimitiveArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (
      item !== null &&
      typeof item !== 'string' &&
      typeof item !== 'number' &&
      typeof item !== 'boolean'
    )
      return false;
  }
  return true;
}

export function nativeFingerprint(value: unknown): string {
  if (typeof value === 'string') return analysisHash(value);
  if (isFlatPrimitiveArray(value)) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
  }
  // Schema decoding may change object insertion order; ordered roots/references
  // still retain array order. A proof identity must survive a JSON round trip.
  const isImmutable = isImmutableFingerprintData(value);
  const previous = isImmutable ? fingerprints.get(value) : undefined;
  if (previous !== undefined) return previous;
  const scope = recordScopes.at(-1);
  const isObject = value !== null && typeof value === 'object';
  if (scope !== undefined && isObject && Object.isFrozen(value)) {
    const scoped = scope.digests.get(value);
    if (scoped !== undefined) return scoped;
  }
  const canonical = canonicalizeForJson(value, scope?.canonical);
  const fingerprint = createHash('sha256')
    .update(
      canonical.isCanonical
        ? JSON.stringify(canonical.value)
        : JSON.stringify(value, canonicalFields),
    )
    .digest('hex');
  if (isImmutable) fingerprints.set(value, fingerprint);
  else if (scope !== undefined && isObject && canonical.isDeepFrozen)
    scope.digests.set(value, fingerprint);
  return fingerprint;
}

const sourceVersions = new WeakMap<
  ts.SourceFile,
  { text: string; version: string }
>();

// Callback resolution, syntax capture and inventory inspect the same Program source.
export function nativeSourceTextVersion(
  text: string,
  source?: ts.SourceFile,
): string {
  if (source === undefined || source.text !== text) return analysisHash(text);
  const cached = sourceVersions.get(source);
  if (cached?.text === text) return cached.version;
  const version = analysisHash(text);
  sourceVersions.set(source, { text, version });
  return version;
}

function hasSortedKeys(keys: readonly string[]): boolean {
  for (let index = 1; index < keys.length; index += 1) {
    if (keys[index - 1]! > keys[index]!) return false;
  }
  return true;
}

function canonicalFields(_key: string, value: unknown): unknown {
  if (!isRecord(value)) return value;
  const keys = Object.keys(value);
  if (keys.length <= 1 || hasSortedKeys(keys)) return value;
  keys.sort(compareCodeUnits);
  const ordered: Record<string, unknown> = {};
  for (const key of keys) ordered[key] = value[key];
  return ordered;
}

interface CanonicalPrepareResult {
  readonly isCanonical: boolean;
  readonly isDeepFrozen: boolean;
  readonly value: unknown;
}

const PRIMITIVE_RESULT = (value: unknown): CanonicalPrepareResult => ({
  isCanonical: true,
  isDeepFrozen: true,
  value,
});

function canonicalizeArray(
  items: readonly unknown[],
  cache: WeakMap<object, unknown> | undefined,
): CanonicalPrepareResult {
  const length = items.length;
  let isDeepFrozen = Object.isFrozen(items);
  let copy: unknown[] | undefined;
  for (let index = 0; index < length; index += 1) {
    const item = items[index];
    if (item === null || typeof item !== 'object') {
      if (copy !== undefined) copy[index] = item;
      continue;
    }
    const child = canonicalizeForJson(item, cache);
    if (!child.isCanonical) return child;
    if (!child.isDeepFrozen) isDeepFrozen = false;
    if (child.value !== item) {
      copy ??= items.slice();
      copy[index] = child.value;
    } else if (copy !== undefined) {
      copy[index] = item;
    }
  }
  const result = copy ?? items;
  if (cache !== undefined && isDeepFrozen) cache.set(items, result);
  return { isCanonical: true, isDeepFrozen, value: result };
}

function copyRecordPrefix(
  record: Record<string, unknown>,
  keys: readonly string[],
  stopKey: string,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const prior of keys) {
    if (prior === stopKey) break;
    copy[prior] = record[prior];
  }
  return copy;
}

function canonicalizeRecord(
  record: Record<string, unknown>,
  cache: WeakMap<object, unknown> | undefined,
): CanonicalPrepareResult {
  const keys = Object.keys(record);
  const isSorted = keys.length <= 1 || hasSortedKeys(keys);
  if (!isSorted) keys.sort(compareCodeUnits);
  let isDeepFrozen =
    isImmutableFingerprintData(record) || Object.isFrozen(record);
  let copy: Record<string, unknown> | undefined = isSorted ? undefined : {};
  for (const key of keys) {
    const item = record[key];
    if (item === null || typeof item !== 'object') {
      if (copy !== undefined) copy[key] = item;
      continue;
    }
    const child = canonicalizeForJson(item, cache);
    if (!child.isCanonical) return child;
    if (!child.isDeepFrozen) isDeepFrozen = false;
    if (copy === undefined && child.value !== item) {
      copy = copyRecordPrefix(record, keys, key);
    }
    if (copy !== undefined) copy[key] = child.value;
  }
  const result = copy ?? record;
  if (cache !== undefined && isDeepFrozen) cache.set(record, result);
  return { isCanonical: true, isDeepFrozen, value: result };
}

function canonicalizeForJson(
  value: unknown,
  cache: WeakMap<object, unknown> | undefined,
): CanonicalPrepareResult {
  if (value === null || typeof value !== 'object')
    return PRIMITIVE_RESULT(value);
  const object = value as object;
  if (typeof (object as { toJSON?: unknown }).toJSON === 'function')
    return { isCanonical: false, isDeepFrozen: false, value };
  if (cache !== undefined && cache.has(object))
    return {
      isCanonical: true,
      isDeepFrozen: true,
      value: cache.get(object),
    };
  return Array.isArray(object)
    ? canonicalizeArray(object, cache)
    : canonicalizeRecord(object as Record<string, unknown>, cache);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasSameNativeFileBinding(
  previous: NativeFileIdentity,
  current: NativeFileIdentity,
): boolean {
  if (previous.lexicalPath !== current.lexicalPath) return false;
  const prior = previous.physical;
  const actual = current.physical;
  return prior.state === 'verified' && actual.state === 'verified'
    ? prior.evidenceId === actual.evidenceId &&
        prior.canonicalId === actual.canonicalId
    : nativeFingerprint(prior) === nativeFingerprint(actual);
}

/**
 * A lexical path is not proof of physical identity. In particular, a missing
 * output or an unreadable symlink must not acquire membership by its spelling.
 */
export function observeNativeFileIdentity(
  fileName: string,
  inputVersion: string,
): NativeFileIdentity {
  const lexicalPath = normalizeAbsolutePath(fileName);
  const receipt = observePathRead(lexicalPath, 'file-binding', () =>
    readPhysicalFileBinding(lexicalPath),
  );
  return {
    lexicalPath,
    physical:
      receipt.state === 'unavailable'
        ? receipt
        : {
            state: 'verified',
            canonicalId: receipt.canonicalId,
            inputVersion,
            // Membership is a path/inode fact. Content and metadata remain
            // independent replayed inputs, rather than changing the entire
            // configuration universe after an unrelated source body edit.
            evidenceId: nativeFingerprint([
              lexicalPath,
              receipt.canonicalPath,
              receipt.canonicalId,
            ]),
          },
  };
}
