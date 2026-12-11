import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import ts from 'typescript';
import { projections } from '../../core/build-graph/compilation-projection';
import { governedSourceConfig } from '../../core/build-graph/governed-sources';
import {
  canContainNativeRequests,
  nativeEvidenceEntries,
  nativeSummary,
} from '../../core/build-graph/native-analysis-payload';
import type { UnresolvedRequest } from '../../core/build-graph/native-request-selection';
import type { GovernedSourceUnit } from '../../core/build-graph/types';
import type { TypecheckTarget } from '../targets';
import type { ExecutionAdmission } from './execution-admission';
import { collectExecutionReferenceClosure } from './reference-closure';

interface MissingInput {
  graph: PreparedTsconfigGraph;
  target: TypecheckTarget;
  hasFile: (file: string) => boolean;
  parsedConfigs: Map<string, ReturnType<typeof governedSourceConfig>>;
  resolvedModules: Map<string, readonly string[]>;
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
): readonly string[] {
  if (request.channel !== 'module' || request.file === undefined) return [];
  const source = governedSource(input, config);
  return source === undefined
    ? []
    : sourceModuleCandidates(input, source, request);
}
function sourceModuleCandidates(
  input: MissingInput,
  source: GovernedSourceUnit,
  request: UnresolvedRequest,
): readonly string[] {
  if (source.semanticAuthority.family !== 'typescript') return [];
  const mode = moduleMode(request);
  const cacheKey = `${source.configPath}\0${request.file}\0${request.specifier}\0${mode ?? ''}`;
  const cached = input.resolvedModules.get(cacheKey);
  if (cached !== undefined) return cached;
  let parsed = input.parsedConfigs.get(source.configPath);
  if (parsed === undefined) {
    parsed = governedSourceConfig(source);
    input.parsedConfigs.set(source.configPath, parsed);
  }
  const result = ts.resolveModuleName(
    request.specifier,
    request.file!,
    parsed.options,
    ts.sys,
    undefined,
    undefined,
    mode,
  );
  const candidates = unresolvedCandidates(result, input.hasFile);
  input.resolvedModules.set(cacheKey, candidates);
  return candidates;
}
function unresolvedCandidates(
  result: ts.ResolvedModuleWithFailedLookupLocations,
  hasFile: (file: string) => boolean,
): string[] {
  return result.resolvedModule === undefined
    ? failedModuleCandidates(result, hasFile)
    : [];
}
function failedModuleCandidates(
  result: ts.ResolvedModuleWithFailedLookupLocations,
  hasFile: (file: string) => boolean,
): string[] {
  const failed =
    (result as typeof result & { failedLookupLocations?: readonly string[] })
      .failedLookupLocations ?? [];
  return failed.filter((file) => !hasFile(file));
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
  const existsCache = new Map<string, boolean>();
  const hasFile = (file: string): boolean => {
    let exists = existsCache.get(file);
    if (exists === undefined) {
      exists = ts.sys.fileExists(file);
      existsCache.set(file, exists);
    }
    return exists;
  };
  const missingInput: MissingInput = {
    graph,
    target,
    hasFile,
    parsedConfigs: new Map(),
    resolvedModules: new Map(),
  };
  const evidence = nativeEvidenceEntries(graph.dependencyAnalysis);
  for (const entry of evidence) {
    if (!canContainNativeRequests(entry, (id) => contexts.has(id))) continue;
    for (const request of nativeSummary.unresolvedRequests(entry, contexts))
      yield new Set([
        ...request.paths.filter((file) => !hasFile(file)),
        ...moduleCandidates(missingInput, request, request.config),
      ]);
  }
}
function governedSource(input: MissingInput, config: string) {
  return input.graph.governedSources
    .get(input.target.checkerName!)
    ?.get(config);
}
