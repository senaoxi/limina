import type { ResolvedLiminaConfig } from '#config/runner';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  type AnalysisObserver,
  currentProfile,
} from '../application/analysis/observability';
import type { GovernanceCommand } from '../cli/invocation';
import { effectiveConfigVersion } from '../config/analysis-version';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import type { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import type {
  AnalyzedTsconfigGraph,
  PreparedTsconfigGraph,
} from '../core/build-graph/types';
import type {
  GovernanceCapabilityId,
  SubscriptionPlan,
} from '../core/facts/subscription';
import type { ProjectDependencyCollection } from '../core/project-dependencies/contracts';
import { restoreDependencyEvidence } from '../core/project-dependencies/evidence';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type { DaemonComputeClient } from '../daemon/compute-client';
import type {
  DaemonProfileTelemetry,
  GovernanceFactsResponse,
  SerializedPreparedGraph,
} from '../daemon/compute-snapshot';
import type { FactBinding, FactManifest } from '../daemon/fact-manifest';
import type {
  DerivedReferenceGraphData,
  GovernanceTaskSummary,
  GovernanceVersion,
  ReadGovernanceDataRequest,
  ReportGovernanceTask,
  ReportKnipPackagesRequest,
  RequestGovernanceTask,
} from '../daemon/protocol';
import type { DaemonTelemetryCollector } from '../daemon/telemetry';
import type { LiminaArtifactNamespace } from '../domain/artifacts/namespace';
import type { ArtifactPlan } from '../domain/artifacts/plan';
import { hasRuleSummary, ruleDependencies } from '../governance/subscriptions';
import type {
  PendingVerdict,
  VerdictCacheScope,
  VerdictDomain,
} from '../governance/verdict-cache';
import { validateManagedOutputDrift } from './analysis-cache';

export type { GovernanceTaskSummary } from '../daemon/protocol';

export class DaemonGovernanceAbortedError extends Error {
  override readonly name = 'DaemonGovernanceAbortedError';

  readonly files: readonly string[];
  readonly reason: 'workspace-changed' | 'configuration-changed';

  constructor(
    files: readonly string[],
    reason: 'workspace-changed' | 'configuration-changed' = 'workspace-changed',
  ) {
    super(
      reason === 'configuration-changed'
        ? 'Governance aborted because configuration changed while waiting.'
        : 'Governance aborted because files changed in an active region.',
    );
    this.files = files;
    this.reason = reason;
  }
}

export class DaemonComputeDisconnectedError extends Error {
  override readonly name = 'DaemonComputeDisconnectedError';

  readonly reason: 'caller-environment' | 'disconnected';

  constructor(
    message: string,
    options?: ErrorOptions & { reason?: 'caller-environment' },
  ) {
    super(message, options);
    this.reason = options?.reason ?? 'disconnected';
  }

  reportFallback(): void {
    currentProfile()?.metric(
      `daemon.fallback.prepare.${this.reason}`,
      ['invocation'],
      'calls',
      1,
    );
  }
}

export interface DaemonSessionContext {
  readonly completion?: {
    state: 'pending' | 'attempt-started' | 'published';
    readonly verdicts: PendingVerdict[];
    requiresKnipValidation?: boolean;
    exportPaths?: readonly string[];
  };
  cachedGraph?: DerivedReferenceGraphData;
  subscriptionPlan?: SubscriptionPlan;
  readonly capabilitiesForPrepare: (
    command: GovernanceCommand,
  ) => readonly GovernanceCapabilityId[];
  readonly client: DaemonComputeClient;
  readonly command: GovernanceCommand;
  readonly config: ResolvedLiminaConfig;
  readonly configHash?: string;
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
  readonly telemetryCollector?: DaemonTelemetryCollector;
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

export async function beginDaemonFinish(): Promise<void> {
  const session = currentDaemonSession();
  if (!session?.completion) return;
  session.client.governanceSignal.throwIfAborted();
  if (session.client.isClosed) {
    if (session.completion.requiresKnipValidation)
      throw new DaemonComputeDisconnectedError(
        'Daemon disconnected before validating Knip cache dependencies. Rerun the command.',
      );
    return;
  }
  await session.client.beginFinish();
}

export function markDaemonPublished(): void {
  const completion = currentDaemonSession()?.completion;
  if (completion) completion.state = 'published';
}

export function withDaemonSession<T>(
  session: DaemonSessionContext,
  operation: () => T,
): T {
  return activeSessions.run(session, operation);
}

type RuleResult = Pick<ReportGovernanceTask, 'status' | 'summary'>;

export type GovernanceDelivery<T> = {
  readonly dataVersion: string;
  readonly versions: readonly GovernanceVersion[];
} & (
  | { readonly kind: 'skip'; readonly summary: GovernanceTaskSummary }
  | {
      readonly kind: 'execute';
      readonly payload: T;
      readonly report: (result: RuleResult) => Promise<boolean>;
    }
);

export type GraphRuleDelivery = GovernanceDelivery<DerivedReferenceGraphData>;

// All reads happen before client-visible work. A plain disconnect can fall
// back to local governance, while a workspace abort must propagate.
export async function readGovernanceData<T>(
  options: ReadGovernanceDataRequest,
): Promise<T | undefined> {
  const session = currentDaemonSession();
  if (!session || session.client.isClosed) return undefined;
  try {
    const response = await session.client.readGovernanceData({
      ...options,
      profile: session.profile || currentProfile() !== undefined,
    });
    session.replayProfileTelemetry(currentProfile(), response.telemetry);
    return response.payload as T;
  } catch (error) {
    if (!(error instanceof DaemonComputeDisconnectedError)) throw error;
    error.reportFallback();
    return undefined;
  }
}

export async function isKnipPackagesReported(
  options: ReportKnipPackagesRequest,
): Promise<boolean> {
  const session = currentDaemonSession();
  if (!session || session.client.isClosed) return false;
  try {
    return await session.client.reportKnipPackages({
      ...options,
      profile: session.profile || currentProfile() !== undefined,
    });
  } catch (error) {
    if (!(error instanceof DaemonComputeDisconnectedError)) throw error;
    error.reportFallback();
    return false;
  }
}

export async function requestGovernanceRule<T>(
  options: Omit<RequestGovernanceTask, 'requestId' | 'dependencies'>,
): Promise<GovernanceDelivery<T> | undefined> {
  const session = currentDaemonSession();
  if (!session || session.client.isClosed) return undefined;
  const { taskId, subtaskId, target } = options;
  const requestId = randomUUID();
  const dependencies = ruleDependencies[subtaskId];
  const canCache = options.cache && !session.force;
  // Only the three Graph rules share an IPC payload. Project rows are read
  // separately by source node, never cached by data kind alone.
  const cached = taskId === 'graph:check' ? session.cachedGraph : undefined;
  let reply;
  try {
    reply = await session.client.requestGovernanceTask({
      ...options,
      cache: canCache,
      requestId,
      dependencies,
      ...(cached && { clientHasVersion: cached.dataVersion }),
      profile: session.profile || currentProfile() !== undefined,
    });
  } catch (error) {
    if (!(error instanceof DaemonComputeDisconnectedError)) throw error;
    error.reportFallback();
    return undefined;
  }
  session.replayProfileTelemetry(currentProfile(), reply.telemetry);
  const { dataVersion, versions } = reply;
  if (versions.length !== dependencies.length) return undefined;
  if (reply.kind === 'skip') {
    return hasRuleSummary(subtaskId, reply.summary)
      ? { dataVersion, versions, kind: 'skip', summary: reply.summary }
      : undefined;
  }
  if (reply.reuseClientData && cached?.dataVersion !== dataVersion)
    return undefined;
  const payload = reply.reuseClientData ? cached : reply.payload;
  if (taskId === 'graph:check' && payload !== undefined) {
    session.cachedGraph = payload as DerivedReferenceGraphData;
  }
  return {
    kind: 'execute',
    versions,
    dataVersion,
    payload: payload as T,
    async report(result) {
      if (!canCache && result.status === 'ok') return false;
      try {
        return await session.client.reportGovernanceTask({
          requestId,
          taskId,
          subtaskId,
          target,
          versions,
          ...result,
        });
      } catch (error) {
        if (!(error instanceof DaemonComputeDisconnectedError)) throw error;
        error.reportFallback();
        return false;
      }
    },
  };
}

export function bindHydratedGraph(
  graph: PreparedTsconfigGraph,
  binding: HydratedGraphBinding,
): void {
  hydratedGraphs.set(graph, binding);
}

export function getHydratedGraphBinding(
  graph: AnalyzedTsconfigGraph,
): HydratedGraphBinding | undefined {
  return graph.purpose === 'source' ? undefined : hydratedGraphs.get(graph);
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

const subscriptions = new WeakMap<
  HydratedGraphBinding,
  Map<VerdictDomain, FactBinding>
>();

export async function readGovernanceFacts(
  graph: AnalyzedTsconfigGraph,
  domain: VerdictDomain,
  projectPaths: readonly string[],
  known?: ReadonlyMap<string, string>,
): Promise<
  (GovernanceFactsResponse & { metrics: FactManifest['metrics'] }) | undefined
> {
  const binding = getHydratedGraphBinding(graph);
  if (!binding) return undefined;
  const { client, config, generation, snapshotId } = binding;
  const configVersion = effectiveConfigVersion(config);
  const manifest = await client.openFacts({
    configVersion,
    domain,
    generation,
    known,
    snapshotId,
  });
  if (
    manifest.domain !== domain ||
    manifest.generation !== generation ||
    manifest.snapshotId !== snapshotId ||
    manifest.configVersion !== configVersion ||
    !manifest.factId ||
    !Number.isSafeInteger(manifest.changeVersion) ||
    !Array.isArray(manifest.matches) ||
    !Array.isArray(manifest.projects)
  ) {
    throw new Error('Daemon returned facts for another snapshot.');
  }
  const expected = new Set(projectPaths);
  for (const { projectPath, matchedDigest } of manifest.matches) {
    if (
      !matchedDigest ||
      !expected.delete(projectPath) ||
      known?.get(projectPath) !== matchedDigest
    )
      throw new Error('Daemon returned an unknown fact signature.');
  }
  for (const path of manifest.projects) {
    if (!expected.delete(path))
      throw new Error('Unexpected daemon fact project.');
  }
  if (expected.size > 0) throw new Error('Incomplete daemon fact coverage.');
  const profile = currentProfile();
  if (profile) {
    for (const [key, value] of Object.entries(manifest.metrics)) {
      profile.metric(
        `governance.${domain}.facts.${key}`,
        ['invocation'],
        key.endsWith('Us') ? 'us' : 'items',
        value,
      );
    }
  }
  const reference: FactBinding = {
    domain,
    generation,
    factId: manifest.factId,
    snapshotId,
  };
  const graphFacts: GovernanceFactsResponse['graphFacts'][number][] = [];
  const sourceFacts: GovernanceFactsResponse['sourceFacts'][number][] = [];
  if (domain === 'graph') graphFacts.push(...manifest.matches);
  else if (domain === 'source') sourceFacts.push(...manifest.matches);
  let offset = 0;
  while (offset < manifest.projects.length) {
    const start = offset;
    const batch = await client.readFactPage({ ...reference, offset });
    const rows = domain === 'graph' ? batch.graphFacts : batch.sourceFacts;
    if (
      rows.length === 0 ||
      rows.length !== batch.graphFacts.length + batch.sourceFacts.length ||
      rows.some(
        (row, index) =>
          row.projectPath !== manifest.projects[start + index] ||
          (domain === 'graph'
            ? !('declaration' in row && 'runtime' in row)
            : !('imports' in row)),
      )
    ) {
      throw new Error('Daemon returned incomplete project facts.');
    }
    offset += rows.length;
    graphFacts.push(...batch.graphFacts);
    sourceFacts.push(...batch.sourceFacts);
  }
  const active =
    subscriptions.get(binding) ?? new Map<VerdictDomain, FactBinding>();
  active.set(domain, reference);
  subscriptions.set(binding, active);
  return { graphFacts, sourceFacts, metrics: manifest.metrics };
}

const superseded = new WeakSet<FactBinding>();
async function validateFacts(
  binding: HydratedGraphBinding,
  facts: FactBinding,
  shouldComplete: boolean,
): Promise<void> {
  const validate = async (outputs?: ReadonlySet<string>) => {
    const result = await binding.client.validateInputs({
      mode: 'governance',
      snapshotId: binding.snapshotId,
      facts,
      except: outputs && [...outputs],
    });
    if (result.ok) return;
    if (result.driftPath !== undefined)
      throw new AnalysisInputDriftError(result.driftPath);
    throw new Error(result.errorMessage ?? 'Governance inputs changed.');
  };
  try {
    if (shouldComplete) await binding.client.validateFacts(facts);
    else await validate();
  } catch (error) {
    await validateManagedOutputDrift(error, binding.managedOutputs, validate);
    superseded.add(facts);
  }
}

export async function assertGovernanceInputsStable(
  graph: AnalyzedTsconfigGraph,
  domain: VerdictDomain,
): Promise<void> {
  const binding = getHydratedGraphBinding(graph);
  const facts = binding && subscriptions.get(binding)?.get(domain);
  if (binding && facts) await validateFacts(binding, facts, false);
}

export function governancePublication(
  graph: AnalyzedTsconfigGraph,
  domain: VerdictDomain,
): Pick<VerdictCacheScope, 'beforePublish' | 'canPublish'> {
  const binding = getHydratedGraphBinding(graph);
  if (!binding) return {};
  return {
    canPublish: () => {
      const facts = subscriptions.get(binding)?.get(domain);
      return facts !== undefined && !superseded.has(facts);
    },
    beforePublish: async () => {
      const reference = subscriptions.get(binding)?.get(domain);
      if (!reference)
        throw new Error('Missing facts for governance publication.');
      if (!superseded.has(reference))
        await validateFacts(binding, reference, true);
    },
  };
}
