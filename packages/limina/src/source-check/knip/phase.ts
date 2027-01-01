import { isSourceKnipEnabled } from '#config/runner';
import { EpochInputReplay } from '../../core/analysis-cache/epoch-inputs';
import { assertObservedGraphInputsStable } from '../../core/analysis-cache/execution-inputs';
import { observeFile } from '../../governance/observed-content';
import {
  assertGovernanceInputsStable,
  getHydratedGraphBinding,
} from '../../preflight/daemon-bridge';
import type { SourceCheckState } from '../run-state';
import { addKnipBackedSourceProblems } from './source-validation';
import { collectOwnerSourceModuleSets } from './unused';

type KnipSourcePhaseInput = Readonly<
  Pick<
    SourceCheckState,
    | 'checkItems'
    | 'checks'
    | 'config'
    | 'findings'
    | 'generatedGraph'
    | 'incremental'
    | 'options'
    | 'packages'
    | 'readView'
    | 'sourceProjectEntries'
    | 'workspaceLookup'
    | 'workspacePathIndex'
    | 'sourceIssues'
    | 'workspaceContext'
    | 'workspaceDependencyDeclarations'
  >
>;

async function assertKnipInputsStable(
  state: KnipSourcePhaseInput,
): Promise<void> {
  const view = state.readView;
  if (view?.queries === undefined) return;
  view.assertCurrent();
  const replay = new EpochInputReplay();
  if (getHydratedGraphBinding(state.generatedGraph)) {
    await assertGovernanceInputsStable(state.generatedGraph, 'source');
  } else {
    await assertObservedGraphInputsStable(state.generatedGraph, replay);
  }
  await view.assertInputsStable(replay);
}

export async function runKnipSourcePhase(
  state: KnipSourcePhaseInput,
): Promise<void> {
  if (!isSourceKnipEnabled(state.config)) {
    state.checkItems.skip('knip source usage', 'source.knip is disabled', {
      unit: 'checks',
    });
    return;
  }
  state.checkItems.start('knip source usage');
  let isCacheHit = false;
  try {
    const view = state.readView;
    const ownerModuleSets = collectOwnerSourceModuleSets({
      pathIndex: state.workspacePathIndex,
      workspaceContext: state.workspaceContext,
      sourceProjectEntries: state.sourceProjectEntries,
      workspaceLookup: state.workspaceLookup,
    });
    const evidence = state.incremental.evidence.knip;
    if (!evidence) throw new Error('Missing Knip membership evidence.');
    const outcome = await addKnipBackedSourceProblems({
      evidence,
      enabled: state.incremental.scope.enabled,
      namespace: state.incremental.scope.namespace,
      previous: state.incremental.previousCache?.knip,
      previousPlans: state.incremental.previousCache?.knipPlans,
      ...(view?.queries !== undefined && {
        beforeAnalysis: () => assertKnipInputsStable(state),
        afterAnalysis: async (files) => {
          await assertKnipInputsStable(state);
          if (files.size === 0) return;
          // Source still runs ownership and import checks before publication.
          view.runWithInputs(() => {
            for (const file of files) observeFile(file, view);
          });
        },
      }),
      checks: state.checks,
      config: state.config,
      findings: state.findings,
      generatedGraph: state.generatedGraph,
      knipRunner: state.options.knipRunner,
      ownerModuleSets,
      sourceIssues: state.sourceIssues,
      workspaceDependencyDeclarations: state.workspaceDependencyDeclarations,
      workspaceLookup: state.workspaceLookup,
      workspacePackages: state.packages,
      workspaceContext: state.workspaceContext,
      pathIndex: state.workspacePathIndex,
    });
    if (outcome.accepted) {
      isCacheHit =
        outcome.executed === 0 && Object.keys(outcome.cache).length > 0;
      state.incremental.nextCache.knip = outcome.cache;
      state.incremental.nextCache.knipPlans = outcome.plans;
    }
  } catch (error) {
    state.checkItems.failActive(error);
  }
  state.checkItems.record('knip source usage', { isCacheHit, unit: 'checks' });
}
