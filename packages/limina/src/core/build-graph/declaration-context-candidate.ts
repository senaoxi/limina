import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import {
  type DeclarationValidationTarget,
  validateDeclarationContexts,
} from './declaration-context-validation';
import type { ModuleProjectionCache } from './module-projection';
import type { GeneratedGraphPreparationState } from './prepare-state';
import type { ProducerDeclarationTargetProof } from './producer-handoff';
import type { VueExecutionReceipts } from './vue-execution-receipt';

export function validateStagedDeclarationContexts(
  state: GeneratedGraphPreparationState,
  metrics?: AnalysisMetricsRecorder,
  moduleProjectionCache?: ModuleProjectionCache,
  handoff?: {
    handoffProofs?: ReadonlyMap<string, ProducerDeclarationTargetProof>;
    captureProofs?: Map<string, ProducerDeclarationTargetProof>;
  },
): Promise<VueExecutionReceipts> {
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
        outputProjection: project.outputProjections?.find(
          (receipt) => receipt.generatedConfig === project.outputConfigPath,
        ),
      });
  return validateDeclarationContexts({
    analysis: state.dependencyAnalysis,
    dependencyEdges: state.dependencyEdges,
    files: state.writeContext.files,
    moduleProjectionCache,
    coverage: state.sourceConfigCoverage,
    targets,
    metrics,
    handoffProofs: handoff?.handoffProofs,
    captureProofs: handoff?.captureProofs,
  });
}
