import { z } from 'zod';
import {
  type ConfigValidationContext,
  validateGovernanceShape,
} from './shared';

const dependencyDenyEntry = z.strictObject({
  dep: z.string(),
  reason: z.string(),
});
const fromSelector = z.union([z.string(), z.array(z.string())]);
const sourceRule = z.strictObject({
  from: fromSelector,
  deny: z.array(dependencyDenyEntry),
});
const sourceRulesShape = z.array(sourceRule);

export function validateSourceRulesConfig(
  value: unknown,
  context: ConfigValidationContext,
): void {
  if (value === undefined) return;
  validateGovernanceShape({
    value,
    context,
    path: ['source', 'rules'],
    schema: sourceRulesShape,
  });
}
