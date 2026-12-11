import { isPlainRecord } from '#utils/values';
import { z } from 'zod';
import type { InputDependency } from './contracts';

const shared = new WeakSet<object>();
const shape = z.object({ expectedVersion: z.string(), inputId: z.string() });

export function isSharedValidatedDependency(
  value: unknown,
): value is InputDependency {
  return isPlainRecord(value) && shared.has(value);
}

export function shareValidatedDependency(
  value: InputDependency,
): InputDependency {
  if (
    !isPlainRecord(value) ||
    typeof value.inputId !== 'string' ||
    typeof value.expectedVersion !== 'string'
  ) {
    shape.parse(value);
  }
  const parsed = Object.freeze({
    expectedVersion: value.expectedVersion,
    inputId: value.inputId,
  });
  shared.add(parsed);
  return parsed;
}

// Only privately validated, frozen table entries may retain object identity.
// Ordinary DTOs still pass the full shape parser and receive an owned copy.
export const dependencySchema: z.ZodType<InputDependency> = z.union([
  z.custom<InputDependency>(isSharedValidatedDependency),
  shape,
]);
