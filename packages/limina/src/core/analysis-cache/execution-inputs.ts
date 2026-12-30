import type { AstroConfigClosureEntry } from '#checkers';
import { workflowMode } from '#utils/workflow-mode';
import type ts from 'typescript';
import type {
  VueConfigClosureEntry,
  VueSemanticToolchainPaths,
} from '../../checker/vue-semantic-types';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type { NativeAnalysisEvidence } from '../build-graph/native-analysis-evidence';
import {
  nativeAnalysisContexts,
  nativeAnalysisInputReceipt,
  nativeEvidenceEntries,
  nativeSummary,
} from '../build-graph/native-analysis-payload';
import type { OutputProjectionReceipt } from '../build-graph/output-projection';
import type {
  AnalyzedTsconfigGraph,
  PreparedTsconfigGraph,
} from '../build-graph/types';
import { AnalysisInputDriftError, type InputDependency } from './contracts';
import type { EpochInputs } from './epoch-inputs';
import { EpochInputReplay } from './epoch-inputs';
import type { NativeAnalysisCache } from './native-cache';
import { recordNativeContextInputReceipt } from './native-context-input-receipt';
import { bindResolutionExecutionInputs } from './resolution-execution-inputs';

export interface RemoteGraphExecutionInputData {
  readonly byGeneratedConfig: ReadonlyMap<
    string,
    {
      readonly paths: readonly string[];
      readonly stagedFiles: readonly string[];
      readonly vuePaths: readonly string[];
    }
  >;
  readonly bySourceConfig: ReadonlyMap<string, readonly string[]>;
  readonly frameworkBySourceConfig: ReadonlyMap<string, readonly string[]>;
  readonly governedSourceConfigs: ReadonlyMap<
    string,
    {
      readonly configClosure: AstroConfigClosureEntry[];
      readonly options: ts.CompilerOptions;
    }
  >;
  readonly svelteConfigClosures: ReadonlyMap<
    string,
    readonly AstroConfigClosureEntry[]
  >;
  readonly vueBySourceConfig: ReadonlyMap<
    string,
    {
      readonly configClosure: readonly VueConfigClosureEntry[];
      readonly inputPaths: readonly string[];
      readonly toolchainPaths: VueSemanticToolchainPaths;
    }
  >;
}

export interface RemoteGraphInputValidator {
  assertGraphStable(): Promise<void>;
  readonly executionInputData?: RemoteGraphExecutionInputData;
  selectScope(options: {
    configs: readonly string[];
    executedConfigs: readonly string[];
    paths: readonly string[];
  }): (
    except?: readonly string[],
    replay?: EpochInputReplay,
  ) => Promise<readonly string[]>;
}

const graphs = new WeakMap<AnalyzedTsconfigGraph, EpochInputs>();
const remoteGraphValidators = new WeakMap<
  PreparedTsconfigGraph,
  RemoteGraphInputValidator
>();
const equivalentOutputs = new WeakMap<
  OutputProjectionReceipt,
  readonly EpochInputs[]
>();

export function registerRemoteGraphInputValidator(
  graph: PreparedTsconfigGraph,
  validator: RemoteGraphInputValidator,
): void {
  remoteGraphValidators.set(graph, validator);
}

export function getRemoteGraphExecutionInputData(
  graph: PreparedTsconfigGraph,
): RemoteGraphExecutionInputData | undefined {
  return remoteGraphValidators.get(graph)?.executionInputData;
}

export function retainEquivalentOutputExecutionInputs(
  receipt: OutputProjectionReceipt,
  inputs: readonly EpochInputs[],
): void {
  equivalentOutputs.set(receipt, inputs);
}

export function hasEquivalentOutputExecutionInputs(
  receipt: OutputProjectionReceipt,
): boolean {
  return equivalentOutputs.has(receipt);
}

export function retainContextExecutionInputs(
  snapshot: NativeEvidenceSnapshot | undefined,
  configPath: string,
  inputs: EpochInputs,
  queries?: {
    cache: NativeAnalysisCache;
    ids: Iterable<string>;
    environment?: readonly InputDependency[];
  },
  stagedFiles?: readonly string[],
): void {
  if (snapshot === undefined) return;
  if (queries !== undefined)
    bindResolutionExecutionInputs(
      inputs,
      queries.cache,
      queries.ids,
      queries.environment,
    );
  inputs.compact();
  recordNativeContextInputReceipt(snapshot, {
    configPath,
    inputs,
    stagedFiles,
  });
}
export function retainGraphExecutionInputs(
  graph: AnalyzedTsconfigGraph,
  inputs: EpochInputs,
): void {
  if (!graphs.has(graph)) graphs.set(graph, inputs);
}

