import { normalizeAbsolutePath } from '#utils/path';
import type ts from 'typescript';
import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import { captureBoundedContext } from '../analysis-cache/bounded-context-capture';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import type { ImportRecord } from '../import-analysis/records';
import type {
  TypeScriptSemanticContext,
  TypeScriptSemanticProject,
} from './contracts';
import type { FileDependencyFactsReader } from './file-dependency-facts';
import { createImportRecordIdentity } from './import-record';
import { TypeCheckerObservation } from './metrics';
import { nativeContextInputs } from './native-context-inputs';
import { NativeDependencyContext } from './native-dependency-context';
import {
  NativeObservationAdapter,
  type NativeProgramObservationOptions,
} from './native-observation-adapter';
import { nativeProgramRecords } from './native-program-records';
import { type ProgramBudget, reserveProgram } from './program-budget';

/**
Explicit symbol queries use the same physical frontier. No diagnostic from this
incomplete Program becomes a final Checker diagnostic.
*/
class NativeSemanticContext
  extends NativeDependencyContext
  implements TypeScriptSemanticContext
{
  readonly #budget: ProgramBudget;
  #program: ts.Program | undefined;
  readonly #locations = new Map<string, ts.StringLiteralLike>();
  readonly #checker: TypeCheckerObservation;

  constructor(
    options: NativeProgramObservationOptions,
    readSyntax?: FileDependencyFactsReader,
    budget?: ProgramBudget,
  ) {
    const adapter = new NativeObservationAdapter(options, undefined, budget);
    super(options, adapter, readSyntax);
    this.#budget = budget;
    this.#program = adapter.program;
    this.#checker = new TypeCheckerObservation({
      metrics: options.metrics,
      instance: options.context,
      configPath:
        options.project.declarationContextValidation?.sourceConfig ??
        options.project.sourceConfigPath ??
        options.project.configPath,
    });
    const literals = new Map(
      adapter.modules.map((module) => [module.requestId, module.literal]),
    );
    for (const entry of nativeProgramRecords(adapter)) {
      const literal = literals.get(entry.request.id);
      if (literal !== undefined)
        this.#locations.set(createImportRecordIdentity(entry.record), literal);
    }
  }

  get program(): ts.Program {
    if (this.#program === undefined)
      throw new Error('Native semantic context was disposed.');
    return this.#program;
  }

  getSourceFile(fileName: string): ts.SourceFile | undefined {
    return this.program.getSourceFile(normalizeAbsolutePath(fileName));
  }

  getSymbolAtImportRecord(record: ImportRecord): ts.Symbol | undefined {
    const literal = this.#locations.get(createImportRecordIdentity(record));
    return literal === undefined
      ? undefined
      : this.#checker.get(this.program).getSymbolAtLocation(literal);
  }

  override dispose(): void {
    this.#locations.clear();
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
        ...(project.declarationContextValidation === undefined && {
          profileRole: 'type-evidence' as const,
        }),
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
