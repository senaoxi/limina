import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { types } from 'node:util';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import { isPublishedNativeData } from '../../domain/analysis/native-evidence-freeze';

// A workspace-wide index may occur in hundreds of independent projects.
// Charge it to each owner so retiring one cannot hide another's live bytes.
const coverageBytes = new WeakMap<SourceConfigCoverageIndex, number>();

// V8 checks its internal one-byte string representation in O(1) for this class.
const NON_LATIN1 = /[\u{100}-\u{10FFFF}]/u;

function stringBytes(value: string): number {
  return 24 + value.length * (NON_LATIN1.test(value) ? 2 : 1);
}

function measureCoverageBytes(
  index: SourceConfigCoverageIndex,
): number | undefined {
  let size = coverageBytes.get(index);
  if (size !== undefined) return size;
  size = measurePlainResidentBytes(index);
  if (size === undefined) return undefined;
  coverageBytes.set(index, size);
  return size;
}

function measurePlainResidentBytes(
  input: unknown,
  coverage?: Iterable<SourceConfigCoverageIndex>,
): number | undefined {
  const seen = new Set<object>();
  const strings = new Set<string>();
  let budget: ReturnType<typeof reserveEvidenceBytes> | undefined;
  let bytes = 0;
  let reserved = 0;
  function charge(size: number) {
    bytes += size;
    if (bytes <= reserved) return;
    reserved = bytes + 65_536;
    budget ??= reserveEvidenceBytes('encode', 0);
    budget.resize(reserved);
  }
  function intern(value: string): void {
    const previousSize = strings.size;
    strings.add(value);
    if (strings.size !== previousSize) charge(stringBytes(value));
  }
  function walk(value: unknown): void {
    if (typeof value === 'string') {
      intern(value);
      return;
    }
    if (typeof value === 'function' || typeof value === 'symbol')
      throw new TypeError('Expected plain data.');
    if (value === null || typeof value !== 'object') return;
    const previousSize = seen.size;
    seen.add(value);
    if (seen.size === previousSize) return;
    if (Array.isArray(value)) {
      charge(48 + 8 * value.length);
      for (const item of value) walk(item);
      return;
    }
    const keys = Object.keys(value);
    charge(64 + 8 * keys.length);
    const record = value as Record<string, unknown>;
    for (const key of keys) {
      if (key === '__proto__') throw new TypeError('Expected plain data.');
      intern(key);
      walk(record[key]);
    }
  }
  try {
    if (coverage !== undefined) {
      for (const index of coverage) {
        if (!isPublishedNativeData(index) || seen.has(index)) continue;
        const size = measureCoverageBytes(index);
        if (size === undefined) return undefined;
        charge(size);
        seen.add(index);
      }
    }
    walk(input);
    return bytes;
  } catch {
    return undefined;
  } finally {
    budget?.release();
  }
}

// A sealed query table can refer to the same source, path and request many
// times. Charge the graph we actually keep, including every reference slot.
// The pool dies with this copy. Only plain data can cross a request boundary.
export function detachResidentData<T>(
  input: T,
  shouldFreeze: boolean,
  coverage?: Iterable<SourceConfigCoverageIndex>,
  options?: { readonly ownedPlainData?: boolean },
): { data: T; bytes: number } | undefined {
  if (!shouldFreeze && options?.ownedPlainData) {
    const bytes = measurePlainResidentBytes(input, coverage);
    return bytes === undefined ? undefined : { data: input, bytes };
  }
  const copies = new Map<object, object>();
  const strings = new Map<string, string>();
  let budget: ReturnType<typeof reserveEvidenceBytes> | undefined;
  let bytes = 0;
  let reserved = 0;
  function charge(size: number) {
    bytes += size;
    if (bytes <= reserved) return;
    reserved = bytes + 65_536;
    budget ??= reserveEvidenceBytes('encode', 0);
    budget.resize(reserved);
  }
  function intern(value: string): string {
    const previous = strings.get(value);
    if (previous !== undefined) return previous;
    // V8 can keep Latin-1 text in one-byte strings.
    charge(stringBytes(value));
    strings.set(value, value);
    return value;
  }
  function copy(value: unknown): unknown {
    if (typeof value === 'string') return intern(value);
    if (typeof value === 'function' || typeof value === 'symbol')
      throw new TypeError('Expected plain data.');
    if (value === null || typeof value !== 'object') return value;
    const previous = copies.get(value);
    if (previous !== undefined) return previous;
    const isPublished: boolean = isPublishedNativeData(value);
    if (!isPublished && types.isProxy(value))
      throw new TypeError('Expected plain data.');
    if (Array.isArray(value)) {
      charge(48 + 8 * value.length);
      const array: unknown[] = [];
      array.length = value.length;
      copies.set(value, array);
      if (isPublished) {
        let index = 0;
        for (const item of value) {
          array[index++] = copy(item);
        }
      } else {
        for (let index = 0; index < value.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(value, index);
          if (descriptor === undefined) continue;
          if (!('value' in descriptor))
            throw new TypeError('Expected plain data.');
          array[index] = copy(descriptor.value);
        }
      }
      return shouldFreeze ? Object.freeze(array) : array;
    }
    if (!isPublished) {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== null && prototype !== Object.prototype)
        throw new TypeError('Expected plain data.');
    }
    const keys = Object.keys(value);
    charge(64 + 8 * keys.length);
    const row: Record<string, unknown> = {};
    copies.set(value, row);
    if (isPublished) {
      const record = value as Record<string, unknown>;
      for (const key of keys) {
        if (key === '__proto__') throw new TypeError('Expected plain data.');
        row[intern(key)] = copy(record[key]);
      }
    } else {
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
        if (key === '__proto__' || !('value' in descriptor))
          throw new TypeError('Expected plain data.');
        row[intern(key)] = copy(descriptor.value);
      }
    }
    return shouldFreeze ? Object.freeze(row) : row;
  }
  try {
    // Only published, deeply immutable membership data can bypass copying.
    // Keep the enclosing snapshot and its execution receipts request-local.
    if (coverage !== undefined) {
      for (const index of coverage) {
        if (!isPublishedNativeData(index) || copies.has(index)) continue;
        const size = measureCoverageBytes(index);
        if (size === undefined) return undefined;
        charge(size);
        copies.set(index, index);
      }
    }
    const data = copy(input) as T;
    return { data, bytes };
  } catch {
    return undefined;
  } finally {
    budget?.release();
  }
}
