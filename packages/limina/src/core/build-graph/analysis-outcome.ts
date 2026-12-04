import { workflowMode } from '#utils/workflow-mode';
import {
  type CoreCollection,
  summarizeCoreCollection,
} from '../../domain/analysis/core-collection';
import type { NativeCollectionStatus } from '../../domain/analysis/native-collection';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import { candidateAdmission } from './analysis-admission';
import { collectionGeneration } from './collection-generation';
import { bindCurrentCompilationContexts } from './compilation-prerequisite';
import { bindSupplementalCompilationContexts } from './compilation-projection';
import { bindEvidenceOwner } from './evidence-reader';
import {
  effectiveNativeCollection,
  type NativeAnalysisEvidence,
} from './native-analysis-evidence';
import {
  nativeAnalysisContexts,
  nativeEvidenceEntries,
  nativeQueries,
} from './native-analysis-payload';
import type { DependencyAnalysisResult } from './types';

export interface AnalysisOutcome {
  readonly core: CoreCollection;
  readonly execution: NativeCollectionStatus['execution'];
  readonly traversal: NativeCollectionStatus['traversal'];
  readonly compilationRelations: NativeCollectionStatus['compilationRelations'];
  readonly graphTransaction: {
    readonly state: 'not-requested' | 'blocked' | 'completed' | 'failed';
    readonly failures: readonly string[];
  };
  readonly governance: {
    readonly scope: 'generated-graph';
    readonly state: 'compliant' | 'violations' | 'unavailable';
    readonly diagnostics: readonly string[];
  };
  readonly buildAdmission: {
    readonly scope: 'generated-graph-materialization';
    readonly state: 'admitted' | 'denied' | 'unavailable';
    readonly reasons: readonly string[];
  };
}

export function finishAnalysisOutcome(
  analysis: DependencyAnalysisResult,
  caches: ProjectDependencyCaches,
  governance: AnalysisOutcome['governance'],
): void {
  retainCollectedEvidence(analysis, caches);
  const supplements = caches.supplementalAssessments;
  analysis.supplementalAssessments = supplements;
  if (supplements !== undefined) {
    bindSupplementalCompilationContexts(analysis.candidate, supplements);
    analysis.complete &&= supplements.every(
      (item) => summarizeCompilationObligation(item.obligation) !== 'unknown',
    );
  }
  if (caches.nativeObservations !== undefined)
    bindCurrentCompilationContexts(
      analysis.candidate,
      caches.nativeObservations.contexts().toArray(),
    );
  const core = collectionSummary(analysis, caches);
  const graphTransaction = transactionSummary(analysis, caches, governance);
  const observations = coreObservations(analysis, core);
  const statuses = observations.map((item) =>
    effectiveNativeCollection(analysis, item, item.collection),
  );
  const compilationRelations = relationSummary(analysis, core, statuses);
  const facts = { core, governance, graphTransaction };
  analysis.outcome = {
    ...facts,
    execution: executionSummary(core, observations),
    traversal: traversalSummary(core, statuses),
    compilationRelations,
    buildAdmission: candidateAdmission(analysis, facts),
  };
  analysis.complete &&= compilationRelations === 'determined';
}

