import { BrandTarget } from '#utils/brand-target';
import type { NativeEvidenceSnapshot } from './native-evidence';

// Keep publication on the validated copy. A process-wide weak table can
// grow with every reopened page even when few decoded objects survive.
class PublishedData extends BrandTarget {
  static has(value: object): boolean {
    return #published in value;
  }
  readonly #published = true;
}

export const emptyNativeList: readonly never[] = freezeNativeData([]);

export function isPublishedNativeData(value: unknown): value is object {
  return (
    value !== null && typeof value === 'object' && PublishedData.has(value)
  );
}

function clonePrimitive(value: unknown): unknown {
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind === 'number') {
    if (!Number.isFinite(value as number))
      throw new TypeError('Non-finite evidence');
    return value;
  }
  throw new TypeError('Evidence must contain only JSON data');
}

function cloneArray(value: readonly unknown[], ancestors: Set<object>): object {
  const length = value.length;
  const names = Object.getOwnPropertyNames(value);
  if (names.length !== length + 1) {
    for (const name of names) {
      const descriptor = Object.getOwnPropertyDescriptor(value, name);
      if (descriptor !== undefined && !('value' in descriptor))
        throw new TypeError('Evidence accessors are not data');
    }
  }
  const copy = Array.from<unknown>({ length });
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (descriptor !== undefined && !('value' in descriptor))
      throw new TypeError('Evidence accessors are not data');
    const raw = descriptor === undefined ? value[index] : descriptor.value;
    copy[index] =
      raw === null
        ? null
        : typeof raw === 'string' || typeof raw === 'boolean'
          ? raw
          : cloneData(raw, ancestors);
  }
  return copy;
}

function clonePlainEntries(value: object, ancestors: Set<object>): object {
  const names = Object.getOwnPropertyNames(value);
  const copy: Record<string, unknown> = {};
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name)!;
    if (!('value' in descriptor))
      throw new TypeError('Evidence accessors are not data');
    if (!descriptor.enumerable) continue;
    const raw = descriptor.value;
    const cloned =
      raw === null
        ? null
        : typeof raw === 'string' || typeof raw === 'boolean'
          ? raw
          : cloneData(raw, ancestors);
    if (name === '__proto__') {
      Object.defineProperty(copy, name, {
        value: cloned,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      copy[name] = cloned;
    }
  }
  return copy;
}

function cloneEntries(value: object, ancestors: Set<object>): object {
  if (Object.getOwnPropertySymbols(value).length > 0)
    throw new TypeError('Symbol evidence');
  if (Array.isArray(value)) return cloneArray(value, ancestors);
  if (Object.getPrototypeOf(value) !== Object.prototype)
    throw new TypeError('Non-DTO evidence');
  return clonePlainEntries(value, ancestors);
}

function cloneData(value: unknown, ancestors: Set<object>): unknown {
  if (value === null) return null;
  return typeof value === 'object'
    ? cloneObject(value, ancestors)
    : clonePrimitive(value);
}

function cloneObject(value: object, ancestors: Set<object>): object {
  if (PublishedData.has(value)) return value;
  if (ancestors.has(value)) throw new TypeError('Cyclic evidence');
  ancestors.add(value);
  try {
    return Object.freeze(new PublishedData(cloneEntries(value, ancestors)));
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Copy before freezing: no internal mutable arrays/maps or compiler handles
 * escape. This is not a cache decoder or a grant of evidence eligibility.
 */
export function freezeNativeEvidence(
  snapshot: NativeEvidenceSnapshot,
): NativeEvidenceSnapshot {
  return freezeNativeData(snapshot);
}

/**
 * Freeze a freshly constructed, caller-unreachable plain JSON tree in place
 * (e.g. a Zod parse output). Already-frozen non-published objects still clone.
 */
function freezeOwnedData(value: unknown): unknown {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind === 'number') {
    if (!Number.isFinite(value as number))
      throw new TypeError('Non-finite evidence');
    return value;
  }
  if (kind !== 'object')
    throw new TypeError('Evidence must contain only JSON data');
  const object = value as object;
  if (PublishedData.has(object)) return object;
  if (Object.isFrozen(object)) return cloneObject(object, new Set());
  if (Array.isArray(object)) {
    for (let index = 0; index < object.length; index += 1)
      object[index] = freezeOwnedData(object[index]);
    return Object.freeze(new PublishedData(object));
  }
  if (Object.getPrototypeOf(object) !== Object.prototype)
    throw new TypeError('Non-DTO evidence');
  const record = object as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const child = record[key];
    if (child === undefined) {
      delete record[key];
    } else {
      record[key] = freezeOwnedData(child);
    }
  }
  return Object.freeze(new PublishedData(record));
}

export function freezeOwnedNativeData<T>(value: T): T {
  return freezeOwnedData(value) as T;
}

/**
Internal DTO publication helper, not an execution or persistence capability.
*/
export function freezeNativeData<T>(value: T): T {
  return cloneData(value, new Set()) as T;
}