export function getStagedOnlyGraphInputPaths(
  graph: AnalyzedTsconfigGraph,
): ReadonlySet<string> | undefined {
  return graphs.get(graph)?.stagedOnlyPaths;
}

export function getObservedGraphInputPaths(
  graph: AnalyzedTsconfigGraph,
): ReadonlySet<string> | undefined {
  return graphs.get(graph)?.paths;
}

export async function assertObservedGraphInputsStable(
  graph: AnalyzedTsconfigGraph,
  replay?: EpochInputReplay,
): Promise<void> {
  const remote =
    graph.purpose === 'source' ? undefined : remoteGraphValidators.get(graph);
  if (remote !== undefined) {
    await remote.assertGraphStable();
    return;
  }
  await graphs.get(graph)?.assertStable(undefined, replay);
}

// Only for abandoning a detached publication after an authorized write.
// Ordinary execution and publication checks must validate the complete graph.
export async function assertRemainingGraphInputsStable(
  graph: PreparedTsconfigGraph,
  outputs: ReadonlySet<string>,
  replay?: EpochInputReplay,
): Promise<void> {
  const inputs = graphs.get(graph);
  if (!inputs)
    throw new Error('Missing graph input observations during discard.');
  await inputs.assertStable(outputs, replay);
}

export interface ExecutionInputScope {
  readonly paths: ReadonlySet<string>;
  hasAffectedOutput(outputs: ReadonlySet<string>): boolean;
  affectedOutputs(outputs: ReadonlySet<string>): ReadonlySet<string>;
  assertStable(
    except?: ReadonlySet<string>,
    replay?: EpochInputReplay,
  ): Promise<void>;
}

export async function isExecutionScopeStable(
  scope: ExecutionInputScope,
  replay: EpochInputReplay,
): Promise<boolean> {
  try {
    await scope.assertStable(undefined, replay);
    return true;
  } catch (error) {
    // A transport or reader failure is not evidence of a managed write.
    if (!(error instanceof AnalysisInputDriftError)) throw error;
    return false;
  }
}

/**
Select existing observations; never read a new baseline to bless stale evidence.
*/
export function graphExecutionInputScope(
  graph: PreparedTsconfigGraph,
  configs: ReadonlySet<string>,
  selection:
    | ReadonlySet<string>
    | {
        paths: ReadonlySet<string>;
        observations?: EpochInputs;
        executedConfigs?: ReadonlySet<string>;
      },
): ExecutionInputScope {
  const {
    paths,
    observations,
    executedConfigs = configs,
  } = 'paths' in selection
    ? selection
    : { paths: selection, observations: undefined };
  const remote = remoteGraphValidators.get(graph);
  if (remote !== undefined) {
    const allPaths = new Set(paths);
    const validate = remote.selectScope({
      configs: [...configs],
      executedConfigs: [...executedConfigs],
      paths: [...paths],
    });
    const verified = new WeakSet<EpochInputReplay>();
    const data = remote.executionInputData;
    if (data !== undefined) {
      for (const configPath of configs) {
        const sourcePaths = data.bySourceConfig.get(configPath);
        if (sourcePaths !== undefined) {
          for (const file of sourcePaths) allPaths.add(file);
        }
      }
      for (const generatedConfig of executedConfigs) {
        const generated = data.byGeneratedConfig.get(generatedConfig);
        if (generated === undefined) {
          continue;
        }

        for (const file of generated.paths) allPaths.add(file);
        for (const file of generated.stagedFiles) allPaths.add(file);
        for (const file of generated.vuePaths) allPaths.add(file);
      }
    }
    observations?.appendPathsTo(allPaths);
    return {
      paths: allPaths,
      hasAffectedOutput: (outputs) =>
        outputs.size > 0 && !outputs.isDisjointFrom(allPaths),
      affectedOutputs: (outputs) => outputs.intersection(allPaths),
      assertStable: async (except, replay) => {
        // Only a strict success proves this fixed remote selection for the
        // read phase. Local observations can grow and keep their own revisions.
        if (replay === undefined || !verified.has(replay)) {
          const exceptions = except?.size ? [...except] : undefined;
          const verifiedPaths = await validate(exceptions, replay);
          for (const file of verifiedPaths) allPaths.add(file);
          if (replay !== undefined && exceptions === undefined)
            verified.add(replay);
        }
        if (observations !== undefined) {
          await validateSelected([observations], except, replay);
        }
      },
    };
  }
  const inputs = requireGraphInputs(graph, configs);
  return localExecutionScope(
    graph,
    configs,
    executedConfigs,
    inputs.select(paths),
    observations,
  );
}

