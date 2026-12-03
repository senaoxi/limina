import { analysisHash } from '#utils/analysis-hash';
import { shadowComparison } from '#utils/workflow-mode';
import { createHash } from 'node:crypto';
import { frameworkExecutionInputs } from '../analysis-cache/framework-execution-inputs';
import type { CandidateBuildPlan } from './analysis-admission';
import type { EvidencePage } from './evidence-reader';
import { implementationReferenceInputs } from './implementation-reference-mapping';
import { nativeAnalysisContexts } from './native-analysis-payload';
import type { GeneratedGraphPreparationState } from './prepare-state';
import type { ProducerBuildReceipt } from './producer-receipt';
import { shadowEndpointCompletions } from './shadow-endpoint-work';
import {
  compilationActivityDigest,
  compilationRequestOwners,
  type SourceCompletenessSeal,
  sourceCompletenessSeal,
} from './source-completeness-seal';
import { svelteCheckConfigPath } from './svelte-check-config';
import { createSvelteDeclarationBindings } from './svelte-consumer-view';
import {
  readTopologyManifest,
  type TopologyManifest,
} from './topology-manifest';
import type { DependencyAnalysisResult, PreparedTsconfigGraph } from './types';

type Endpoint = TopologyManifest['endpoints'][number];
type Admission = 'admitted' | 'denied' | 'unavailable';

interface CandidateCompletenessSeal {
  readonly source: SourceCompletenessSeal;
  readonly candidateDigest: string;
  readonly endpoints: ReadonlyMap<string, Endpoint>;
  readonly pages: readonly EvidencePage[];
  readonly outputReceipts: ReadonlyMap<string, string>;
  readonly mappingReceipts: ReadonlyMap<string, string | undefined>;
  readonly activity: ReadonlyMap<string, string>;
  readonly requestOwners: ReadonlyMap<string, string>;
  readonly handoff?: {
    readonly receipt: ProducerBuildReceipt;
    readonly mirrors: readonly {
      path: string;
      source: string;
      digest: string;
    }[];
  };
}

const candidates = new WeakMap<CandidateBuildPlan, CandidateCompletenessSeal>();
const graphs = new WeakMap<PreparedTsconfigGraph, DependencyAnalysisResult>();

const bytesDigest = (text: string) =>
  createHash('sha256').update(text).digest('hex');

export async function sealCandidateCompleteness(
  state: GeneratedGraphPreparationState,
  receipt: ProducerBuildReceipt | undefined,
): Promise<void> {
  const analysis = state.dependencyAnalysis;
  const legacy = analysis.outcome!.buildAdmission.state;
  let shadow: Admission = legacy;
  if (legacy === 'admitted') {
    try {
      const candidate = analysis.candidate!;
      candidates.delete(candidate);
      const seal = collectCandidateSeal(state, receipt, candidate);
      if (
        await areVerifiedPages(
          analysis,
          seal.source,
          seal.pages,
          new Set([
            ...seal.source.topology.sources.map((source) => source.configPath),
            ...seal.outputReceipts.keys(),
          ]),
        )
      )
        candidates.set(candidate, seal);
      else shadow = 'unavailable';
    } catch {
      shadow = 'unavailable';
    }
  }
  shadowComparison('candidate-seal', shadow === legacy);
}

