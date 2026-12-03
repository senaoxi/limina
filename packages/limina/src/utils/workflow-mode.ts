import { channel } from 'node:diagnostics_channel';

const mode = process.env.LIMINA_WORKFLOW === 'shadow' ? 'shadow' : 'legacy';
const comparisons = channel('limina.workflow.shadow');

export function workflowMode(): 'legacy' | 'shadow' {
  return mode;
}

export function shadowComparison(purpose: string, isEquivalent: boolean): void {
  comparisons.publish(Object.freeze({ purpose, matches: isEquivalent }));
}
