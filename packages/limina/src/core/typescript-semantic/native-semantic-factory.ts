import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import { captureBoundedContext } from '../analysis-cache/bounded-context-capture';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import type {
  TypeScriptSemanticContext,
  TypeScriptSemanticProject,
} from './contracts';
import type { FileDependencyFactsReader } from './file-dependency-facts';
import { nativeContextInputs } from './native-context-inputs';
import { NativeDependencyContext } from './native-dependency-context';
import {
  NativeObservationAdapter,
  type NativeProgramObservationOptions,
} from './native-observation-adapter';
import { type ProgramBudget, reserveProgram } from './program-budget';

// Declaration candidates retain the bounded Program for membership and
// redirect queries until their observation has been collected.
class NativeSemanticContext
  extends NativeDependencyContext
  implements TypeScriptSemanticContext
{
  readonly #budget: ProgramBudget;
  #program: ts.Program | undefined;

  constructor(
    options: NativeProgramObservationOptions,
    readSyntax?: FileDependencyFactsReader,
    budget?: ProgramBudget,
  ) {
    const adapter = new NativeObservationAdapter(options, undefined, budget);
    super(options, adapter, readSyntax);
    this.#budget = budget;
    this.#program = adapter.program;
  }

  get program(): ts.Program {
    if (this.#program === undefined)
      throw new Error('Native semantic context was disposed.');
    return this.#program;
  }

  getSourceFile(fileName: string): ts.SourceFile | undefined {
    return this.program.getSourceFile(normalizeAbsolutePath(fileName));
  }

  override dispose(): void {
    this.#program = undefined;
    this.#budget?.release();
  }
}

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
