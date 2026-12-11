import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import {
  freezeNativeData,
  freezeOwnedNativeData,
  isPublishedNativeData,
} from '../../domain/analysis/native-evidence-freeze';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';

interface PrivateNativeFacts {
  readonly indices: readonly number[];
  readonly facts: readonly NativeDependencyFact[];
}

/** Only compiler facts of this exact proof qualify. The page already owns
 * the records, and previously published scopes remain resident. */
export function privateNativeFacts(
  snapshot: NativeEvidenceSnapshot,
  anchors: readonly unknown[],
): PrivateNativeFacts | undefined {
  const requests = new Map(
    snapshot.requests.map(({ id, origin }) => [id, origin]),
  );
  const obligations = new Set(snapshot.obligations);
  const facts: NativeDependencyFact[] = [];
  const indices: number[] = [];
  for (const [index, anchor] of anchors.entries()) {
    if (
      typeof anchor !== 'object' ||
      anchor === null ||
      !Object.isFrozen(anchor) ||
      !Object.hasOwn(anchor, 'resolution') ||
      !Object.hasOwn(anchor, 'referenceRequirement')
    )
      continue;
    const evidence = Object.getOwnPropertyDescriptor(anchor, 'nativeEvidence')
      ?.value as NativeDependencyFact['nativeEvidence'];
    if (
      !isPublishedNativeData(evidence) ||
      !evidence.origin ||
      requests.get(evidence.requestId) !== evidence.origin ||
      (evidence.obligation !== null && !obligations.has(evidence.obligation)) ||
      !isFrozenData(anchor, new WeakSet())
    )
      continue;
    facts.push(anchor as NativeDependencyFact);
    indices.push(index);
  }
  return facts.length === 0 ? undefined : { facts, indices };
}

function isFrozenData(value: unknown, seen: WeakSet<object>): boolean {
  if (value === null || typeof value !== 'object')
    return typeof value !== 'function' && typeof value !== 'symbol';
  if (isPublishedNativeData(value) || seen.has(value)) return true;
  const isArray = Array.isArray(value);
  if (
    !Object.isFrozen(value) ||
    Object.getPrototypeOf(value) !==
      (isArray ? Array.prototype : Object.prototype)
  )
    return false;
  const keys = Object.keys(value);
  if (Reflect.ownKeys(value).length !== keys.length + (isArray ? 1 : 0))
    return false;
  seen.add(value);
  return keys.every((key) => {
    const property = Object.getOwnPropertyDescriptor(value, key)!;
    return 'value' in property && isFrozenData(property.value, seen);
  });
}

/** Frozen fact fields include ordinary DTOs with undefined values. Only the
 * Native evidence subtree is published through the Native DTO constructor. */
export function restoreArchivedFact<T>(
  value: T,
  shared: WeakMap<object, object>,
): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value))
    return value;
  const original = shared.get(value);
  if (original !== undefined) return original as T;
  shared.set(value, value);
  if (Array.isArray(value)) {
    const items = value as unknown[];
    for (let index = 0; index < items.length; index += 1)
      items[index] = restoreArchivedFact(items[index], shared);
  } else {
    const fields = value as Record<string, unknown>;
    for (const key of Object.keys(fields))
      fields[key] = restoreArchivedFact(fields[key], shared);
  }
  return Object.freeze(value);
}

export function publishDecoded<T>(
  value: T,
  shared: WeakMap<object, object>,
): T {
  if (
    value === null ||
    typeof value !== 'object' ||
    isPublishedNativeData(value)
  )
    return value;
  const prior = shared.get(value);
  if (prior !== undefined) return prior as T;
  if (Object.isFrozen(value)) {
    const published = freezeNativeData(value);
    shared.set(value, published);
    return published;
  }
  if (Array.isArray(value)) {
    const items = value as unknown[];
    for (let index = 0; index < items.length; index += 1)
      items[index] = publishDecoded(items[index], shared);
  } else {
    const fields = value as Record<string, unknown>;
    for (const key of Object.keys(fields))
      fields[key] = publishDecoded(fields[key], shared);
  }
  const published = freezeOwnedNativeData(value);
  shared.set(value, published);
  return published;
}