function collectCandidateSeal(
  state: GeneratedGraphPreparationState,
  receipt: ProducerBuildReceipt | undefined,
  candidate: CandidateBuildPlan,
): CandidateCompletenessSeal {
  const analysis = state.dependencyAnalysis;
  const source = sourceCompletenessSeal(analysis);
  if (
    source === undefined ||
    source.coverageVersion !== state.sourceConfigCoverage?.inputVersion
  )
    throw new Error('Source completeness is unavailable.');
  const manifest = readTopologyManifest(state);
  const endpoints = new Map(
    manifest.endpoints.map((endpoint) => [endpoint.path, endpoint]),
  );
  const files = state.writeContext.files;
  const outputProjects = state.projectsByChecker
    .values()
    .flatMap((projects) => projects.values())
    .toArray();
  const outputProjections = outputProjects.flatMap(
    (project) => project.outputProjections ?? [],
  );
  const outputs = requiredOutputs(outputProjects, endpoints);
  const outputReceipts = checkedOutputs(
    outputs,
    outputProjections,
    source,
    analysis,
  );
  const mappingReceipts = checkedMappings(manifest, state);
  const handoff = checkedHandoff(state, receipt, endpoints);
  const { outputs: outputPages } = shadowEndpointCompletions(analysis);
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
  ];
  const requestOwners = compilationRequestOwners(analysis);
  if (
    (analysis.inactiveDeclarationRequests ?? []).some(
      (id) => !requestOwners.has(id),
    )
  )
    throw new Error('Inactive request ownership is unavailable.');
  return {
    source,
    endpoints,
    pages: Object.freeze(pages),
    candidateDigest: analysisHash(candidate),
    outputReceipts,
    mappingReceipts,
    activity: new Map(
      manifest.sources.map(({ configPath }) => [
        configPath,
        compilationActivityDigest(analysis, requestOwners, configPath),
      ]),
    ),
    requestOwners,
    handoff,
  };
}

function requiredOutputs(
  projects: Iterable<{
    outputOptions?: unknown;
    configPath: string;
    outputConfigPath: string;
  }>,
  endpoints: ReadonlyMap<string, Endpoint>,
): Endpoint[] {
  const required = [] as Endpoint[];
  for (const project of projects) {
    if (!project.outputOptions) continue;
    const endpoint = endpoints.get(project.outputConfigPath);
    if (
      endpoint?.kind !== 'output' ||
      endpoint.sourceConfig !== project.configPath
    )
      throw new Error(
        `Missing configured output endpoint ${project.outputConfigPath}`,
      );
    required.push(endpoint);
  }
  if (
    required.length !==
    endpoints
      .values()
      .filter((endpoint) => endpoint.kind === 'output')
      .toArray().length
  )
    throw new Error('Output endpoints do not match configured outputs.');
  return required;
}

function checkedOutputs(
  required: readonly Endpoint[],
  receipts: NonNullable<PreparedTsconfigGraph['outputProjections']>,
  source: SourceCompletenessSeal,
  analysis: DependencyAnalysisResult,
): ReadonlyMap<string, string> {
  const accepted = new Map<string, string>();
  const { outputs } = shadowEndpointCompletions(analysis);
  const byEndpoint = Map.groupBy(
    receipts,
    (receipt) => receipt.generatedConfig,
  );
  for (const endpoint of required) {
    const found = byEndpoint.get(endpoint.path);
    const receipt = found?.[0];
    if (found?.length !== 1 || receipt?.sourceConfig !== endpoint.sourceConfig)
      throw new Error(`Missing or duplicate output receipt ${endpoint.path}`);
    const work = outputs.get(endpoint.path);
    const family = source.roleByConfig.get(endpoint.sourceConfig);
    if (family === 'typescript') {
      if (receipt.contextId !== null) {
        if (
          work?.semanticId !== receipt.contextId ||
          work.page.endpoint !== endpoint.path
        )
          throw new Error(`Missing Native output page ${endpoint.path}`);
      } else if (
        work !== undefined ||
        receipt.equivalence === undefined ||
        source.pages.every(
          (page) =>
            page.contextId !== receipt.equivalence!.sourceContextId ||
            page.endpoint !== endpoint.sourceConfig,
        )
      ) {
        throw new Error(`Missing output equivalence ${endpoint.path}`);
      }
    } else if (
      work !== undefined ||
      (family === 'vue' && receipt.vueContextId === undefined)
    ) {
      throw new Error(`Unqualified output adapter receipt ${endpoint.path}`);
    }
    accepted.set(endpoint.path, analysisHash(receipt));
  }
  if (
    accepted.size !== required.length ||
    accepted.size !== receipts.length ||
    outputs.keys().some((path) => !accepted.has(path))
  )
    throw new Error(
      'Output work does not match the configured output endpoints.',
    );
  return accepted;
}

