import { channel } from 'node:diagnostics_channel';
import { workflowMode } from './workflow-mode';

const lifecycle = channel('limina.workflow.lifecycle');

interface Generation {
  readonly generation: number;
  readonly providerGeneration: number;
}

type Notification =
  | { stage: 'configResolved'; configPath: string; rootDir: string }
  | { stage: 'projectCacheResolved'; configPath: string; contextId: string }
  | (Generation & { stage: 'analysisStart' })
  | (Generation & {
      stage: 'buildStart' | 'buildEnd';
      purpose: 'complete' | 'producer-build';
    });

// Project scalars only. Observers never receive configuration functions, page
// owners, proofs, write capabilities or a return channel into the workflow.
function publish(event: Notification): void {
  if (workflowMode() === 'active' && lifecycle.hasSubscribers)
    lifecycle.publish(Object.freeze(event));
}

export function configResolved(
  configPath: string,
  rootDirectory: string,
): void {
  publish({ stage: 'configResolved', configPath, rootDir: rootDirectory });
}

export function projectCacheResolved(
  configPath: string,
  contextId: string,
): void {
  publish({ stage: 'projectCacheResolved', configPath, contextId });
}

export function analysisStart({
  generation,
  providerGeneration,
}: Generation): void {
  publish({ stage: 'analysisStart', generation, providerGeneration });
}

export function notifyGraph(
  stage: 'buildStart' | 'buildEnd',
  purpose: 'complete' | 'producer-build',
  { generation, providerGeneration }: Generation,
): void {
  publish({ stage, purpose, generation, providerGeneration });
}
