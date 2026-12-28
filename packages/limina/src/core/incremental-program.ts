import type ts from 'typescript';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import type { CompilerTraceEvent } from '../profiling/incremental-compiler';
import { currentBatchObservation } from './analysis-cache/batch-observation';

type ProgramInput = Pick<
  Extract<CompilerTraceEvent, { kind: 'program-create' }>,
  'category' | 'role' | 'config' | 'roots' | 'pass'
> & { sourceConfigs?: Iterable<string> };

export function traceProgramCreation(
  describe: () => ProgramInput,
  create: () => ts.Program,
): ts.Program {
  const trace = currentIncrementalTrace();
  if (!trace) return create();
  const { category, role, config, roots, pass, sourceConfigs } = describe();
  // The batch counter covers only the four owners that call recordBatchProgram.
  const wasCounted =
    currentBatchObservation() !== undefined &&
    ['native', 'vue', 'framework', 'library'].includes(category);
  const started = trace.now();
  let outcome: 'created' | 'failed' = 'failed';
  try {
    const program = create();
    outcome = 'created';
    return program;
  } finally {
    trace.emit({
      kind: 'program-create',
      durationUs: trace.elapsed(started),
      category,
      role,
      config: trace.path(config),
      ...(sourceConfigs && { sourceConfigs: trace.paths(sourceConfigs) }),
      roots: trace.paths(roots, 4096),
      rootCount: roots.length,
      pass,
      countedInBatch: wasCounted,
      outcome,
    });
  }
}
