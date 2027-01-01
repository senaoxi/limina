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
  readonly digests: WeakMap<object, string>;
  readonly serialized: WeakMap<object, string>;
}

const recordScopes: FingerprintRecordScope[] = [];

export function withNativeFingerprintRecords<T>(collect: () => T): T {
  if (recordScopes.length > 0) return collect();
  recordScopes.push({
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
  const isObject = value !== null && typeof value === 'object';
  const isImmutable = isObject && isImmutableFingerprintData(value);
  const previous = isImmutable ? fingerprints.get(value) : undefined;
  if (previous !== undefined) return previous;
  const scope = recordScopes.at(-1);
  if (scope !== undefined && isObject) {
    const scoped = scope.digests.get(value);
    if (scoped !== undefined) return scoped;
  }
  const serialized = serializeCanonicalJson(value, scope?.serialized);
  const json =
    serialized === undefined
      ? JSON.stringify(value, canonicalFields)
      : serialized.json;
  const isDeepFrozen = serialized?.isDeepFrozen === true;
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

const simpleJsonStringPattern = /^[\u{20}\u{21}\u{23}-\u{5B}\u{5D}-\u{7E}]*$/u;

function serializePrimitiveJson(value: unknown): string | undefined {
  switch (typeof value) {
    case 'string': {
      return simpleJsonStringPattern.test(value)
        ? `"${value}"`
        : JSON.stringify(value);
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
  let isDeepFrozen = cache !== undefined && Object.isFrozen(items);
  if (length === 0) {
    if (isDeepFrozen) cache!.set(items, '[]');
    return { isDeepFrozen, json: '[]' };
  }
  let isFlatPrimitive = length > 1;
  if (isFlatPrimitive) {
    for (const item of items) {
      if (
        typeof item === 'bigint' ||
        (item !== null && typeof item === 'object')
      ) {
        isFlatPrimitive = false;
        break;
      }
    }
    if (isFlatPrimitive) {
      const json = JSON.stringify(items);
      if (isDeepFrozen) cache!.set(items, json);
      return { isDeepFrozen, json };
    }
  }
  let json = '[';
  for (let index = 0; index < length; index += 1) {
    if (index > 0) json += ',';
    const item = items[index];
    if (item === null || typeof item !== 'object') {
      if (typeof item === 'bigint') return undefined;
      json += serializePrimitiveJson(item) ?? 'null';
      continue;
    }
    const child = serializeCanonicalJson(item, cache);
    if (child === undefined) return undefined;
    if (isDeepFrozen && !child.isDeepFrozen) isDeepFrozen = false;
    json += child.json;
  }
  json += ']';
  if (isDeepFrozen) cache!.set(items, json);
  return { isDeepFrozen, json };
}

function serializeCanonicalRecord(
  record: Record<string, unknown>,
  cache: WeakMap<object, string> | undefined,
): SerializedCanonicalResult | undefined {
  const keys = Object.keys(record);
  const length = keys.length;
  let isDeepFrozen =
    cache !== undefined &&
    (isImmutableFingerprintData(record) || Object.isFrozen(record));
  if (length === 0) {
    if (isDeepFrozen) cache!.set(record, '{}');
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
  let json = '{';
  let hasEntry = false;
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
      if (hasEntry) json += ',';
      hasEntry = true;
      json += quotedKeyPrefix(key);
      json += serializePrimitiveJson(item)!;
      continue;
    }
    const child = serializeCanonicalJson(item, cache);
    if (child === undefined) return undefined;
    if (isDeepFrozen && !child.isDeepFrozen) isDeepFrozen = false;
    if (hasEntry) json += ',';
    hasEntry = true;
    json += quotedKeyPrefix(key);
    json += child.json;
  }
  json += '}';
  if (isDeepFrozen) cache!.set(record, json);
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
