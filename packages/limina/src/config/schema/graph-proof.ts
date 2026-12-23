import { z } from 'zod';
import { compileProofGlob } from '../proof-glob';
import {
  type ConfigValidationContext,
  isAbsolutePublicSelector,
  isNonEmptyString,
  validateGovernanceShape,
} from './shared';

const referenceEntry = z.strictObject({ path: z.string(), reason: z.string() });
const fromSelector = z.union([z.string(), z.array(z.string())]);
const referenceSection = z.strictObject({
  refs: z.array(referenceEntry).optional(),
});
const graphRule = z.strictObject({
  from: fromSelector,
  allow: referenceSection.optional(),
  deny: referenceSection.optional(),
});

const graphShape = z.strictObject({ rules: z.array(graphRule) });
const selector = z
  .string()
  .refine(
    (value) =>
      isNonEmptyString(value) &&
      !value.includes('\0') &&
      !isAbsolutePublicSelector(value),
    'Expected a non-empty path relative to config.rootDir.',
  );
const proofEntry = z
  .strictObject({
    file: selector.optional(),
    glob: selector
      .refine((pattern) => {
        try {
          compileProofGlob(pattern);
          return true;
        } catch {
          return false;
        }
      }, 'Invalid proof.allowlist glob.')
      .optional(),
    reason: z
      .string()
      .refine(isNonEmptyString, 'A non-empty reason is required.'),
  })
  .refine(
    ({ file, glob }) => (file === undefined) !== (glob === undefined),
    'Specify exactly one of file or glob.',
  );
const proofShape = z
  .strictObject({
    allowlist: z.array(proofEntry).optional(),
    requireAncestorEntry: z.boolean().optional(),
  })
  .refine(
    ({ allowlist, requireAncestorEntry }) =>
      allowlist !== undefined || requireAncestorEntry !== undefined,
    'Expected proof.allowlist or proof.requireAncestorEntry.',
  );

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
