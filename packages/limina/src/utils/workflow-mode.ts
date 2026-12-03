import { channel } from 'node:diagnostics_channel';

const configured = process.env.LIMINA_WORKFLOW;
const mode =
  configured === 'legacy' || configured === 'shadow' ? configured : 'active';
const comparisons = channel('limina.workflow.shadow');

export function workflowMode(): 'active' | 'legacy' | 'shadow' {
  return mode;
}

export function shadowComparison(purpose: string, isEquivalent: boolean): void {
  if (mode !== 'shadow') return;
  comparisons.publish(Object.freeze({ purpose, matches: isEquivalent }));
}
