import { analysisHash } from '#utils/analysis-hash';
import { createHash } from 'node:crypto';
import {
  endpointCompletions,
  isIssuedOutputReceipt,
  svelteHandoffWork,
} from './endpoint-work';
import type { EvidencePage } from './evidence-reader';
import { implementationReferenceInputs } from './implementation-reference-mapping';
import type { GeneratedGraphPreparationState } from './prepare-state';
import type { ProducerBuildReceipt } from './producer-receipt';
import type { SourceCompletenessSeal } from './source-completeness-seal';
import { svelteCheckConfigPath } from './svelte-check-config';
import { createSvelteDeclarationBindings } from './svelte-consumer-view';
import type { TopologyManifest } from './topology-manifest';
import type { DependencyAnalysisResult, PreparedTsconfigGraph } from './types';

type Endpoint = TopologyManifest['endpoints'][number];

export interface SvelteHandoffSeal {
  readonly receipt: ProducerBuildReceipt;
  readonly mirrors: readonly { path: string; source: string; digest: string }[];
  readonly checks: ReadonlyMap<string, readonly EvidencePage[]>;
}

const bytesDigest = (text: string) =>
  createHash('sha256').update(text).digest('hex');

export function checkCandidateEndpoints(
  manifest: TopologyManifest,
  state: GeneratedGraphPreparationState,
  endpoints: ReadonlyMap<string, Endpoint>,
  source: SourceCompletenessSeal,
  receipt: ProducerBuildReceipt | undefined,
): {
  outputReceipts: ReadonlyMap<string, string>;
  mappingReceipts: ReadonlyMap<string, string | undefined>;
  handoff: SvelteHandoffSeal | undefined;
} {
  const projects = state.projectsByChecker
    .values()
    .flatMap((group) => group.values())
    .toArray();
  const outputProjections = projects.flatMap(
    (project) => project.outputProjections ?? [],
  );
  return {
    outputReceipts: checkedOutputs(
      requiredOutputs(projects, endpoints, state.outputSelection),
      outputProjections,
      source,
      state.dependencyAnalysis,
    ),
    mappingReceipts: checkedMappings(manifest, state),
    handoff: checkedHandoff(state, receipt, endpoints),
  };
}

function requiredOutputs(
  projects: Iterable<{
    outputOptions?: unknown;
    configPath: string;
    outputConfigPath: string;
  }>,
  endpoints: ReadonlyMap<string, Endpoint>,
  selection: GeneratedGraphPreparationState['outputSelection'],
): Endpoint[] {
  const required = [] as Endpoint[];
  for (const project of projects) {
    if (
      selection !== undefined &&
      !selection.sourceConfigPaths.has(project.configPath)
    )
      continue;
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
    (selection !== undefined &&
      required.length !== selection.sourceConfigPaths.size) ||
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
  const { outputs, outputReceipts } = endpointCompletions(analysis);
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
        !isIssuedOutputReceipt(analysis, receipt) ||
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
      (family === 'vue' && !isIssuedOutputReceipt(analysis, receipt))
    ) {
      throw new Error(`Unqualified output adapter receipt ${endpoint.path}`);
    }
    accepted.set(endpoint.path, analysisHash(receipt));
  }
  if (
    accepted.size !== required.length ||
    accepted.size !== receipts.length ||
    outputs.keys().some((path) => !accepted.has(path)) ||
    outputReceipts.keys().some((path) => !accepted.has(path))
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
  const { declarations } = endpointCompletions(analysis);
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
): SvelteHandoffSeal | undefined {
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
  const primary = state.primaryProjectsByChecker.get('svelte-check') ?? [];
  const expected = primary.filter(
    (project) => project.frameworkPromotion?.checker !== 'svelte-check',
  );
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
  const completions = svelteHandoffWork(view);
  const checkPages = new Map<string, readonly EvidencePage[]>();
  for (const check of checks) {
    const observed = completions.get(check.path);
    const bytes = state.writeContext.files.get(check.path);
    if (
      bytes === undefined ||
      observed?.source !== check.sourceConfig ||
      observed.staged !== analysisHash(bytes)
    )
      throw new Error(`Svelte check work is incomplete: ${check.path}`);
    checkPages.set(
      check.path,
      Object.freeze(observed.pages.values().toArray()),
    );
  }
  if (checkPages.size !== completions.size)
    throw new Error('Svelte check work does not match the staged endpoints.');
  const bindings = createSvelteDeclarationBindings(
    receipt,
    state.writeContext.rootDir,
  );
  if (bindings.size !== view.bindings.size)
    throw new Error('Incomplete Svelte declaration handoff.');
  const mirrors = Array.from(bindings, ([path, binding]) => {
    const bytes = state.writeContext.files.get(path);
    const projected = view.bindings.get(path);
    if (
      bytes === undefined ||
      bytes !== binding.content ||
      view.files.get(path) !== bytes ||
      (projected !== binding &&
        analysisHash(projected) !== analysisHash(binding))
    )
      throw new Error(`Incomplete Svelte declaration handoff ${path}`);
    return Object.freeze({
      path,
      source: binding.sourceConfig,
      digest: bytesDigest(bytes),
    });
  });
  return Object.freeze({
    receipt,
    mirrors: Object.freeze(mirrors),
    checks: checkPages,
  });
}