// All source selections in a single response start with the same empty
// requested path set. Only workspace topology is common to those selections.
export function graphSourceExecutionPaths(
  graph: PreparedTsconfigGraph,
  sourceConfigs: ReadonlySet<string>,
): Map<string, readonly string[]> {
  const result = new Map<string, readonly string[]>();
  if (sourceConfigs.size === 0) return result;
  const inputs = requireGraphInputs(graph, sourceConfigs);
  const topology = inputs.select(new Set());
  const topologySet = new Set<string>();
  topology.appendPathsTo(topologySet);
  const topologyPaths: readonly string[] = [...topologySet];

  const isActiveWorkflow = workflowMode() === 'active';
  const contextInputsByConfig = new Map<string, EpochInputs[]>();
  const unobservedLockedEntries: {
    readonly entry: NativeAnalysisEvidence;
    readonly lockedConfigs: ReadonlySet<string> | undefined;
  }[] = [];

  for (const entry of nativeEntries(graph)) {
    let lockedConfigs: Set<string> | undefined;
    for (const context of nativeAnalysisContexts(entry)) {
      if (context.authority.phase !== 'locked') continue;
      lockedConfigs ??= new Set<string>();
      lockedConfigs.add(context.inputs.config);
    }
    if (lockedConfigs === undefined) continue;
    const receipt = nativeAnalysisInputReceipt(entry);
    if (receipt === undefined) {
      unobservedLockedEntries.push({
        entry,
        lockedConfigs: isActiveWorkflow ? lockedConfigs : undefined,
      });
      continue;
    }
    if (
      !sourceConfigs.has(receipt.configPath) ||
      (isActiveWorkflow && !lockedConfigs.has(receipt.configPath))
    ) {
      continue;
    }
    const bucket = contextInputsByConfig.get(receipt.configPath);
    if (bucket === undefined) {
      contextInputsByConfig.set(receipt.configPath, [receipt.inputs]);
    } else {
      bucket.push(receipt.inputs);
    }
  }

  const equivalentReceiptsByConfig = new Map<
    string,
    OutputProjectionReceipt[]
  >();
  const outputProjections = graph.outputProjections ?? [];
  for (const receipt of outputProjections) {
    if (
      receipt.equivalence === undefined ||
      !sourceConfigs.has(receipt.generatedConfig)
    ) {
      continue;
    }
    const bucket = equivalentReceiptsByConfig.get(receipt.generatedConfig);
    if (bucket === undefined) {
      equivalentReceiptsByConfig.set(receipt.generatedConfig, [receipt]);
    } else {
      bucket.push(receipt);
    }
  }

  for (const config of sourceConfigs) {
    if (unobservedLockedEntries.length > 0) {
      const singleConfig = new Set([config]);
      for (const { entry, lockedConfigs } of unobservedLockedEntries) {
        if (lockedConfigs === undefined || lockedConfigs.has(config)) {
          requireUnrelatedEntry(entry, singleConfig);
        }
      }
    }
    const contextInputs = contextInputsByConfig.get(config);
    const equivalentReceipts = equivalentReceiptsByConfig.get(config);
    if (contextInputs === undefined && equivalentReceipts === undefined) {
      result.set(config, topologyPaths);
      continue;
    }
    const extraPaths = new Set<string>();
    if (contextInputs !== undefined) {
      for (const input of contextInputs) {
        input.appendPathsTo(extraPaths);
      }
    }
    if (equivalentReceipts !== undefined) {
      for (const receipt of equivalentReceipts) {
        const mapped = equivalentOutputs.get(receipt);
        if (mapped === undefined) {
          throw new Error(
            `Unobserved equivalent output inputs: ${receipt.generatedConfig}`,
          );
        }
        for (const input of mapped) {
          input.appendPathsTo(extraPaths);
        }
      }
    }
    const addedPaths: string[] = [];
    for (const filePath of extraPaths) {
      if (!topologySet.has(filePath)) {
        addedPaths.push(filePath);
      }
    }
    result.set(
      config,
      addedPaths.length === 0
        ? topologyPaths
        : [...topologyPaths, ...addedPaths],
    );
  }
  return result;
}

