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
const quotedKeyPrefixes = new Map<string, string>();
const MAX_QUOTED_KEY_PREFIXES = 4096;

function quotedKeyPrefix(key: string): string {
  let prefix = quotedKeyPrefixes.get(key);
  if (prefix === undefined) {
    prefix = `${JSON.stringify(key)}:`;
    if (quotedKeyPrefixes.size < MAX_QUOTED_KEY_PREFIXES)
      quotedKeyPrefixes.set(key, prefix);
  }
  return prefix;
}

function isCanonicalJsonTree(
  value: unknown,
  canonicalJsonTrees: WeakSet<object> | undefined,
): boolean {
  if (value === null || typeof value !== 'object')
    return typeof value !== 'bigint';
  if (canonicalJsonTrees?.has(value)) return true;
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function')
    return false;
  let isDeepFrozen =
    canonicalJsonTrees !== undefined &&
    (isImmutableFingerprintData(value) || Object.isFrozen(value));
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item === null || typeof item !== 'object') {
        if (typeof item === 'bigint') return false;
        continue;
      }
      if (!isCanonicalJsonTree(item, canonicalJsonTrees)) return false;
      if (isDeepFrozen && !canonicalJsonTrees?.has(item)) isDeepFrozen = false;
    }
    if (isDeepFrozen) canonicalJsonTrees?.add(value);
    return true;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > 1 && !hasSortedKeys(keys)) return false;
  for (const key of keys) {
    const item = record[key];
    if (item === null || typeof item !== 'object') {
      if (typeof item === 'bigint') return false;
      continue;
    }
    if (!isCanonicalJsonTree(item, canonicalJsonTrees)) return false;
    if (isDeepFrozen && !canonicalJsonTrees?.has(item)) isDeepFrozen = false;
  }
  if (isDeepFrozen) canonicalJsonTrees?.add(value);
  return true;
}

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
  // A complete build can visit millions of nested records. Keep the
  // traversal memo local so a later one-project read cannot resize it.
  readonly canonicalJsonTrees: WeakSet<object>;
  readonly digests: WeakMap<object, string>;
  readonly serialized: WeakMap<object, string>;
}

const recordScopes: FingerprintRecordScope[] = [];

export function withNativeFingerprintRecords<T>(collect: () => T): T {
  if (recordScopes.length > 0) return collect();
  recordScopes.push({
    canonicalJsonTrees: new WeakSet(),
    digests: new WeakMap(),
    serialized: new WeakMap(),
  });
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
  let json: string;
  let isDeepFrozen: boolean;
  if (isObject && isCanonicalJsonTree(value, scope?.canonicalJsonTrees)) {
    json = JSON.stringify(value);
    isDeepFrozen = scope?.canonicalJsonTrees.has(value) === true;
  } else {
    const serialized = serializeCanonicalJson(value, scope?.serialized);
    json =
      serialized === undefined
        ? JSON.stringify(value, canonicalFields)
        : serialized.json;
    isDeepFrozen = serialized?.isDeepFrozen === true;
  }
  const fingerprint = createHash('sha256').update(json).digest('hex');
  if (isImmutable) fingerprints.set(value, fingerprint);
  else if (scope !== undefined && isObject && isDeepFrozen)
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

interface SerializedCanonicalResult {
  readonly isDeepFrozen: boolean;
  readonly json: string;
}

function serializePrimitiveJson(value: unknown): string | undefined {
  switch (typeof value) {
    case 'string': {
      return JSON.stringify(value);
    }
    case 'number': {
      return Number.isFinite(value) ? String(value) : 'null';
    }
    case 'boolean': {
      return value ? 'true' : 'false';
    }
    default: {
      return value === null ? 'null' : undefined;
    }
  }
}

function serializeCanonicalArray(
  items: readonly unknown[],
  cache: WeakMap<object, string> | undefined,
): SerializedCanonicalResult | undefined {
  const length = items.length;
  let isDeepFrozen = Object.isFrozen(items);
  if (length === 0) {
    if (cache !== undefined && isDeepFrozen) cache.set(items, '[]');
    return { isDeepFrozen, json: '[]' };
  }
  const parts: string[] = Array.from({ length });
  for (let index = 0; index < length; index += 1) {
    const item = items[index];
    if (item === null || typeof item !== 'object') {
      if (typeof item === 'bigint') return undefined;
      parts[index] = serializePrimitiveJson(item) ?? 'null';
      continue;
    }
    const child = serializeCanonicalJson(item, cache);
    if (child === undefined) return undefined;
    if (!child.isDeepFrozen) isDeepFrozen = false;
    parts[index] = child.json;
  }
  const json = `[${parts.join(',')}]`;
  if (cache !== undefined && isDeepFrozen) cache.set(items, json);
  return { isDeepFrozen, json };
}

function serializeCanonicalRecord(
  record: Record<string, unknown>,
  cache: WeakMap<object, string> | undefined,
): SerializedCanonicalResult | undefined {
  const keys = Object.keys(record);
  const length = keys.length;
  let isDeepFrozen =
    isImmutableFingerprintData(record) || Object.isFrozen(record);
  if (length === 0) {
    if (cache !== undefined && isDeepFrozen) cache.set(record, '{}');
    return { isDeepFrozen, json: '{}' };
  }
  if (length === 2) {
    if (keys[0]! > keys[1]!) {
      const first = keys[0]!;
      keys[0] = keys[1]!;
      keys[1] = first;
    }
  } else if (length > 2 && !hasSortedKeys(keys)) {
    keys.sort(compareCodeUnits);
  }
  const parts: string[] = [];
  for (const key of keys) {
    const item = record[key];
    if (
      item === undefined ||
      typeof item === 'function' ||
      typeof item === 'symbol'
    )
      continue;
    if (item === null || typeof item !== 'object') {
      if (typeof item === 'bigint') return undefined;
      parts.push(`${quotedKeyPrefix(key)}${serializePrimitiveJson(item)}`);
      continue;
    }
    const child = serializeCanonicalJson(item, cache);
    if (child === undefined) return undefined;
    if (!child.isDeepFrozen) isDeepFrozen = false;
    parts.push(`${quotedKeyPrefix(key)}${child.json}`);
  }
  const json = `{${parts.join(',')}}`;
  if (cache !== undefined && isDeepFrozen) cache.set(record, json);
  return { isDeepFrozen, json };
}

function serializeCanonicalJson(
  value: unknown,
  cache: WeakMap<object, string> | undefined,
): SerializedCanonicalResult | undefined {
  if (value === null || typeof value !== 'object') {
    const json = serializePrimitiveJson(value);
    return json === undefined ? undefined : { isDeepFrozen: true, json };
  }
  const object = value as object;
  if (typeof (object as { toJSON?: unknown }).toJSON === 'function')
    return undefined;
  const cached = cache?.get(object);
  if (cached !== undefined) return { isDeepFrozen: true, json: cached };
  return Array.isArray(object)
    ? serializeCanonicalArray(object, cache)
    : serializeCanonicalRecord(object as Record<string, unknown>, cache);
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
