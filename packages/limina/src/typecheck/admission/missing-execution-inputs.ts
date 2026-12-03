import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import ts from 'typescript';
import { projections } from '../../core/build-graph/compilation-projection';
import { governedSourceConfig } from '../../core/build-graph/governed-sources';
import {
  canContainNativeRequests,
  nativeEvidenceEntries,
  nativeQueries,
} from '../../core/build-graph/native-analysis-payload';
import type { UnresolvedRequest } from '../../core/build-graph/native-request-selection';
import type { GovernedSourceUnit } from '../../core/build-graph/types';
import type { TypecheckTarget } from '../targets';
import type { ExecutionAdmission } from './execution-admission';
import { collectExecutionReferenceClosure } from './reference-closure';

interface MissingInput {
  graph: PreparedTsconfigGraph;
  target: TypecheckTarget;
}
function moduleMode(request: UnresolvedRequest): ts.ResolutionMode {
  if (request.resolutionMode === String(ts.ModuleKind.ESNext))
    return ts.ModuleKind.ESNext;
  return request.resolutionMode === String(ts.ModuleKind.CommonJS)
    ? ts.ModuleKind.CommonJS
    : undefined;
}
function moduleCandidates(
  input: MissingInput,
  request: UnresolvedRequest,
  config: string,
): string[] {
  if (request.channel !== 'module' || request.file === undefined) return [];
  const source = governedSource(input, config);
  return source === undefined ? [] : sourceModuleCandidates(source, request);
}
function sourceModuleCandidates(
  source: GovernedSourceUnit,
  request: UnresolvedRequest,
): string[] {
  if (source.semanticAuthority.family !== 'typescript') return [];
  const parsed = governedSourceConfig(source);
  const result = ts.resolveModuleName(
    request.specifier,
    request.file!,
    parsed.options,
    ts.sys,
    undefined,
    undefined,
    moduleMode(request),
  );
  return unresolvedCandidates(result);
}
function unresolvedCandidates(
  result: ts.ResolvedModuleWithFailedLookupLocations,
): string[] {
  return result.resolvedModule === undefined
    ? failedModuleCandidates(result)
    : [];
}
function failedModuleCandidates(
  result: ts.ResolvedModuleWithFailedLookupLocations,
): string[] {
  const failed =
    (result as typeof result & { failedLookupLocations?: readonly string[] })
      .failedLookupLocations ?? [];
  return failed.filter((file) => !ts.sys.fileExists(file));
}
/**
Missing alternatives stay grouped by request; two possible producers never become two mandatory producers.
*/
export function* missingExecutionInputs(
  admission: ExecutionAdmission,
  target: TypecheckTarget,
): Generator<ReadonlySet<string>> {
  const graph = admission.graph;
  const configs = collectExecutionReferenceClosure(
    graph,
    target,
    admission.preflight.config,
  ).configs;
  const candidate = graph.dependencyAnalysis?.candidate;
  if (candidate === undefined) return;
  const contexts = new Map<
    string,
    NonNullable<ReturnType<typeof projections.get>>['contexts'][number]
  >();
  const current = projections.get(candidate)?.contexts ?? [];
  for (const context of current)
    if (!contexts.has(context.id)) contexts.set(context.id, context);
  for (const [id, context] of contexts)
    if (!configs.has(context.inputs.config)) contexts.delete(id);
  const evidence = nativeEvidenceEntries(graph.dependencyAnalysis);
  for (const entry of evidence) {
    if (!canContainNativeRequests(entry, (id) => contexts.has(id))) continue;
    for (const request of nativeQueries.unresolvedRequests(entry, contexts))
      yield new Set([
        ...request.paths.filter((file) => !ts.sys.fileExists(file)),
        ...moduleCandidates({ graph, target }, request, request.config),
      ]);
  }
}
function governedSource(input: MissingInput, config: string) {
  return input.graph.governedSources
    .get(input.target.checkerName!)
    ?.get(config);
}
