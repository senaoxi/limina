import { isBuildCapablePreset } from '#checkers';
import { analysisHash } from '#utils/analysis-hash';
import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import { notifyGraph } from '#utils/workflow-notifications';
import { createHash } from 'node:crypto';
import type { ArtifactPlan } from '../../domain/artifacts/plan';
import { frameworkExecutionInputs } from '../analysis-cache/framework-execution-inputs';
import type { CandidateBuildPlan } from './analysis-admission';
import {
  checkCandidateEndpoints,
  type SvelteHandoffSeal,
} from './candidate-endpoints';
import { sealCompilationProjection } from './compilation-projection';
import { endpointCompletions, isIssuedOutputReceipt } from './endpoint-work';
import type { EvidencePage } from './evidence-reader';
import type { NativeAnalysisEvidence } from './native-analysis-evidence';
import {
  nativeAnalysisContexts,
  nativeEvidenceEntries,
} from './native-analysis-payload';
import type { GeneratedGraphPreparationState } from './prepare-state';
import type { ProducerBuildReceipt } from './producer-receipt';
import {
  compilationActivityDigest,
  compilationRequestOwners,
  hasCurrentFrameworkWork,
  hasCurrentSupplementalWork,
  type SourceCompletenessSeal,
  sourceCompletenessSeal,
} from './source-completeness-seal';
import {
  freezeSourceTopology,
  readTopologyManifest,
  type TopologyManifest,
} from './topology-manifest';
import type { DependencyAnalysisResult, PreparedTsconfigGraph } from './types';

type Endpoint = TopologyManifest['endpoints'][number];
interface CandidateCompletenessSeal {
  readonly analysis: DependencyAnalysisResult;
  readonly source: SourceCompletenessSeal;
  readonly configs: ReadonlySet<string>;
  readonly scope: ReadonlySet<string>;
  readonly candidateDigest: string;
  readonly endpoints: ReadonlyMap<string, Endpoint>;
  readonly pages: readonly EvidencePage[];
  readonly checkOwners: ReadonlyMap<string, string>;
  readonly checkPages: ReadonlyMap<string, string>;
  readonly outputReceipts: ReadonlyMap<string, string>;
  readonly mappingReceipts: ReadonlyMap<string, string | undefined>;
  readonly activity: ReadonlyMap<string, string>;
  readonly requestOwners: ReadonlyMap<string, string>;
  readonly handoff?: SvelteHandoffSeal;
}

type PageInventory = Omit<
  CandidateCompletenessSeal,
  'activity' | 'requestOwners'
>;

export interface ExecutionCompilationObservations {
  readonly conflicts: readonly string[];
  readonly missing: readonly string[];
}

// A verified closure can still contain conflicts or lack prerequisites.
export type ExecutionEvidence =
  | {
      readonly verified: boolean;
      readonly observations: ExecutionCompilationObservations;
    }
  | { readonly verified: false; readonly observations?: undefined };

export interface RemoteExecutionCompletenessVerifier {
  readonly desiredRevision: string;
  verifyExecution(
    closure: {
      readonly configs: readonly string[];
      readonly executedConfigs: readonly string[];
      readonly inputs: readonly string[];
      readonly projects?: readonly object[];
      readonly references: readonly object[];
    },
    invocation: {
      readonly checkerFamily?: string;
      readonly checkerName?: string;
      readonly configPath: string;
      readonly sourceConfigPath?: string;
    },
  ): Promise<ExecutionEvidence>;
}

const candidates = new WeakMap<CandidateBuildPlan, CandidateCompletenessSeal>();
const graphs = new WeakMap<PreparedTsconfigGraph, DependencyAnalysisResult>();
const graphPlans = new WeakMap<ArtifactPlan, PreparedTsconfigGraph>();
const remoteVerifiers = new WeakMap<
  PreparedTsconfigGraph,
  RemoteExecutionCompletenessVerifier
>();
const remotePlanRevisions = new WeakMap<ArtifactPlan, string>();

