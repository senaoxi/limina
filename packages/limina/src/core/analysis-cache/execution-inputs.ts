import { workflowMode } from '#utils/workflow-mode';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import type { NativeAnalysisEvidence } from '../build-graph/native-analysis-evidence';
import {
  nativeAnalysisContexts,
  nativeAnalysisInputReceipt,
  nativeEvidenceEntries,
  nativeSummary,
} from '../build-graph/native-analysis-payload';
import type { OutputProjectionReceipt } from '../build-graph/output-projection';
import type { PreparedTsconfigGraph } from '../build-graph/types';
import type { InputDependency } from './contracts';
import type { EpochInputs } from './epoch-inputs';
import { EpochInputReplay } from './epoch-inputs';
import type { NativeAnalysisCache } from './native-cache';
import { recordNativeContextInputReceipt } from './native-context-input-receipt';
import { bindResolutionExecutionInputs } from './resolution-execution-inputs';

const graphs = new WeakMap<PreparedTsconfigGraph, EpochInputs>();
const equivalentOutputs = new WeakMap<
  OutputProjectionReceipt,
  readonly EpochInputs[]
>();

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
  graph: PreparedTsconfigGraph,
  inputs: EpochInputs,
): void {
  if (!graphs.has(graph)) graphs.set(graph, inputs);
}

export async function assertObservedGraphInputsStable(
  graph: PreparedTsconfigGraph,
  replay?: EpochInputReplay,
): Promise<void> {
  await graphs.get(graph)?.assertStable(undefined, replay);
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
  } catch {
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
  const inputs = requireGraphInputs(graph, configs);
  const selected = [
    inputs.select(paths),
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
