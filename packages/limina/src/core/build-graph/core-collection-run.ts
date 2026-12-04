import type { CheckerName } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { workflowMode } from '#utils/workflow-mode';
import type { CoreWorkItem } from '../../domain/analysis/core-collection';
import type { DeclarationContextDecision } from '../../domain/analysis/declaration-context';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import { NativeObservations } from '../project-dependencies/native-evidence-retention';
import { restartCollectionGeneration } from './collection-generation';
import type { SemanticSourceRelation } from './types';

export interface FrameworkInferenceAmbiguity {
  readonly sourceConfigPath: string;
  readonly checkers: readonly CheckerName[];
}

export interface CoreCollectionRun {
  frameworkInferenceAmbiguities?: readonly FrameworkInferenceAmbiguity[];
  declarationContexts?: DeclarationContextDecision[];
  closed: boolean;
  readonly work: Map<string, CoreWorkItem>;
  readonly failureIds: Set<string>;
  readonly facts?: SemanticSourceRelation[];
  transaction: 'not-requested' | 'blocked' | 'completed' | 'failed';
  readonly transactionFailures: string[];
}

export function recordFrameworkInferenceAmbiguities(
  caches: ProjectDependencyCaches,
  ambiguities: readonly FrameworkInferenceAmbiguity[],
): void {
  const byConfig = new Map<string, Set<CheckerName>>();
  for (const ambiguity of ambiguities) {
    const checkers = byConfig.get(ambiguity.sourceConfigPath) ?? new Set();
    for (const checker of ambiguity.checkers) checkers.add(checker);
    byConfig.set(ambiguity.sourceConfigPath, checkers);
  }
  coreCollectionRun(caches).frameworkInferenceAmbiguities = [...byConfig]
    .filter(([, checkers]) => checkers.size > 1)
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([sourceConfigPath, checkers]) => ({
      sourceConfigPath,
      checkers: [...checkers].sort(compareCodeUnits),
    }));
}

export function readFrameworkInferenceAmbiguities(
  caches: ProjectDependencyCaches,
): readonly FrameworkInferenceAmbiguity[] | undefined {
  return caches.coreCollectionRun?.frameworkInferenceAmbiguities;
}

export function coreCollectionRun(
  caches: ProjectDependencyCaches,
): CoreCollectionRun {
  return (caches.coreCollectionRun ??= createCoreCollectionRun());
}

function createCoreCollectionRun(
  shouldRetainCoreRelations = false,
): CoreCollectionRun {
  return {
    closed: false,
    work: new Map(),
    failureIds: new Set(),
    facts:
      shouldRetainCoreRelations || workflowMode() !== 'active' ? [] : undefined,
    transaction: 'not-requested',
    transactionFailures: [],
  };
}

export function recordCoreWork(
  caches: ProjectDependencyCaches,
  item: Omit<CoreWorkItem, 'id'>,
): void {
  const id = coreWorkId(item.configPath, item.phase);
  coreCollectionRun(caches).work.set(id, { ...item, id });
}

export function coreWorkId(
  configPath: string,
  phase: CoreWorkItem['phase'],
): string {
  return JSON.stringify([configPath, phase]);
}

/**
Begin a new attempt without inheriting a previous transaction's completion.
*/
export function beginCoreCollection(
  caches: ProjectDependencyCaches,
  shouldRetainCoreRelations?: boolean,
): void {
  restartCollectionGeneration(caches);
  caches.coreCollectionRun = createCoreCollectionRun(shouldRetainCoreRelations);
  caches.declarationContextPolicy = undefined;
  caches.referenceFacts?.clear();
  caches.nativeObservations = new NativeObservations();
  caches.sourceConfigCoverage = undefined;
  caches.supplementalAssessments = undefined;
}