function checkedMappings(
  manifest: TopologyManifest,
  state: GeneratedGraphPreparationState,
): ReadonlyMap<string, string | undefined> {
  const analysis = state.dependencyAnalysis;
  const { declarations } = shadowEndpointCompletions(analysis);
  const validation = analysis.declarationValidation;
  if (validation?.state !== 'admitted')
    throw new Error('Declaration observation is incomplete.');
  const requiredMappings = new Set(
    implementationReferenceInputs(state.dependencyEdges).keys(),
  );
  const decisions = analysis.declarationContexts ?? [];
  for (const decision of decisions) {
    requiredMappings.add(decision.consumerConfig);
    if (decision.selection.state === 'selected')
      requiredMappings.add(decision.selection.config);
  }
  const byEndpoint = Map.groupBy(
    validation.receipts,
    (receipt) => receipt.generatedConfig,
  );
  const accepted = new Map<string, string | undefined>();
  for (const endpoint of manifest.endpoints) {
    if (!['declaration', 'output'].includes(endpoint.kind)) continue;
    const completion = declarations.get(endpoint.path);
    const receipts = byEndpoint.get(endpoint.path) ?? [];
    const [receipt] = receipts;
    const mapping = receipt === undefined ? undefined : analysisHash(receipt);
    const bytes = state.writeContext.files.get(endpoint.path);
    if (
      bytes === undefined ||
      receipts.length > 1 ||
      completion?.sourceConfig !== endpoint.sourceConfig ||
      completion.staged !== analysisHash(bytes) ||
      completion.mapping !== mapping ||
      (receipt !== undefined &&
        (receipt.sourceConfig !== endpoint.sourceConfig ||
          receipt.checker !== endpoint.checkerName ||
          receipt.contextId.length === 0)) ||
      (mapping === undefined && requiredMappings.has(endpoint.sourceConfig))
    )
      throw new Error(`Incomplete declaration validation ${endpoint.path}`);
    accepted.set(endpoint.path, mapping);
  }
  if (
    accepted.size !== declarations.size ||
    byEndpoint.keys().some((path) => !accepted.has(path))
  )
    throw new Error('Declaration work does not match the staged endpoints.');
  return accepted;
}

function checkedHandoff(
  state: GeneratedGraphPreparationState,
  receipt: ProducerBuildReceipt | undefined,
  endpoints: ReadonlyMap<string, Endpoint>,
): CandidateCompletenessSeal['handoff'] {
  const view = state.svelteConsumerView;
  const checks = endpoints
    .values()
    .filter((endpoint) => endpoint.kind === 'check')
    .toArray();
  if (receipt === undefined) {
    if (view !== undefined || checks.length > 0)
      throw new Error('Unbound Svelte handoff.');
    return undefined;
  }
  const expected = state.primaryProjectsByChecker.get('svelte-check') ?? [];
  if (
    view?.receipt !== receipt ||
    checks.length !== expected.length ||
    checks.length !== view.checkFiles.size ||
    expected.some((project) => {
      const path = svelteCheckConfigPath(project.configPath);
      return (
        endpoints.get(path)?.kind !== 'check' ||
        !view.checkFiles.has(path) ||
        view.files.get(path) !== state.writeContext.files.get(path)
      );
    })
  )
    throw new Error('Incomplete Svelte check projection.');
  const bindings = createSvelteDeclarationBindings(
    receipt,
    state.writeContext.rootDir,
  );
  if (bindings.size !== view.bindings.size)
    throw new Error('Incomplete Svelte declaration handoff.');
  const mirrors = Array.from(bindings, ([path, binding]) => {
    const bytes = state.writeContext.files.get(path);
    if (
      bytes === undefined ||
      bytes !== binding.content ||
      view.files.get(path) !== bytes ||
      analysisHash(view.bindings.get(path)) !== analysisHash(binding)
    )
      throw new Error(`Incomplete Svelte declaration handoff ${path}`);
    return Object.freeze({
      path,
      source: binding.sourceConfig,
      digest: bytesDigest(bytes),
    });
  });
  return Object.freeze({ receipt, mirrors: Object.freeze(mirrors) });
}

