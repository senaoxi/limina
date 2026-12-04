import { workflowMode } from '#utils/workflow-mode';
import { setImmediate } from 'node:timers/promises';
import { currentProfile } from '../../application/analysis/observability';
import { AnalysisInputDriftError } from '../analysis-cache/contracts';
import { observeAsyncWork } from '../analysis-profile';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import { observationErrorDetail } from '../typescript-semantic/native-observation-failure';
import { retainAnalysisFailure } from './analysis-failure';
import type { ModuleProjectionCache } from './module-projection';
import { proveOutputProjection } from './output-projection';
import {
  createStagedOutputView,
  type StagedOutputView,
} from './output-projection-context';
import type { GeneratedGraphPreparationState } from './prepare-state';
import type { SourceProject } from './types';

export async function observeOutputProjections(
  state: GeneratedGraphPreparationState,
  caches: ProjectDependencyCaches,
  moduleProjectionCache?: ModuleProjectionCache,
): Promise<void> {
  const staged = createStagedOutputView(state.writeContext.files);
  for (const projects of state.outputProjectsByChecker.values()) {
    for (const project of projects) {
      await observeOutput({
        state,
        caches,
        project,
        staged,
        moduleProjectionCache,
      });
      if (workflowMode() === 'active') await setImmediate();
    }
  }
}

async function observeOutput(input: {
  state: GeneratedGraphPreparationState;
  caches: ProjectDependencyCaches;
  project: SourceProject;
  staged: StagedOutputView;
  moduleProjectionCache?: ModuleProjectionCache;
}): Promise<void> {
  try {
    const observer = currentProfile();
    const project = observer?.project(input.project.configPath);
    const receipt = await observeAsyncWork(
      observer,
      'graph-projection',
      () =>
        proveOutputProjection({
          ...input,
          cache: input.caches.analysisCache,
          metrics: input.caches.metrics,
        }),
      undefined,
      project === undefined ? undefined : ['project', project],
    );
    (input.project.outputProjections ??= []).push(receipt);
  } catch (error) {
    if (error instanceof AnalysisInputDriftError) throw error;
    input.state.dependencyAnalysis.diagnostics.push(
      observationErrorDetail(error),
    );
    retainAnalysisFailure(input.caches, error, input.project.configPath);
  }
}
