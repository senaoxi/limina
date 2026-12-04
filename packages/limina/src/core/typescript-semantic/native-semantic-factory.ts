import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import { captureBoundedContext } from '../analysis-cache/bounded-context-capture';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import type {
  TypeScriptSemanticContext,
  TypeScriptSemanticProject,
} from './contracts';
import { nativeContextInputs } from './native-context-inputs';
import { NativeSemanticContext } from './native-semantic-context';
import { type ProgramBudget, reserveProgram } from './program-budget';

export function createNativeSemanticContext(
  project: TypeScriptSemanticProject,
  cache?: NativeAnalysisCache,
  metrics?: AnalysisMetricsRecorder,
): TypeScriptSemanticContext {
  const reads = new EpochInputs();
  let budget: ProgramBudget;
  try {
    const result = reads.collect(() => {
      const input = {
        ...nativeContextInputs(
          { ...project, admissionMode: 'coverage-bounded' },
          cache,
        ),
        metrics,
        profileRole: 'type-evidence' as const,
      };
      budget = reserveProgram(
        input.project.fileNames,
        input.project.virtualFiles,
      );
      cache?.recordProgram();
      return {
        input,
        context: new NativeSemanticContext(
          input,
          cache === undefined
            ? undefined
            : (file, text, sourceFile) =>
                cache.captureFileSyntax(
                  file,
                  text,
                  input.queries && input.project,
                  sourceFile,
                ),
          budget,
        ),
      };
    });
    if (cache && result.input.queries)
      captureBoundedContext({
        context: result.context,
        project: result.input.project,
        cache,
        queryIds: result.input.queries.ids,
        discovery: reads.snapshot(),
      });
    return result.context;
  } catch (error) {
    budget?.release();
    throw error;
  }
}