function retainCollectedEvidence(
  analysis: DependencyAnalysisResult,
  caches: ProjectDependencyCaches,
): void {
  caches.nativeObservations?.retainIn(analysis);
  if (workflowMode() === 'active' && analysis.nativeEvidence) {
    const owner = collectionGeneration(caches);
    for (const entry of analysis.nativeEvidence)
      bindEvidenceOwner(entry, owner);
  }
  retainCoreFacts(analysis, caches);
}
function retainCoreFacts(
  analysis: DependencyAnalysisResult,
  caches: ProjectDependencyCaches,
): void {
  const facts = caches.coreCollectionRun?.facts;
  if (!facts?.length) return;
  const keys = new Set(analysis.facts.map(relationKey));
  for (const fact of facts) {
    if (!keys.has(relationKey(fact))) analysis.facts.push(fact);
  }
}
function relationKey(fact: DependencyAnalysisResult['facts'][number]): string {
  return JSON.stringify([
    fact.fromConfigPath,
    fact.toConfigPath,
    fact.file,
    fact.specifier,
  ]);
}
function collectionSummary(
  analysis: DependencyAnalysisResult,
  caches: ProjectDependencyCaches,
): CoreCollection {
  const run = caches.coreCollectionRun;
  return run
    ? summarizeCoreCollection({
        closed: run.closed,
        entries: run.work.values().toArray(),
        executionFailureIds: [...run.failureIds],
      })
    : restoredCollection(analysis);
}
function restoredCollection(
  analysis: DependencyAnalysisResult,
): CoreCollection {
  return (
    analysis.outcome?.core ??
    summarizeCoreCollection({
      closed: false,
      entries: [],
      executionFailureIds: [],
    })
  );
}
function priorTransaction(
  analysis: DependencyAnalysisResult,
): AnalysisOutcome['graphTransaction'] {
  return (
    analysis.outcome?.graphTransaction ?? {
      state: 'not-requested',
      failures: [],
    }
  );
}
function transactionSummary(
  analysis: DependencyAnalysisResult,
  caches: ProjectDependencyCaches,
  governance: AnalysisOutcome['governance'],
): AnalysisOutcome['graphTransaction'] {
  const run = caches.coreCollectionRun;
  const transaction = run
    ? { state: run.transaction, failures: [...run.transactionFailures] }
    : priorTransaction(analysis);
  return blockedTransaction(transaction, governance);
}
function blockedTransaction(
  transaction: AnalysisOutcome['graphTransaction'],
  governance: AnalysisOutcome['governance'],
): AnalysisOutcome['graphTransaction'] {
  return governance.state === 'violations' &&
    transaction.state === 'not-requested'
    ? { ...transaction, state: 'blocked' }
    : transaction;
}
function coreObservations(
  analysis: DependencyAnalysisResult,
  core: CoreCollection,
): NativeAnalysisEvidence[] {
  const ids = new Set(core.entries.map((entry) => entry.configPath));
  return nativeEvidenceEntries(analysis).filter((item) =>
    nativeAnalysisContexts(item).some((context) =>
      ids.has(context.inputs.config),
    ),
  );
}
function executionSummary(
  core: CoreCollection,
  observations: readonly NativeAnalysisEvidence[],
): AnalysisOutcome['execution'] {
  if (core.executionFailureIds.length === 0) return dispatchExecution(core);
  const hasCompletedProject = core.entries.some(
    (entry) => entry.execution === 'completed',
  );
  const hasObservedPartition = observations.some((entry) =>
    nativeQueries.hasObservedPartition(entry),
  );
  return hasCompletedProject || hasObservedPartition ? 'partial' : 'failed';
}
function dispatchExecution(core: CoreCollection): AnalysisOutcome['execution'] {
  return core.dispatch === 'completed' ? 'completed' : 'partial';
}
function traversalSummary(
  core: CoreCollection,
  statuses: readonly NativeCollectionStatus[],
): AnalysisOutcome['traversal'] {
  const isComplete = [
    core.dispatch === 'completed',
    core.executionFailureIds.length === 0,
    statuses.every((status) => status.traversal === 'complete-within-boundary'),
  ].every(Boolean);
  return isComplete ? 'complete-within-boundary' : 'incomplete';
}
function relationSummary(
  analysis: DependencyAnalysisResult,
  core: CoreCollection,
  statuses: readonly NativeCollectionStatus[],
): AnalysisOutcome['compilationRelations'] {
  const isDetermined = [
    analysis.complete,
    statuses.every((status) => status.compilationRelations === 'determined'),
    core.entries.every((entry) => entry.eligibility === 'eligible'),
  ].every(Boolean);
  return isDetermined ? 'determined' : 'undetermined';
}
