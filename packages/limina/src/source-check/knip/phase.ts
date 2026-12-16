import { isSourceKnipEnabled } from '#config/runner';
import { currentProfile } from '../../application/analysis/observability';
import { EpochInputReplay } from '../../core/analysis-cache/epoch-inputs';
import { assertObservedGraphInputsStable } from '../../core/analysis-cache/execution-inputs';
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
  try {
    const view = state.readView;
    const knipDigest = state.incremental.evidence.knip;
    if (knipDigest === undefined)
      throw new Error('Missing Knip input evidence.');
    const cachedKnip = state.incremental.previousCache?.knip;
    if (
      cachedKnip !== undefined &&
      state.incremental.scope.enabled &&
      cachedKnip.digest === knipDigest
    ) {
      // A remote hit runs no tool. The source task validates its complete plan at commit.
      if (!getHydratedGraphBinding(state.generatedGraph))
        await assertKnipInputsStable(state);
      state.findings.push(...cachedKnip.findings);
      state.sourceIssues.push(...cachedKnip.sourceIssues);
      state.checks.add(cachedKnip.checks);
      state.incremental.nextCache.knip = cachedKnip;
      currentProfile()?.metric(
        'governance.source.knip-hit',
        ['invocation'],
        'calls',
        1,
      );
      state.checkItems.record('knip source usage', { unit: 'checks' });
      return;
    }
    const ownerModuleSets = collectOwnerSourceModuleSets({
      pathIndex: state.workspacePathIndex,
      workspaceContext: state.workspaceContext,
      sourceProjectEntries: state.sourceProjectEntries,
      workspaceLookup: state.workspaceLookup,
    });
    const startFinding = state.findings.length;
    const startSourceIssues = state.sourceIssues.length;
    const startChecks = state.checks.value;
    await addKnipBackedSourceProblems({
      ...(view?.queries !== undefined && {
        beforeAnalysis: () => assertKnipInputsStable(state),
        afterAnalysis: () => assertKnipInputsStable(state),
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
    state.incremental.nextCache.knip = {
      checks: state.checks.value - startChecks,
      digest: knipDigest,
      findings: state.findings.slice(startFinding),
      sourceIssues: state.sourceIssues.slice(startSourceIssues),
    };
    currentProfile()?.metric(
      'governance.source.knip-hit',
      ['invocation'],
      'calls',
      0,
    );
  } catch (error) {
    state.checkItems.failActive(error);
  }
  state.checkItems.record('knip source usage', { unit: 'checks' });
}
