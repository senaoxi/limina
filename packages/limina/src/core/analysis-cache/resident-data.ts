import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { types } from 'node:util';

// A sealed query table can refer to the same source, path and request many
// times. Charge the graph we actually keep, including every reference slot.
// The pool dies with this copy. Only plain data can cross a request boundary.
export function detachResidentData<T>(
  input: T,
  shouldFreeze: boolean,
): { data: T; bytes: number } | undefined {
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
    charge(24 + value.length * (/[\u{100}-\u{10FFFF}]/u.test(value) ? 2 : 1));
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
    if (types.isProxy(value)) throw new TypeError('Expected plain data.');
    if (Array.isArray(value)) {
      charge(48 + 8 * value.length);
      const array: unknown[] = [];
      array.length = value.length;
      copies.set(value, array);
      for (let index = 0; index < value.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        if (descriptor === undefined) continue;
        if (!('value' in descriptor))
          throw new TypeError('Expected plain data.');
        array[index] = copy(descriptor.value);
      }
      return shouldFreeze ? Object.freeze(array) : array;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype)
      throw new TypeError('Expected plain data.');
    const keys = Object.keys(value);
    charge(64 + 8 * keys.length);
    const row: Record<string, unknown> = {};
    copies.set(value, row);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (key === '__proto__' || !('value' in descriptor))
        throw new TypeError('Expected plain data.');
      row[intern(key)] = copy(descriptor.value);
    }
    return shouldFreeze ? Object.freeze(row) : row;
  }
  try {
    const data = copy(input) as T;
    return { data, bytes };
  } catch {
    return undefined;
  } finally {
    budget?.release();
  }
}
