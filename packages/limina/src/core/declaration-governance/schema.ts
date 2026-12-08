import { z } from 'zod';
import type { DeclarationCandidateRequest } from '../../domain/analysis/declaration-context';
import type { DeclarationRequestReceipt } from '../../domain/analysis/declaration-governance';
const text = z.string();
const requestSchema = z.object({
  file: text,
  position: z.number(),
  channel: text,
  specifier: text,
  mode: text.nullable(),
  target: text.nullable(),
  resolutionState: z.enum([
    'resolved',
    'unresolved',
    'ambient',
    'suppressed',
    'unavailable',
  ]),
  redirects: z.array(text),
  environment: z.record(text, z.unknown()),
  externalLibrary: z.boolean().nullable(),
});
export const declarationRequestSchema: z.ZodType<DeclarationRequestReceipt> =
  requestSchema;
export const declarationCandidateRequestSchema: z.ZodType<DeclarationCandidateRequest> =
  requestSchema.extend({
    referencedPathInput: text.optional(),
    inputEffect: z.enum([
      'none',
      'declaration',
      'implementation-reference',
      'json-membership',
      'unavailable',
    ]),
  });
