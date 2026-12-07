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

/**
 * Fast deep clone for acyclic plain DTO trees (arrays, plain objects, primitives),
 * falling back to structuredClone for built-in objects like Map/Set/Date/Buffers.
 */
export function clonePlainValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const length = value.length;
    const copy = Array.from({ length });
    for (let index = 0; index < length; index += 1)
      copy[index] = clonePlainValue(value[index]);
    return copy as T;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== null && prototype !== Object.prototype)
    return structuredClone(value);
  const result: Record<string, unknown> =
    prototype === null ? Object.create(null) : {};
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (Object.hasOwn(record, key)) result[key] = clonePlainValue(record[key]);
  }
  return result as T;
}
