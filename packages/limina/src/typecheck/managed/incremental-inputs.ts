import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import {
  nativeAnalysisContexts,
  nativeEvidenceEntries,
  nativeQueries,
} from '../../core/build-graph/native-analysis-payload';
import { compilerFileKey } from '../../core/typescript-semantic/compiler-coverage';

export interface IncrementalInputs {
  requiresFullCheck: boolean;
  declarations: Set<string>;
}

export function collectIncrementalInputs(
  graph: PreparedTsconfigGraph,
  configs: ReadonlySet<string>,
): Map<string, IncrementalInputs> {
  const consumers = new Map<string, IncrementalInputs>();
  const evidence = nativeEvidenceEntries(graph.dependencyAnalysis);
  for (const entry of evidence) {
    for (const context of nativeAnalysisContexts(entry)) {
      if (
        context.authority.phase !== 'locked' ||
        !configs.has(context.inputs.config)
      )
        continue;
      const inputs = consumers.get(context.inputs.config) ?? {
        requiresFullCheck: false,
        declarations: new Set<string>(),
      };
      const projected = nativeQueries.incrementalInputs(entry, context.id);
      inputs.requiresFullCheck ||= projected.requiresFullCheck;
      for (const file of projected.declarations) inputs.declarations.add(file);
      consumers.set(context.inputs.config, inputs);
    }
  }
  return consumers;
}

// Only the final generated leaf establishes which inputs are checker roots.
export function requiresFullCheck(
  inputs: IncrementalInputs | undefined,
  fileNames: readonly string[],
): boolean {
  if (
    inputs === undefined ||
    inputs.requiresFullCheck ||
    inputs.declarations.size === 0
  )
    return inputs?.requiresFullCheck ?? false;
  const roots = new Set(fileNames.map(compilerFileKey));
  return inputs.declarations.values().some((file) => !roots.has(file));
}
