import { z } from 'zod';
import { freezeOwnedNativeData } from '../../domain/analysis/native-evidence-freeze';
import { isDecodedRecord } from './record-table';

const fastParsers = new WeakMap<
  z.ZodType<unknown>,
  (value: unknown) => unknown
>();

export function parseImmutableFast<T>(
  schema: z.ZodType<T>,
  value: unknown,
): T | undefined {
  const parser = fastParsers.get(schema);
  return parser === undefined ? undefined : (parser(value) as T | undefined);
}

/**
A schema may reuse only its own successful parse of private immutable data.
*/
export function immutableNativeSchema<T>(
  schema: z.ZodType<T>,
  fastParse?: (value: unknown) => T | undefined,
): z.ZodType<T> {
  const parsed = new WeakMap<object, T>();
  const results = new WeakSet<object>();
  const tryFast = (value: unknown): T | undefined => {
    if (value !== null && typeof value === 'object' && results.has(value))
      return value as T;
    if (isDecodedRecord(value) && parsed.has(value)) return parsed.get(value)!;
    if (fastParse === undefined) return undefined;
    const raw = fastParse(value);
    if (raw === undefined) return undefined;
    const data = freezeOwnedNativeData(raw);
    if (data !== null && typeof data === 'object') results.add(data);
    if (isDecodedRecord(value)) parsed.set(value, data);
    return data;
  };
  const wrapped = z.transform((value, context): T => {
    if (value !== null && typeof value === 'object' && results.has(value))
      return value as T;
    if (isDecodedRecord(value) && parsed.has(value)) return parsed.get(value)!;
    if (fastParse !== undefined) {
      const raw = fastParse(value);
      if (raw !== undefined) {
        const data = freezeOwnedNativeData(raw);
        if (data !== null && typeof data === 'object') results.add(data);
        if (isDecodedRecord(value)) parsed.set(value, data);
        return data;
      }
    }
    const result = schema.safeParse(value);
    if (!result.success) {
      context.issues.push(
        ...result.error.issues.map((issue) => ({
          code: 'custom' as const,
          path: issue.path,
          message: issue.message,
          input: value,
        })),
      );
      return z.NEVER;
    }
    const data = freezeOwnedNativeData(result.data);
    if (data !== null && typeof data === 'object') results.add(data);
    if (isDecodedRecord(value)) parsed.set(value, data);
    return data;
  });
  fastParsers.set(wrapped, tryFast);
  return wrapped;
}
