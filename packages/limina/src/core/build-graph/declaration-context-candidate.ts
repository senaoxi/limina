import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import {
  type DeclarationValidationTarget,
  validateDeclarationContexts,
} from './declaration-context-validation';
import { endpointCompletions } from './endpoint-work';
import type { ModuleProjectionCache } from './module-projection';
import type { GeneratedGraphPreparationState } from './prepare-state';
import { sourceCompletenessSeal } from './source-completeness-seal';
import type { DependencyAnalysisResult } from './types';
import type { VueExecutionReceipts } from './vue-execution-receipt';

export async function withDeclarationEvidence(
  analysis: DependencyAnalysisResult,
  validate: () => VueExecutionReceipts,
): Promise<VueExecutionReceipts> {
  const source = sourceCompletenessSeal(analysis);
  if (source === undefined) return validate();
  const pages = [...source.pages];
  for (const work of endpointCompletions(analysis).outputs.values())
    if (work !== null) pages.push(work.page);
  let receipts: VueExecutionReceipts | undefined;
  await source.reader.verify({ pages, purpose: 'projection' }, () => {
    receipts = validate();
    return true;
  });
  if (receipts === undefined)
    throw new Error('Declaration validation did not complete.');
  return receipts;
}

export function validateStagedDeclarationContexts(
  state: GeneratedGraphPreparationState,
  metrics?: AnalysisMetricsRecorder,
  moduleProjectionCache?: ModuleProjectionCache,
): VueExecutionReceipts {
  const targets: DeclarationValidationTarget[] = [];
  for (const projects of state.projectsByChecker.values())
    for (const project of projects)
      targets.push({
        sourceConfig: project.configPath,
        generatedConfig: project.dtsConfigPath,
        checker: project.checkerName,
        executionRoot:
          project.context.vueSemanticIdentity?.projectRootDir ??
          state.writeContext.rootDir,
        preset: project.checkerName,
      });
  for (const projects of state.outputProjectsByChecker.values())
    for (const project of projects)
      targets.push({
        sourceConfig: project.configPath,
        generatedConfig: project.outputConfigPath,
        checker: project.checkerName,
        executionRoot:
          project.context.vueSemanticIdentity?.projectRootDir ??
          state.writeContext.rootDir,
        preset: project.checkerName,
      });
  return validateDeclarationContexts({
    analysis: state.dependencyAnalysis,
    dependencyEdges: state.dependencyEdges,
    files: state.writeContext.files,
    moduleProjectionCache,
    coverage: state.sourceConfigCoverage,
    targets,
    metrics,
  });
}
