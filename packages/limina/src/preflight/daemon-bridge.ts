import type { ResolvedLiminaConfig } from '#config/runner';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type AnalysisObserver,
  currentProfile,
} from '../application/analysis/observability';
import type { GovernanceCommand } from '../cli/invocation';
import { effectiveConfigVersion } from '../config/analysis-version';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import type { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import type { PreparedTsconfigGraph } from '../core/build-graph/types';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import type { ProjectDependencyCollection } from '../core/project-dependencies/contracts';
import { restoreDependencyEvidence } from '../core/project-dependencies/evidence';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type { DaemonComputeClient } from '../daemon/compute-client';
import type {
  DaemonProfileTelemetry,
  GovernanceFactsResponse,
  SerializedPreparedGraph,
} from '../daemon/compute-snapshot';
import type { LiminaArtifactNamespace } from '../domain/artifacts/namespace';
import type { ArtifactPlan } from '../domain/artifacts/plan';
import type { GovernanceExecutionPlan, PlanBinding } from '../governance/plan';
import type {
  VerdictCacheScope,
  VerdictDomain,
} from '../governance/verdict-cache';
import type { ProofPlan } from '../proof/plan';
import { validateManagedOutputDrift } from './analysis-cache';

export class DaemonComputeDisconnectedError extends Error {
  override readonly name = 'DaemonComputeDisconnectedError';
}

export interface DaemonSessionContext {
  readonly capabilitiesForPrepare: (
    command: GovernanceCommand,
  ) => readonly GovernanceCapabilityId[];
  readonly client: DaemonComputeClient;
  readonly command: GovernanceCommand;
  readonly config: ResolvedLiminaConfig;
  readonly configPayload: Uint8Array;
  readonly connectUs: number;
  readonly force: boolean;
  readonly profile: boolean;
  readonly rehydratePreparedGraph: (options: {
    namespace: LiminaArtifactNamespace;
    replanAuxiliary?: (rootDirectory: string) => Promise<{
      namespace: LiminaArtifactNamespace;
      plan: ArtifactPlan;
    }>;
    serialized: SerializedPreparedGraph;
  }) => PreparedTsconfigGraph;
  readonly rehydrateValidatedWorkspace: (
    workspace: ValidatedWorkspaceContext,
  ) => ValidatedWorkspaceContext;
  readonly replayProfileTelemetry: (
    target: AnalysisObserver | undefined,
    telemetry: DaemonProfileTelemetry | undefined,
  ) => void;
}

export interface HydratedGraphBinding {
  readonly managedOutputs: ReadonlyMap<string, EpochInputs>;
  readonly client: DaemonComputeClient;
  readonly config: ResolvedLiminaConfig;
  readonly generation: number;
  readonly snapshotId: string;
}

const activeSessions = new AsyncLocalStorage<DaemonSessionContext>();
const hydratedGraphs = new WeakMap<
  PreparedTsconfigGraph,
  HydratedGraphBinding
>();

export function currentDaemonSession(): DaemonSessionContext | undefined {
  return activeSessions.getStore();
}

export function withDaemonSession<T>(
  session: DaemonSessionContext,
  operation: () => T,
): T {
  return activeSessions.run(session, operation);
}

export function bindHydratedGraph(
  graph: PreparedTsconfigGraph,
  binding: HydratedGraphBinding,
): void {
  hydratedGraphs.set(graph, binding);
}

export function getHydratedGraphBinding(
  graph: PreparedTsconfigGraph,
): HydratedGraphBinding | undefined {
  return hydratedGraphs.get(graph);
}

export function restoreSerializedDependencyCollection<
  T extends Pick<
    ProjectDependencyCollection,
    'dependencies' | 'failures' | 'observations'
  >,
>(collection: T): T {
  for (const rows of [
    collection.dependencies,
    collection.failures,
    collection.observations,
  ]) {
    for (const row of rows) restoreDependencyEvidence(row.evidence);
  }
  return collection;
}

const plans = new WeakMap<
  HydratedGraphBinding,
  Map<VerdictDomain, PlanBinding>
>();

async function requestPlan(
  binding: HydratedGraphBinding,
  domain: VerdictDomain,
  revision?: string,
): Promise<GovernanceExecutionPlan> {
  const { client, config, generation, snapshotId } = binding;
  const configVersion = effectiveConfigVersion(config);
  const plan = await client.planGovernance({
    configVersion,
    domain,
    generation,
    revision,
    snapshotId,
  });
  if (
    plan.domain !== domain ||
    plan.generation !== generation ||
    plan.snapshotId !== snapshotId ||
    plan.configVersion !== configVersion ||
    !plan.planId ||
    (domain !== 'proof' && plan.revision !== revision && plan.metrics.reused)
  ) {
    throw new Error('Daemon returned a governance plan for another snapshot.');
  }
  const profile = currentProfile();
  if (profile) {
    for (const [key, value] of Object.entries(plan.metrics)) {
      profile.metric(
        `governance.${domain}.plan.${key}`,
        ['invocation'],
        key.endsWith('Us') ? 'us' : 'items',
        value,
      );
    }
  }
  const requests = plans.get(binding) ?? new Map<VerdictDomain, PlanBinding>();
  requests.set(domain, { domain, generation, planId: plan.planId, snapshotId });
  plans.set(binding, requests);
  return plan;
}

export async function readProofPlan(
  graph: PreparedTsconfigGraph,
): Promise<ProofPlan | undefined> {
  const binding = getHydratedGraphBinding(graph);
  if (!binding) return undefined;
  const plan = await requestPlan(binding, 'proof');
  if (plan.domain !== 'proof') throw new Error('Missing proof plan.');
  return plan.proof;
}

export async function readGovernanceFacts(
  graph: PreparedTsconfigGraph,
  domain: 'graph' | 'source',
  revision: string | undefined,
): Promise<
  | (GovernanceFactsResponse & { metrics: GovernanceExecutionPlan['metrics'] })
  | undefined
> {
  const binding = getHydratedGraphBinding(graph);
  if (!binding) return undefined;
  const plan = await requestPlan(binding, domain, revision);
  if (plan.domain !== domain)
    throw new Error('Missing governance project plan.');
  const reference = plans.get(binding)!.get(domain)!;
  const graphFacts: GovernanceFactsResponse['graphFacts'][number][] = [];
  const sourceFacts: GovernanceFactsResponse['sourceFacts'][number][] = [];
  if (domain === 'graph') graphFacts.push(...plan.matches);
  else sourceFacts.push(...plan.matches);
  let offset = 0;
  while (offset < plan.work.length) {
    const start = offset;
    const batch = await binding.client.readPlanInputs({ ...reference, offset });
    const rows = domain === 'graph' ? batch.graphFacts : batch.sourceFacts;
    if (
      rows.length === 0 ||
      rows.some(
        (row, index) =>
          row.projectPath !== plan.work[start + index]?.projectPath ||
          'matchedDigest' in row,
      )
    ) {
      throw new Error('Daemon returned incomplete governance plan inputs.');
    }
    offset += rows.length;
    graphFacts.push(...batch.graphFacts);
    sourceFacts.push(...batch.sourceFacts);
  }
  return {
    graphFacts,
    sourceFacts,
    metrics: plan.metrics,
    ...(plan.domain === 'graph'
      ? {
          graphAllMatched: plan.mode === 'reuse',
          graphCycleDigest: plan.graphCycleDigest,
        }
      : {
          sourceAllMatched: plan.mode === 'reuse',
          sourceEntries: plan.sourceEntries,
          sourceEvidence: plan.sourceEvidence,
        }),
  };
}

const superseded = new WeakSet<PlanBinding>();

async function validatePlan(
  binding: HydratedGraphBinding,
  plan: PlanBinding,
  shouldComplete: boolean,
): Promise<void> {
  const validate = async (outputs?: ReadonlySet<string>) => {
    const result = await binding.client.validateInputs({
      mode: 'governance',
      snapshotId: binding.snapshotId,
      plan,
      except: outputs && [...outputs],
    });
    if (result.ok) return;
    if (result.driftPath !== undefined)
      throw new AnalysisInputDriftError(result.driftPath);
    throw new Error(result.errorMessage ?? 'Governance inputs changed.');
  };
  try {
    if (shouldComplete) await binding.client.completeGovernance(plan);
    else await validate();
  } catch (error) {
    await validateManagedOutputDrift(error, binding.managedOutputs, validate);
    superseded.add(plan);
  }
}

export async function assertGovernanceInputsStable(
  graph: PreparedTsconfigGraph,
  domain: VerdictDomain,
): Promise<void> {
  const binding = getHydratedGraphBinding(graph);
  const plan = binding && plans.get(binding)?.get(domain);
  if (binding && plan) await validatePlan(binding, plan, false);
}

export function governancePublication(
  graph: PreparedTsconfigGraph,
  domain: VerdictDomain,
): Pick<VerdictCacheScope, 'beforePublish' | 'onPublished' | 'canPublish'> {
  const binding = getHydratedGraphBinding(graph);
  if (!binding) return {};
  return {
    canPublish: () => {
      const plan = plans.get(binding)?.get(domain);
      return plan !== undefined && !superseded.has(plan);
    },
    beforePublish: async () => {
      const reference = plans.get(binding)?.get(domain);
      if (!reference) throw new Error('Missing governance publication plan.');
      if (!superseded.has(reference))
        await validatePlan(binding, reference, true);
    },
    onPublished: async (revision) => {
      const reference = plans.get(binding)?.get(domain);
      if (reference)
        await binding.client.commitGovernance({ ...reference, revision });
    },
  };
}
