import type ts from 'typescript';
import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';

export function measureBoundedProgram(
  create: () => ts.Program,
  metrics: AnalysisMetricsRecorder | undefined,
): ts.Program {
  if (metrics === undefined) return create();
  const start = performance.now();
  try {
    return create();
  } finally {
    metrics.record({
      name: 'bounded-program-create',
      count: 1,
      durationMs: performance.now() - start,
    });
  }
}
