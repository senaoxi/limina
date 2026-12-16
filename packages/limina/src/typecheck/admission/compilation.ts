import { workflowMode } from '#utils/workflow-mode';
import { assessCompilationPrerequisites } from '../../core/build-graph/analysis-admission';
import {
  type ExecutionCompilationObservations,
  type ExecutionEvidence,
  inheritExecutionCompleteness,
  isExecutionComplete,
} from '../../core/build-graph/candidate-completeness-seal';
import { bindExecutionCompilationProjection } from '../../core/build-graph/compilation-prerequisite';
import { assessDeclarationContexts } from '../../core/build-graph/declaration-context-admission';
import type { PreparedTsconfigGraph } from '../../core/build-graph/types';
import type { TypecheckTarget } from '../target-types';
import { declarationExecutionGaps } from './declaration-contexts';
import type { ExecutionReferenceClosure } from './reference-closure';

export async function executionCompilationEvidence(
  graph: PreparedTsconfigGraph,
  closure: ExecutionReferenceClosure,
  target: TypecheckTarget,
): Promise<ExecutionEvidence> {
  let evidence: ExecutionEvidence | undefined;
  const isVerified = await isExecutionComplete(
    graph,
    closure,
    target,
    (remote) => {
      // The local proof is bound to this closure and consumed before we yield.
      evidence = remote ?? {
        verified: true,
        observations: executionCompilationObservations(graph, closure, target),
      };
    },
  );
  if (evidence?.verified === isVerified) return evidence;
  // A failed page check can still expose conflicts, but cannot prove completeness.
  return {
    verified: false,
    observations: executionCompilationObservations(graph, closure, target),
  };
}

export function executionCompilationObservations(
  graph: PreparedTsconfigGraph,
  closure: ExecutionReferenceClosure,
  target: TypecheckTarget,
): ExecutionCompilationObservations {
  const analysis = requireAnalysis(graph);
  const candidate = {
    configPaths: analysis.candidate!.configPaths,
    references: closure.references
      .filter((edge) => isCurrentReference(graph, edge))
      .map((edge) => ({
        from: edge.from.sourceConfigPath,
        to: edge.to.sourceConfigPath,
      })),
    schedules: graph.dependencyEdges
      .filter((edge) => edge.kind === 'framework-schedule')
      .map((edge) => ({ from: edge.fromConfigPath, to: edge.toConfigPath })),
  };
  bindExecutionCompilationProjection(analysis.candidate!, candidate, {
    sources: graph.governedSources
      .values()
      .flatMap((units) => units.values())
      .toArray(),
    references: closure.references.filter((edge) =>
      isCurrentReference(graph, edge),
    ),
    consumers: closure.projects,
  });
  if (workflowMode() === 'active')
    inheritExecutionCompleteness(graph, closure, target, candidate);
  const result = assessCompilationPrerequisites(
    analysis,
    candidate,
    closure.configs,
  );
  const declarations = assessDeclarationContexts(
    analysis,
    candidate,
    closure.configs,
  );
  return {
    conflicts: [...result.denied, ...declarations.denied],
    missing: [
      ...result.unknown,
      ...declarations.unknown,
      ...declarationExecutionGaps(graph, closure, target),
    ],
  };
}

function requireAnalysis(graph: PreparedTsconfigGraph) {
  const analysis = graph.dependencyAnalysis;
  if (analysis?.candidate === undefined)
    throw new Error('Execution compilation evidence is unavailable.');
  return analysis;
}

function isCurrentReference(
  graph: PreparedTsconfigGraph,
  edge: ExecutionReferenceClosure['references'][number],
): boolean {
  if (!['declaration', 'output'].includes(edge.kind)) return false;
  const expected = (identity: typeof edge.from) =>
    referenceConfig(graph, { identity, kind: edge.kind });
  return (
    expected(edge.from) === edge.fromConfigPath &&
    expected(edge.to) === edge.toConfigPath
  );
}

function referenceConfig(
  graph: PreparedTsconfigGraph,
  input: {
    identity: ExecutionReferenceClosure['references'][number]['from'];
    kind: string;
  },
): string | undefined {
  const { identity } = input;
  const source =
    input.kind === 'declaration'
      ? graph.sourceToDts.get(identity.checkerName)
      : outputPaths(graph, identity.checkerName);
  return source?.get(identity.sourceConfigPath);
}
function outputPaths(
  graph: PreparedTsconfigGraph,
  checker: string,
): Map<string, string> {
  return new Map(
    [...(graph.configToOutputBuild.get(checker) ?? [])].map(
      ([config, module]) => [config, module.path],
    ),
  );
}