function localExecutionScope(
  graph: PreparedTsconfigGraph,
  configs: ReadonlySet<string>,
  executedConfigs: ReadonlySet<string>,
  selectedGraphInputs: EpochInputs,
  observations?: EpochInputs,
): ExecutionInputScope {
  const selected = [
    selectedGraphInputs,
    ...selectedContextInputs(graph, configs),
    ...selectedEquivalentOutputInputs(graph, executedConfigs),
    ...(observations === undefined ? [] : [observations]),
  ];
  const allPaths = new Set<string>();
  for (const input of selected) input.appendPathsTo(allPaths);
  return {
    paths: allPaths,
    hasAffectedOutput: (outputs) =>
      outputs.size > 0 &&
      selected.some((input) => input.hasAffectedOutput(outputs)),
    affectedOutputs: (outputs) =>
      new Set(selected.flatMap((input) => [...input.affectedOutputs(outputs)])),
    assertStable: (except, replay) =>
      validateSelected(selected, except, replay),
  };
}
function selectedEquivalentOutputInputs(
  graph: PreparedTsconfigGraph,
  configs: ReadonlySet<string>,
): EpochInputs[] {
  return (graph.outputProjections ?? []).flatMap((receipt) => {
    if (
      receipt.equivalence === undefined ||
      !configs.has(receipt.generatedConfig)
    )
      return [];
    const inputs = equivalentOutputs.get(receipt);
    if (inputs === undefined)
      throw new Error(
        `Unobserved equivalent output inputs: ${receipt.generatedConfig}`,
      );
    return inputs;
  });
}
function requireGraphInputs(
  graph: PreparedTsconfigGraph,
  configs: ReadonlySet<string>,
): EpochInputs {
  const inputs = graphs.get(graph);
  if (inputs === undefined)
    throw new Error('Execution input observations are unavailable.');
  assertObservedConfigs(inputs, configs);
  return inputs;
}
function assertObservedConfigs(
  inputs: EpochInputs,
  configs: ReadonlySet<string>,
): void {
  const paths = inputs.paths;
  for (const config of configs)
    if (!paths.has(config))
      throw new Error(`Unobserved execution config: ${config}`);
}
function selectedContextInputs(
  graph: PreparedTsconfigGraph,
  configs: ReadonlySet<string>,
): EpochInputs[] {
  const evidence = nativeEntries(graph).filter((entry) =>
    nativeAnalysisContexts(entry).some(
      (context) =>
        context.authority.phase === 'locked' &&
        (workflowMode() !== 'active' || configs.has(context.inputs.config)),
    ),
  );
  return evidence.flatMap((entry) => selectedContext(entry, configs));
}
function selectedContext(
  entry: NativeAnalysisEvidence,
  configs: ReadonlySet<string>,
): EpochInputs[] {
  const context = nativeAnalysisInputReceipt(entry);
  if (context === undefined) return requireUnrelatedEntry(entry, configs);
  return configs.has(context.configPath) ? [context.inputs] : [];
}
async function validateSelected(
  inputs: readonly EpochInputs[],
  except?: ReadonlySet<string>,
  replay = new EpochInputReplay(),
): Promise<void> {
  await replay.runBindings(async () => {
    for (const input of inputs) await input.assertStable(except, replay);
  });
}
function nativeEntries(graph: PreparedTsconfigGraph) {
  return nativeEvidenceEntries(graph.dependencyAnalysis);
}

function requireUnrelatedEntry(
  entry: NativeAnalysisEvidence,
  configs: ReadonlySet<string>,
): EpochInputs[] {
  if (nativeSummary.hasObligations(entry, configs))
    throw new Error(
      'Necessary Native context input observations are unavailable.',
    );
  return [];
}
