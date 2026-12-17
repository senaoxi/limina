import { z } from 'zod';
import {
  type ConfigValidationContext,
  validateGovernanceShape,
} from './shared';

const referenceEntry = z.strictObject({ path: z.string(), reason: z.string() });
const fromSelector = z.union([z.string(), z.array(z.string())]);
const graphRuleDeny = z
  .strictObject({
    deps: z.unknown().optional(),
    refs: z.array(referenceEntry).optional(),
  })
  .superRefine((value, context) => {
    if (Object.hasOwn(value, 'deps')) {
      context.addIssue({
        code: 'custom',
        message:
          'deny.deps has moved to source.rules; configure dependency denials under source.rules[].deny instead.',
        path: ['deps'],
      });
    }
  });
const graphRule = z.strictObject({
  from: fromSelector,
  allow: z
    .strictObject({ refs: z.array(referenceEntry).optional() })
    .optional(),
  deny: graphRuleDeny.optional(),
});

const graphShape = z.strictObject({ rules: z.array(graphRule) });
const proofEntry = z.strictObject({ file: z.string(), reason: z.string() });
const proofShape = z.strictObject({ allowlist: z.array(proofEntry) });

export function validateGraphConfig(
  value: unknown,
  context: ConfigValidationContext,
): void {
  validateGovernanceShape({
    value,
    context,
    path: ['graph'],
    schema: graphShape,
  });
}

export function validateProofConfig(
  value: unknown,
  context: ConfigValidationContext,
): void {
  validateGovernanceShape({
    value,
    context,
    path: ['proof'],
    schema: proofShape,
  });
}
