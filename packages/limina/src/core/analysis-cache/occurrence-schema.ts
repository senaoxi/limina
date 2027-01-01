import { z } from 'zod';
const text = z.string();
const optionalNumber = z.number().optional();
export const occurrenceSchema: z.ZodType<unknown> = z.object({
  compilerRequest: z
    .object({
      contextConfig: text,
      fileName: text,
      role: z.enum(['import', 'augmentation']),
      mode: optionalNumber,
      occurrence: z.number(),
      start: z.number(),
      end: z.number(),
    })
    .optional(),
  // Match finalizeImportRecords so a restored record keeps its Source digest
  // without sorting every import before hashing.
  domain: text,
  filePath: text,
  kind: text,
  line: z.number(),
  locator: z.object({
    occurrence: z.number(),
    sourceEnd: z.number(),
    sourceStart: z.number(),
  }),
  specifier: text,
  configurationSource: z
    .object({
      configPath: text,
      option: z.enum(['jsxImportSource', 'importHelpers']),
      resolutionMode: optionalNumber,
    })
    .optional(),
});
