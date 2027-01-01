import { z } from 'zod';

// Use the same public path and label policy as the analysis profile.
const relativePathPattern = String.raw`^(?!/|[^/]*:|(?:.*/)?\.\.(?:/|$))[^\\\u0000-\u001F\u007F]+$`;
export const tracePath: z.ZodString = z
  .string()
  .regex(new RegExp(relativePathPattern, 'u'));
export const traceLabel: z.ZodString = z.string().regex(/^[\w.:-]+$/u);
export const traceCount: z.ZodNumber = z.int().nonnegative();
// Give positive counters their own integer type. Refining a shared
// $ref leaves strict JSON Schema validators without a local numeric type.
export const traceOrdinal: z.ZodNumber = z.int().positive();
export const traceRequest: z.ZodUUID = z.uuidv4();
export const traceKey: z.ZodString = z.string().regex(/^[a-f0-9]{16}$/u);
