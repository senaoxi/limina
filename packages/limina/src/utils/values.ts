export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function stringifyUnknownValue(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

export function formatUnknownValue(value: unknown): string {
  return stringifyUnknownValue(value) ?? String(value);
}

const SLAB_PIN_THRESHOLD = 4096;

/**
 * Copy a buffer without pinning a shared Node.js 8 KiB pool slab when the
 * payload is smaller than 4 KiB and retained across scopes or caches.
 */
export function copyOwnedBuffer(bytes: Buffer): Buffer {
  if (bytes.length < SLAB_PIN_THRESHOLD) {
    const copy = Buffer.allocUnsafeSlow(bytes.length);
    bytes.copy(copy);
    return copy;
  }
  return Buffer.from(bytes);
}

/**
 * Encode UTF-8 text into a buffer without pinning a shared 8 KiB pool slab
 * when the encoded length is smaller than 4 KiB.
 */
export function ownedUtf8Buffer(text: string): Buffer {
  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength < SLAB_PIN_THRESHOLD) {
    const buffer = Buffer.allocUnsafeSlow(byteLength);
    buffer.write(text, 0, byteLength, 'utf8');
    return buffer;
  }
  return Buffer.from(text, 'utf8');
}

/**
 * Detach a newly created buffer from Node's 8 KiB pool slab if it is small
 * and backed by a larger pooled ArrayBuffer.
 */
export function detachPooledBuffer(bytes: Buffer): Buffer {
  if (
    bytes.length < SLAB_PIN_THRESHOLD &&
    bytes.buffer.byteLength > bytes.length
  ) {
    const copy = Buffer.allocUnsafeSlow(bytes.length);
    bytes.copy(copy);
    return copy;
  }
  return bytes;
}

/**
 * Fast deep clone for acyclic plain DTO trees (arrays, plain objects, primitives),
 * falling back to structuredClone for built-in objects like Map/Set/Date/Buffers.
 */
export function clonePlainValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const length = value.length;
    // eslint-disable-next-line unicorn/no-new-array -- pre-sized dense array avoids Array.from iterator overhead
    const copy = new Array<unknown>(length);
    for (let index = 0; index < length; index += 1) {
      const item = value[index];
      copy[index] =
        item === null || typeof item !== 'object'
          ? item
          : clonePlainValue(item);
    }
    return copy as T;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== null && prototype !== Object.prototype)
    return structuredClone(value);
  const result: Record<string, unknown> =
    prototype === null ? Object.create(null) : {};
  const record = value as Record<string, unknown>;
  // eslint-disable-next-line unicorn/prefer-object-iterable-methods -- avoids allocating [key, value] tuples in hot clone path
  for (const key of Object.keys(record)) {
    const item = record[key];
    const cloned =
      item === null || typeof item !== 'object' ? item : clonePlainValue(item);
    if (key === '__proto__') {
      Object.defineProperty(result, key, {
        value: cloned,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      result[key] = cloned;
    }
  }
  return result as T;
}
