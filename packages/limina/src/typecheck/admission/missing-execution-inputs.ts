import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import ts from 'typescript';
import { projections } from '../../core/build-graph/compilation-projection';
import { governedSourceConfig } from '../../core/build-graph/governed-sources';
import {
  canContainNativeRequests,
  readNativeAnalysisSnapshot,
} from '../../core/build-graph/native-analysis-payload';
import type { GovernedSourceUnit } from '../../core/build-graph/types';
import { qualifyNativeEvidence } from '../../domain/analysis/native-context';
import type {
  NativeEvidenceSnapshot,
  NativeRequest,
} from '../../domain/analysis/native-evidence';
import type { TypecheckTarget } from '../targets';
import type { ExecutionAdmission } from './execution-admission';
import { collectExecutionReferenceClosure } from './reference-closure';

interface MissingInput {
  graph: PreparedTsconfigGraph;
  target: TypecheckTarget;
}
function moduleMode(request: NativeRequest): ts.ResolutionMode {
  if (request.resolutionMode === String(ts.ModuleKind.ESNext))
    return ts.ModuleKind.ESNext;
  return request.resolutionMode === String(ts.ModuleKind.CommonJS)
    ? ts.ModuleKind.CommonJS
    : undefined;
}
function moduleCandidates(
  input: MissingInput,
  request: NativeRequest,
  config: string,
): string[] {
  if (!isModuleSourceRequest(request)) return [];
  const source = governedSource(input, config);
  return source === undefined ? [] : sourceModuleCandidates(source, request);
}
function sourceModuleCandidates(
  source: GovernedSourceUnit,
  request: NativeRequest,
): string[] {
  if (source.semanticAuthority.family !== 'typescript') return [];
  const parsed = governedSourceConfig(source);
  const result = ts.resolveModuleName(
    request.specifier,
    request.sourceFile!.lexicalPath,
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
interface RequestContext {
  request: NativeRequest;
  resolution: NativeEvidenceSnapshot['resolutions'][number];
  context: NonNullable<ReturnType<typeof projections.get>>['contexts'][number];
}
function qualifiedMissingRequest(
  input: MissingInput,
  evidence: RequestContext,
): Set<string> | undefined {
  const { request, context } = evidence;
  if (!qualifyNativeEvidence(request.origin, context, 'locked-fact').eligible)
    return undefined;
  const paths = missingPathCandidates(evidence);
  return new Set([
    ...paths,
    ...moduleCandidates(input, request, context.inputs.config),
  ]);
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
  const contexts = new Map<string, RequestContext['context']>();
  const current = projections.get(candidate)?.contexts ?? [];
  for (const context of current)
    if (!contexts.has(context.id)) contexts.set(context.id, context);
  for (const [id, context] of contexts)
    if (!configs.has(context.inputs.config)) contexts.delete(id);
  const evidence = graph.dependencyAnalysis?.nativeEvidence ?? [];
  for (const entry of evidence) {
    if (!canContainNativeRequests(entry, (id) => contexts.has(id))) continue;
    yield* missingSnapshotInputs(
      { graph, target },
      readNativeAnalysisSnapshot(entry),
      contexts,
    );
  }
}

function* missingSnapshotInputs(
  input: MissingInput,
  snapshot: NativeEvidenceSnapshot,
  contexts: ReadonlyMap<string, RequestContext['context']>,
): Generator<ReadonlySet<string>> {
  if (
    snapshot.resolutions.every(
      (resolution) => resolution.state !== 'unresolved',
    )
  )
    return;
  const requests = new Map<string, NativeRequest>();
  for (const request of snapshot.requests)
    if (!requests.has(request.id)) requests.set(request.id, request);
  const resolutions = new Map<string, RequestContext['resolution']>();
  for (const resolution of snapshot.resolutions)
    if (!resolutions.has(resolution.requestId))
      resolutions.set(resolution.requestId, resolution);
  for (const resolution of snapshot.resolutions) {
    if (resolution.state !== 'unresolved') continue;
    const request = requests.get(resolution.requestId);
    if (request === undefined) continue;
    const context = contexts.get(request.consumerContextId);
    if (context === undefined) continue;
    const missing = qualifiedMissingRequest(input, {
      request,
      context,
      resolution: resolutions.get(resolution.requestId)!,
    });
    if (missing !== undefined) yield missing;
  }
}

function missingPathCandidates(evidence: RequestContext): string[] {
  const { resolution } = evidence;
  const candidates =
    resolution.pathSelection?.state === 'missing'
      ? resolution.pathSelection.candidates
      : [];
  return candidates
    .filter(
      (candidate) =>
        !candidate.present && !ts.sys.fileExists(candidate.physicalPath),
    )
    .map((candidate) => candidate.physicalPath);
}

function isModuleSourceRequest(request: NativeRequest): boolean {
  return request.channel === 'module' && request.sourceFile !== null;
}
function governedSource(input: MissingInput, config: string) {
  return input.graph.governedSources
    .get(input.target.checkerName!)
    ?.get(config);
}