export function registerRemoteCompletenessVerifier(
  graph: PreparedTsconfigGraph,
  verifier: RemoteExecutionCompletenessVerifier,
): void {
  remoteVerifiers.set(graph, verifier);
  remotePlanRevisions.set(graph.artifactPlan, verifier.desiredRevision);
  const auxiliaryArtifacts = graph.auxiliaryArtifacts ?? [];
  for (const auxiliary of auxiliaryArtifacts) {
    remotePlanRevisions.set(auxiliary.plan, auxiliary.plan.desiredRevision);
  }
}

const preparations = new WeakMap<
  GeneratedGraphPreparationState,
  CandidateBuildPlan
>();
const executionProofs = new WeakMap<ExecutionClosure, ExecutionProof>();
const executionCandidates = new WeakMap<CandidateBuildPlan, ExecutionBinding>();

const bytesDigest = (text: string) =>
  createHash('sha256').update(text).digest('hex');

export async function sealCandidateCompleteness(
  state: GeneratedGraphPreparationState,
  receipt: ProducerBuildReceipt | undefined,
): Promise<string | undefined> {
  const analysis = state.dependencyAnalysis;
  const legacy = analysis.outcome!.buildAdmission.state;
  let reason: string | undefined;
  if (legacy === 'admitted') {
    try {
      const candidate = analysis.candidate!;
      candidates.delete(candidate);
      preparations.delete(state);
      const inventory = collectCandidatePages(state, receipt, candidate);
      const isVerified = await areVerifiedPages(
        analysis,
        inventory,
        inventory.scope,
        'candidate',
        () => {
          if (
            !hasCurrentFrameworkWork(inventory.source) ||
            !hasCurrentSupplementalWork(
              inventory.source,
              analysis.supplementalAssessments,
            )
          )
            return false;
          if (
            workflowMode() === 'active' &&
            sealCompilationProjection(candidate) === undefined
          )
            throw new Error('The candidate compilation projection is missing.');
          candidates.set(candidate, bindActivity(inventory));
          preparations.set(state, candidate);
          return true;
        },
      );
      if (!isVerified)
        reason =
          'Evidence pages do not match the required source and output work.';
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  shadowComparison('candidate-seal', reason === undefined);
  return reason;
}

function collectCandidatePages(
  state: GeneratedGraphPreparationState,
  receipt: ProducerBuildReceipt | undefined,
  candidate: CandidateBuildPlan,
): PageInventory {
  const analysis = state.dependencyAnalysis;
  const source = sourceCompletenessSeal(analysis);
  if (
    source === undefined ||
    source.topology !== freezeSourceTopology(state.checkerOwnershipPlan) ||
    source.coverageVersion !== state.sourceConfigCoverage?.inputVersion
  )
    throw new Error('Source completeness is unavailable.');
  const manifest = readTopologyManifest(state);
  const configs = new Set(
    manifest.sources
      .filter(
        (item) =>
          state.purpose === 'complete' ||
          (item.finalOwner !== undefined &&
            isBuildCapablePreset(item.finalOwner)),
      )
      .map((item) => item.configPath),
  );
  const picked = new Set(candidate.configPaths);
  if (
    picked.size !== candidate.configPaths.length ||
    picked.size !== configs.size ||
    !picked.isSubsetOf(configs)
  )
    throw new Error('The build candidate omits or adds source configurations.');
  const endpoints = new Map(
    manifest.endpoints.map((endpoint) => [endpoint.path, endpoint]),
  );
  const files = state.writeContext.files;
  const { outputReceipts, mappingReceipts, handoff } = checkCandidateEndpoints(
    manifest,
    state,
    endpoints,
    source,
    receipt,
  );
  const checkOwners = new Map(
    manifest.endpoints
      .filter((endpoint) => endpoint.kind === 'check')
      .map((endpoint) => [endpoint.path, endpoint.sourceConfig]),
  );
  const checkPages = new Map<string, string>();
  const observedChecks =
    handoff?.checks ?? new Map<string, readonly EvidencePage[]>();
  for (const [path, pages] of observedChecks)
    for (const page of pages) checkPages.set(page.contextId, path);
  const { outputs: outputPages } = endpointCompletions(analysis);
  for (const endpoint of manifest.endpoints) {
    const text = files.get(endpoint.path);
    if (text === undefined || bytesDigest(text) !== endpoint.digest)
      throw new Error(`Staged endpoint changed ${endpoint.path}`);
  }
  const pages = [
    ...source.pages,
    ...outputPages
      .values()
      .flatMap((work) => (work === null ? [] : [work.page])),
    ...observedChecks.values().toArray().flat(),
  ];
  return {
    analysis,
    source,
    configs,
    scope: new Set([
      ...source.topology.sources.map((item) => item.configPath),
      ...outputReceipts.keys(),
      ...checkOwners.keys(),
    ]),
    endpoints,
    pages: Object.freeze(pages),
    checkOwners,
    checkPages,
    candidateDigest: analysisHash(candidate),
    outputReceipts,
    mappingReceipts,
    handoff,
  };
}

function bindActivity(inventory: PageInventory): CandidateCompletenessSeal {
  const { analysis, checkOwners, source } = inventory;
  const requestOwners = compilationRequestOwners(analysis, checkOwners);
  if (
    (analysis.inactiveDeclarationRequests ?? []).some(
      (id) => !requestOwners.has(id),
    )
  )
    throw new Error('Inactive request ownership is unavailable.');
  return {
    ...inventory,
    requestOwners,
    activity: new Map(
      source.topology.sources.map(({ configPath }) => [
        configPath,
        compilationActivityDigest(analysis, requestOwners, configPath),
      ]),
    ),
  };
}

async function areVerifiedPages(
  analysis: DependencyAnalysisResult,
  seal: PageInventory,
  scope: ReadonlySet<string>,
  purpose: 'candidate' | 'execution',
  isValid: () => boolean,
): Promise<boolean> {
  const pages = pagesInScope(seal, scope);
  return seal.source.reader.verify(
    { pages, purpose },
    (view) =>
      areRequiredPagesPresent(analysis, seal, pages, scope, (page, entry) =>
        view.matches(page, entry),
      ) && isValid(),
  );
}

function evidenceEndpoint(
  seal: PageInventory,
  input: { config: string; sourceConfig?: string },
): string {
  return input.sourceConfig !== undefined &&
    seal.checkOwners.has(input.sourceConfig)
    ? input.sourceConfig
    : input.config;
}

function pagesInScope(
  seal: PageInventory,
  scope: ReadonlySet<string>,
): EvidencePage[] {
  return seal.pages.filter((page) =>
    scope.has(seal.checkPages.get(page.contextId) ?? page.endpoint),
  );
}

function areRequiredPagesPresent(
  analysis: DependencyAnalysisResult,
  seal: PageInventory,
  pages: readonly EvidencePage[],
  scope: ReadonlySet<string>,
  isBound: (page: EvidencePage, entry: NativeAnalysisEvidence) => boolean,
): boolean {
  const expected = new Map(pages.map((page) => [page.contextId, page]));
  if (expected.size !== pages.length) return false;
  const entries = nativeEvidenceEntries(analysis);
  for (const entry of entries) {
    for (const context of nativeAnalysisContexts(entry)) {
      if (!scope.has(evidenceEndpoint(seal, context.inputs))) continue;
      const page = expected.get(context.id);
      if (page === undefined || !isBound(page, entry)) return false;
      expected.delete(context.id);
    }
  }
  return expected.size === 0;
}

export function bindCandidateCompleteness(
  graph: PreparedTsconfigGraph,
  state: GeneratedGraphPreparationState,
): void {
  graphPlans.set(graph.artifactPlan, graph);
  const auxiliaries = graph.auxiliaryArtifacts ?? [];
  for (const auxiliary of auxiliaries) graphPlans.set(auxiliary.plan, graph);
  const analysis = graph.dependencyAnalysis;
  if (
    analysis?.candidate === undefined ||
    analysis !== state.dependencyAnalysis ||
    preparations.get(state) !== analysis.candidate
  )
    return;
  graphs.set(graph, analysis);
  const source = sourceCompletenessSeal(analysis);
  if (source) notifyGraph('buildEnd', graph.purpose, source);
}

export function hasMaterializationCompleteness(
  initial: ArtifactPlan,
  selected: ArtifactPlan,
): boolean {
  const remoteRevision =
    remotePlanRevisions.get(selected) ?? remotePlanRevisions.get(initial);
  if (remoteRevision !== undefined) {
    return selected.desiredRevision === remoteRevision;
  }
  const graph = graphPlans.get(selected) ?? graphPlans.get(initial);
  if (graph === undefined) return true;
  if (
    graph.artifactPlan !== selected &&
    !(
      selected.desiredRevision === initial.desiredRevision &&
      graph.auxiliaryArtifacts?.some(({ plan }) => plan === initial)
    )
  )
    return false;
  const analysis = graphs.get(graph);
  const candidate = analysis?.candidate;
  const seal = candidate && candidates.get(candidate);
  if (
    !analysis ||
    !candidate ||
    !seal ||
    graph.dependencyAnalysis !== analysis ||
    analysis.outcome?.buildAdmission.state !== 'admitted' ||
    analysis.referenceValidation?.state !== 'admitted' ||
    seal.source.coverageVersion !== graph.sourceConfigCoverage?.inputVersion ||
    freezeSourceTopology(graph.ownershipPlan) !== seal.source.topology ||
    !isCompilationComplete(analysis, candidate, seal.configs)
  )
    return false;
  for (const [path, endpoint] of seal.endpoints) {
    const text = graph.generatedFiles.get(path);
    if (text === undefined || bytesDigest(text) !== endpoint.digest)
      return false;
  }
  return areEndpointReceiptsCurrent(graph, analysis, seal);
}

export function hasSealedCandidate(
  state: GeneratedGraphPreparationState,
): boolean {
  const analysis = state.dependencyAnalysis;
  const candidate = preparations.get(state);
  try {
    return (
      candidate !== undefined &&
      analysis.candidate === candidate &&
      isCompilationComplete(analysis, candidate, new Set(candidate.configPaths))
    );
  } catch {
    return false;
  }
}

interface Invocation {
  readonly configPath: string;
  readonly sourceConfigPath?: string;
  readonly checkerFamily?: string;
  readonly checkerName?: string;
}

interface ExecutionClosure {
  readonly executedConfigs: ReadonlySet<string>;
  readonly configs: ReadonlySet<string>;
  readonly inputs: ReadonlySet<string>;
  readonly references: readonly object[];
  readonly projects?: readonly object[];
}

interface ExecutionProof {
  readonly graph: PreparedTsconfigGraph;
  readonly invocation: Invocation;
  readonly analysis: DependencyAnalysisResult;
  readonly original: CandidateBuildPlan;
  readonly invocationDigest: string;
  readonly closureDigest: string;
  readonly scope: ReadonlySet<string>;
  readonly configs: ReadonlySet<string>;
}

interface ExecutionBinding extends ExecutionProof {
  readonly digest: string;
}

export async function isExecutionComplete(
  graph: PreparedTsconfigGraph,
  closure: ExecutionClosure,
  invocation: Invocation,
  onEvidence?: (remote?: ExecutionEvidence) => undefined,
): Promise<boolean> {
  executionProofs.delete(closure);
  const remote = remoteVerifiers.get(graph);
  if (remote !== undefined) {
    const reply = await remote.verifyExecution(
      {
        configs: [...closure.configs],
        executedConfigs: [...closure.executedConfigs],
        inputs: [...closure.inputs],
        projects: closure.projects,
        references: closure.references,
      },
      invocation,
    );
    const observations = reply.observations;
    if (
      typeof reply.verified !== 'boolean' ||
      (observations === undefined
        ? reply.verified
        : [observations.conflicts, observations.missing].some(
            (rows) =>
              !Array.isArray(rows) ||
              rows.some((row) => typeof row !== 'string'),
          ))
    )
      throw new Error('Invalid execution evidence.');
    onEvidence?.(reply);
    return reply.verified;
  }
  const analysis = graphs.get(graph);
  if (
    analysis === undefined ||
    graph.dependencyAnalysis !== analysis ||
    analysis.candidate === undefined
  )
    return false;
  const candidate = analysis.candidate;
  const seal = candidates.get(candidate);
  if (
    seal === undefined ||
    seal.candidateDigest !== analysisHash(analysis.candidate) ||
    seal.source.coverageVersion !== graph.sourceConfigCoverage?.inputVersion
  )
    return false;
  try {
    const scope = executionScope(graph, seal, closure, invocation);
    if (scope === undefined) return false;
    const closureFingerprint = executionClosureDigest(closure);
    const invocationDigest = analysisHash(invocation);
    return await areVerifiedPages(analysis, seal, scope, 'execution', () => {
      if (
        seal.candidateDigest !== analysisHash(candidate) ||
        !areActivitiesCurrent(analysis, seal, scope) ||
        !areEndpointReceiptsCurrent(graph, analysis, seal, scope, closure) ||
        sourceCompletenessSeal(analysis) !== seal.source ||
        seal.source.coverageVersion !==
          graph.sourceConfigCoverage?.inputVersion ||
        freezeSourceTopology(graph.ownershipPlan) !== seal.source.topology ||
        !hasCurrentFrameworkWork(seal.source, scope) ||
        !hasCurrentSupplementalWork(
          seal.source,
          analysis.supplementalAssessments,
          scope,
        ) ||
        graph.dependencyAnalysis !== analysis ||
        analysis.candidate !== candidate ||
        closureFingerprint !== executionClosureDigest(closure) ||
        invocationDigest !== analysisHash(invocation)
      )
        return false;
      if (workflowMode() === 'active') {
        executionProofs.set(
          closure,
          Object.freeze({
            graph,
            invocation,
            analysis,
            original: candidate,
            invocationDigest,
            scope,
            configs: new Set(closure.configs),
            closureDigest: closureFingerprint,
          }),
        );
      }
      onEvidence?.();
      return true;
    });
  } catch {
    executionProofs.delete(closure);
    return false;
  }
}

function executionClosureDigest(closure: ExecutionClosure): string {
  return analysisHash([
    [...closure.executedConfigs],
    [...closure.configs],
    [...closure.inputs],
    closure.references,
    closure.projects,
  ]);
}

export function inheritExecutionCompleteness(
  graph: PreparedTsconfigGraph,
  closure: ExecutionClosure,
  invocation: Invocation | undefined,
  candidate: CandidateBuildPlan,
): void {
  const proof = executionProofs.get(closure);
  executionProofs.delete(closure);
  if (
    proof?.graph === graph &&
    proof.invocation === invocation &&
    graph.dependencyAnalysis === proof.analysis &&
    proof.analysis.candidate === proof.original &&
    proof.invocationDigest === analysisHash(invocation) &&
    proof.closureDigest === executionClosureDigest(closure) &&
    sealCompilationProjection(candidate) !== undefined
  )
    executionCandidates.set(candidate, {
      ...proof,
      digest: analysisHash(candidate),
    });
}

function isCompilationBound(
  analysis: DependencyAnalysisResult,
  candidate: CandidateBuildPlan,
): boolean {
  const original = candidates.get(candidate);
  const execution = executionCandidates.get(candidate);
  return (
    (original?.analysis === analysis && analysis.candidate === candidate) ||
    (execution?.analysis === analysis &&
      analysis.candidate === execution.original)
  );
}

export function isCompilationComplete(
  analysis: DependencyAnalysisResult,
  candidate: CandidateBuildPlan,
  configs: ReadonlySet<string>,
): boolean {
  if (!isCompilationBound(analysis, candidate)) return false;
  const execution = executionCandidates.get(candidate);
  const original = execution?.original ?? candidate;
  const seal = candidates.get(original);
  if (seal === undefined) return false;
  const expectedConfigs = execution?.configs ?? seal.configs;
  const scope = execution?.scope ?? seal.scope;
  return (
    sourceCompletenessSeal(analysis) === seal.source &&
    hasCurrentFrameworkWork(seal.source, execution?.scope) &&
    hasCurrentSupplementalWork(
      seal.source,
      analysis.supplementalAssessments,
      execution?.scope,
    ) &&
    seal.candidateDigest === analysisHash(original) &&
    (execution === undefined || execution.digest === analysisHash(candidate)) &&
    expectedConfigs.size === configs.size &&
    configs.isSubsetOf(expectedConfigs) &&
    areActivitiesCurrent(analysis, seal, scope) &&
    areRequiredPagesPresent(
      analysis,
      seal,
      pagesInScope(seal, scope),
      scope,
      (page, entry) => seal.source.reader.isBound(page, entry),
    )
  );
}

export function qualifiedCompilationFacts(
  analysis: DependencyAnalysisResult,
  candidate: CandidateBuildPlan,
):
  | {
      candidate: CandidateBuildPlan;
      entries: NativeAnalysisEvidence[];
      hasCurrentActivity: boolean;
    }
  | undefined {
  const original = analysis.candidate;
  if (original === undefined) return undefined;
  const seal = candidates.get(original);
  if (
    seal?.analysis !== analysis ||
    sourceCompletenessSeal(analysis) !== seal.source
  )
    return undefined;
  const execution = executionCandidates.get(candidate);
  const qualifiedCandidate =
    candidate === original || execution?.original === original
      ? candidate
      : original;
  if (
    qualifiedCandidate !== candidate &&
    analysisHash(candidate) !== seal.candidateDigest
  )
    return undefined;
  const scope = execution?.scope ?? seal.scope;
  const pages = new Map(seal.pages.map((page) => [page.contextId, page]));
  const qualified = new Map<string, NativeAnalysisEvidence | null>();
  const entries = nativeEvidenceEntries(analysis);
  for (const entry of entries) {
    const [context] = nativeAnalysisContexts(entry);
    if (
      context === undefined ||
      !scope.has(evidenceEndpoint(seal, context.inputs))
    )
      continue;
    const page = pages.get(context.id);
    if (qualified.has(context.id)) qualified.set(context.id, null);
    else if (page !== undefined && seal.source.reader.isBound(page, entry))
      qualified.set(context.id, entry);
  }
  return {
    candidate: qualifiedCandidate,
    entries: qualified
      .values()
      .filter((entry) => entry !== null)
      .toArray(),
    hasCurrentActivity: areActivitiesCurrent(analysis, seal, scope),
  };
}

function areActivitiesCurrent(
  analysis: DependencyAnalysisResult,
  seal: CandidateCompletenessSeal,
  scope: ReadonlySet<string>,
): boolean {
  const inactive = analysis.inactiveDeclarationRequests ?? [];
  if (inactive.some((id) => !seal.requestOwners.has(id))) return false;
  for (const path of scope) {
    const activity = seal.activity.get(path);
    if (
      activity !== undefined &&
      activity !== compilationActivityDigest(analysis, seal.requestOwners, path)
    )
      return false;
  }
  return true;
}

function executionScope(
  graph: PreparedTsconfigGraph,
  seal: CandidateCompletenessSeal,
  closure: ExecutionClosure,
  invocation: Invocation,
): Set<string> | undefined {
  const reached = new Set<string>();
  const invokedSources = new Set<string>();
  const pending = [invocation.configPath];
  if (invocation.checkerFamily !== undefined) {
    const source = graph.governedSources
      .values()
      .flatMap((units) => units.values())
      .find(
        (unit) =>
          unit.configPath === invocation.sourceConfigPath &&
          unit.frameworkCapabilities.some(
            (capability) =>
              capability.family === invocation.checkerFamily &&
              (capability.executionConfigPath ?? unit.configPath) ===
                invocation.configPath,
          ),
      );
    if (source === undefined) return undefined;
    invokedSources.add(source.configPath);
    if (invocation.configPath === source.configPath) {
      pending.pop();
      reached.add(source.configPath);
    }
  }
  while (pending.length > 0) {
    const path = pending.pop()!;
    if (reached.has(path)) continue;
    const endpoint = seal.endpoints.get(path);
    const bytes = graph.generatedFiles.get(path);
    if (
      endpoint === undefined ||
      bytes === undefined ||
      bytesDigest(bytes) !== endpoint.digest
    )
      return undefined;
    if (
      path === invocation.configPath &&
      endpoint.checkerName !== invocation.checkerName
    )
      return undefined;
    if (endpoint.kind !== 'root') invokedSources.add(endpoint.sourceConfig);
    reached.add(path);
    pending.push(...endpoint.references);
  }
  const isIncomplete =
    reached.size !== closure.executedConfigs.size ||
    !closure.executedConfigs.values().every((path) => reached.has(path)) ||
    invokedSources.size !== closure.configs.size ||
    !closure.configs.values().every((source) => invokedSources.has(source));
  if (isIncomplete) return undefined;
  const scope = invokedSources.union(reached);
  if (invocation.checkerFamily !== undefined)
    includeFrameworkInputOwners(graph, invokedSources, scope);
  return scope;
}

function includeFrameworkInputOwners(
  graph: PreparedTsconfigGraph,
  invokedSources: ReadonlySet<string>,
  scope: Set<string>,
): void {
  const inputs = new Set<string>();
  const units = () =>
    graph.governedSources.values().flatMap((group) => group.values());
  for (const unit of units())
    if (
      invokedSources.has(unit.configPath) &&
      unit.frameworkCapabilities.length > 0
    )
      frameworkExecutionInputs(unit).appendPathsTo(inputs);
  for (const unit of units())
    if (unit.ownedFileNames.some((file) => inputs.has(file)))
      scope.add(unit.configPath);
}

function areEndpointReceiptsCurrent(
  graph: PreparedTsconfigGraph,
  analysis: DependencyAnalysisResult,
  seal: CandidateCompletenessSeal,
  scope?: ReadonlySet<string>,
  closure?: ExecutionClosure,
): boolean {
  const output = Map.groupBy(
    graph.outputProjections ?? [],
    (receipt) => receipt.generatedConfig,
  );
  const mapping = Map.groupBy(
    analysis.declarationValidation?.receipts ?? [],
    (receipt) => receipt.generatedConfig,
  );
  if (analysis.declarationValidation?.state !== 'admitted') return false;
  const paths =
    scope ??
    new Set([...seal.endpoints.keys(), ...output.keys(), ...mapping.keys()]);
  for (const path of paths) {
    const outputReceipts = output.get(path);
    if (
      !isCurrentReceipt(seal.outputReceipts.get(path), outputReceipts) ||
      !isCurrentReceipt(seal.mappingReceipts.get(path), mapping.get(path))
    )
      return false;
    const receipt = outputReceipts?.[0];
    if (
      receipt !== undefined &&
      (seal.source.roleByConfig.get(receipt.sourceConfig) === 'vue' ||
        receipt.equivalence !== undefined) &&
      !isIssuedOutputReceipt(analysis, receipt)
    )
      return false;
  }
  if (seal.handoff === undefined)
    return graph.producerBuildReceipt === undefined;
  return (
    graph.producerBuildReceipt === seal.handoff.receipt &&
    seal.handoff.mirrors.every((mirror) => {
      if (
        closure &&
        !paths.has(mirror.source) &&
        !closure.inputs.has(mirror.path)
      )
        return true;
      const bytes = graph.generatedFiles.get(mirror.path);
      return bytes !== undefined && bytesDigest(bytes) === mirror.digest;
    })
  );
}

function isCurrentReceipt(
  expected: string | undefined,
  observed: readonly unknown[] | undefined,
): boolean {
  return expected === undefined
    ? observed === undefined
    : observed?.length === 1 && analysisHash(observed[0]) === expected;
}