async function areVerifiedPages(
  analysis: DependencyAnalysisResult,
  source: SourceCompletenessSeal,
  pages: readonly EvidencePage[],
  scope: ReadonlySet<string>,
  purpose: 'candidate' | 'execution' = 'candidate',
): Promise<boolean> {
  const expected = new Map(pages.map((page) => [page.contextId, page]));
  if (expected.size !== pages.length) return false;
  return source.reader.verify({ pages, purpose }, (view) => {
    const observed = new Set<string>();
    const entries = analysis.nativeEvidence ?? [];
    for (const entry of entries) {
      for (const context of nativeAnalysisContexts(entry)) {
        if (!scope.has(context.inputs.config)) continue;
        const page = expected.get(context.id);
        if (
          page === undefined ||
          observed.has(context.id) ||
          !view.matches(page, entry)
        )
          return false;
        observed.add(context.id);
      }
    }
    return observed.size === expected.size;
  });
}

export function bindCandidateCompleteness(graph: PreparedTsconfigGraph): void {
  const analysis = graph.dependencyAnalysis;
  if (analysis?.candidate !== undefined && candidates.has(analysis.candidate))
    graphs.set(graph, analysis);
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
}

export async function isExecutionComplete(
  graph: PreparedTsconfigGraph,
  closure: ExecutionClosure,
  invocation: Invocation,
): Promise<boolean> {
  const analysis = graphs.get(graph);
  if (
    analysis === undefined ||
    graph.dependencyAnalysis !== analysis ||
    analysis.candidate === undefined
  )
    return false;
  const seal = candidates.get(analysis.candidate);
  if (
    seal === undefined ||
    seal.candidateDigest !== analysisHash(analysis.candidate) ||
    seal.source.coverageVersion !== graph.sourceConfigCoverage?.inputVersion
  )
    return false;
  try {
    const scope = executionScope(graph, seal, closure, invocation);
    if (
      scope === undefined ||
      !areExecutionReceiptsCurrent(graph, analysis, seal, scope, closure)
    )
      return false;
    const pages = seal.pages.filter((page) => scope.has(page.endpoint));
    return await areVerifiedPages(
      analysis,
      seal.source,
      pages,
      scope,
      'execution',
    );
  } catch {
    return false;
  }
}

function executionScope(
  graph: PreparedTsconfigGraph,
  seal: CandidateCompletenessSeal,
  closure: ExecutionClosure,
  invocation: Invocation,
): Set<string> | undefined {
  const reached = new Set<string>();
  const sources = new Set<string>();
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
    sources.add(source.configPath);
    invokedSources.add(source.configPath);
    const inputs = new Set<string>();
    frameworkExecutionInputs(source).appendPathsTo(inputs);
    const units = graph.governedSources
      .values()
      .flatMap((units) => units.values());
    for (const unit of units)
      if (unit.ownedFileNames.some((file) => inputs.has(file)))
        sources.add(unit.configPath);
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
  return isIncomplete
    ? undefined
    : sources.union(invokedSources).union(reached);
}

function areExecutionReceiptsCurrent(
  graph: PreparedTsconfigGraph,
  analysis: DependencyAnalysisResult,
  seal: CandidateCompletenessSeal,
  scope: ReadonlySet<string>,
  closure: ExecutionClosure,
): boolean {
  const output = Map.groupBy(
    graph.outputProjections ?? [],
    (receipt) => receipt.generatedConfig,
  );
  const mapping = Map.groupBy(
    analysis.declarationValidation?.receipts ?? [],
    (receipt) => receipt.generatedConfig,
  );
  if (
    analysis.declarationValidation?.state !== 'admitted' ||
    (analysis.inactiveDeclarationRequests ?? []).some(
      (id) => !seal.requestOwners.has(id),
    )
  )
    return false;
  for (const path of scope) {
    const activity = seal.activity.get(path);
    if (
      activity !== undefined &&
      activity !== compilationActivityDigest(analysis, seal.requestOwners, path)
    )
      return false;
    if (
      !isCurrentReceipt(seal.outputReceipts.get(path), output.get(path)) ||
      !isCurrentReceipt(seal.mappingReceipts.get(path), mapping.get(path))
    )
      return false;
  }
  if (seal.handoff === undefined)
    return graph.producerBuildReceipt === undefined;
  return (
    graph.producerBuildReceipt === seal.handoff.receipt &&
    seal.handoff.mirrors.every((mirror) => {
      if (!scope.has(mirror.source) && !closure.inputs.has(mirror.path))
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
