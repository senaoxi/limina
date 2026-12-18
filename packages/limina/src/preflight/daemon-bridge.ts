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
import type { FactBinding, FactManifest } from '../daemon/fact-manifest';
import type {
  DerivedReferenceGraphData,
  GovernanceDataKind,
  GovernanceProjectTaskReport,
  GovernanceProjectTaskRequest,
  GovernanceTaskSummary,
} from '../daemon/protocol';
import type { LiminaArtifactNamespace } from '../domain/artifacts/namespace';
import type { ArtifactPlan } from '../domain/artifacts/plan';
import type {
  VerdictCacheScope,
  VerdictDomain,
} from '../governance/verdict-cache';
import { validateManagedOutputDrift } from './analysis-cache';

export type { GovernanceTaskSummary } from '../daemon/protocol';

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
  readonly cachedGovernanceData?: Map<
    GovernanceDataKind,
    { readonly dataVersion: string; readonly payload: unknown }
  >;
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

export interface GovernanceTaskRunResult<TResult> {
  readonly projectReports?: readonly GovernanceProjectTaskReport[];
  readonly shouldReport?: boolean;
  readonly snapshotId?: string;
  readonly status: 'error' | 'ok';
  readonly summary?: GovernanceTaskSummary;
  readonly value: TResult;
}

export type DaemonGovernanceTaskOutcome<TResult> =
  | {
      readonly dataVersion: string;
      readonly kind: 'skip';
      readonly summary?: GovernanceTaskSummary;
    }
  | {
      readonly dataVersion: string;
      readonly kind: 'executed';
      readonly reported: boolean;
      readonly status: 'error' | 'ok';
      readonly value: TResult;
    };

export async function runGovernanceTaskThroughDaemon<
  TPayload,
  TResult,
>(options: {
  readonly allowlistPaths?: readonly string[];
  readonly cache: boolean;
  readonly configPath?: string;
  readonly dataKind: GovernanceDataKind;
  readonly projectTasks?: readonly GovernanceProjectTaskRequest[];
  readonly run: (
    payload: TPayload,
    dataVersion: string,
  ) =>
    | GovernanceTaskRunResult<TResult>
    | Promise<GovernanceTaskRunResult<TResult>>;
  readonly snapshotId?: string;
  readonly taskId: string;
}): Promise<DaemonGovernanceTaskOutcome<TResult> | undefined> {
  const session = currentDaemonSession();
  if (
    session === undefined ||
    session.client.isClosed ||
    (options.configPath !== undefined &&
      session.config.configPath !== options.configPath)
  ) {
    return undefined;
  }
  const cacheMap = session.cachedGovernanceData;
  const cached =
    options.projectTasks === undefined
      ? cacheMap?.get(options.dataKind)
      : undefined;
  const isUseCache = options.cache && !session.force;
  const isProfile = session.profile || currentProfile() !== undefined;
  let reply;
  try {
    reply = await session.client.requestGovernanceTask({
      ...(options.allowlistPaths !== undefined && {
        allowlistPaths: options.allowlistPaths,
      }),
      cache: isUseCache,
      ...(cached !== undefined && { clientHasVersion: cached.dataVersion }),
      dataKind: options.dataKind,
      ...(isProfile && { profile: true }),
      ...(options.projectTasks !== undefined && {
        projectTasks: options.projectTasks,
      }),
      ...(options.snapshotId !== undefined && {
        snapshotId: options.snapshotId,
      }),
      taskId: options.taskId,
    });
  } catch (error) {
    if (!(error instanceof DaemonComputeDisconnectedError)) throw error;
    error.reportFallback();
    return undefined;
  }
  session.replayProfileTelemetry(currentProfile(), reply.telemetry);
  if (reply.kind === 'skip') {
    return {
      dataVersion: reply.dataVersion,
      kind: 'skip',
      ...(reply.summary !== undefined && { summary: reply.summary }),
    };
  }
  let payload: TPayload;
  if (
    cached !== undefined &&
    reply.reuseClientData &&
    cached.dataVersion === reply.dataVersion
  ) {
    payload = cached.payload as TPayload;
  } else {
    payload = reply.payload as TPayload;
    if (options.projectTasks === undefined && reply.payload !== undefined) {
      cacheMap?.set(options.dataKind, {
        dataVersion: reply.dataVersion,
        payload: reply.payload,
      });
    }
  }
  const result = await options.run(payload, reply.dataVersion);
  let isReported = false;
  if (
    result.shouldReport !== false ||
    (result.projectReports !== undefined && result.projectReports.length > 0)
  ) {
    try {
      isReported = await session.client.reportGovernanceTask({
        dataKind: options.dataKind,
        dataVersion: reply.dataVersion,
        ...(result.projectReports !== undefined && {
          projectReports: result.projectReports,
        }),
        ...(result.snapshotId !== undefined && {
          snapshotId: result.snapshotId,
        }),
        status: result.status,
        ...(result.summary !== undefined && { summary: result.summary }),
        taskId: options.taskId,
      });
    } catch (error) {
      if (!(error instanceof DaemonComputeDisconnectedError)) throw error;
      error.reportFallback();
    }
  }
  return {
    dataVersion: reply.dataVersion,
    kind: 'executed',
    reported: isReported,
    status: result.status,
    value: result.value,
  };
}

export async function ensureCachedDerivedReferenceGraph(options: {
  readonly configPath: string;
  readonly expectedVersion: string;
  readonly snapshotId?: string;
}): Promise<DerivedReferenceGraphData | undefined> {
  const session = currentDaemonSession();
  if (
    session === undefined ||
    session.client.isClosed ||
    session.config.configPath !== options.configPath
  ) {
    return undefined;
  }
  const cached = session.cachedGovernanceData?.get('derived-reference-graph');
  if (cached !== undefined && cached.dataVersion === options.expectedVersion) {
    return cached.payload as DerivedReferenceGraphData;
  }
  let reply;
  try {
    reply = await session.client.requestGovernanceTask({
      cache: false,
      ...(cached !== undefined && { clientHasVersion: cached.dataVersion }),
      dataKind: 'derived-reference-graph',
      ...(options.snapshotId !== undefined && {
        snapshotId: options.snapshotId,
      }),
      taskId: 'builtin:derived-reference-graph-read',
    });
  } catch (error) {
    if (!(error instanceof DaemonComputeDisconnectedError)) throw error;
    error.reportFallback();
    return undefined;
  }
  session.replayProfileTelemetry(currentProfile(), reply.telemetry);
  if (reply.kind === 'skip') {
    return cached?.payload as DerivedReferenceGraphData | undefined;
  }
  if (cached !== undefined && reply.reuseClientData) {
    return cached.payload as DerivedReferenceGraphData;
  }
  if (reply.payload === undefined) return undefined;
  session.cachedGovernanceData?.set('derived-reference-graph', {
    dataVersion: reply.dataVersion,
    payload: reply.payload,
  });
  return reply.payload as DerivedReferenceGraphData;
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

const subscriptions = new WeakMap<
  HydratedGraphBinding,
  Map<VerdictDomain, FactBinding>
>();

export async function readGovernanceFacts(
  graph: PreparedTsconfigGraph,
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
  graph: PreparedTsconfigGraph,
  domain: VerdictDomain,
): Promise<void> {
  const binding = getHydratedGraphBinding(graph);
  const facts = binding && subscriptions.get(binding)?.get(domain);
  if (binding && facts) await validateFacts(binding, facts, false);
}

export function governancePublication(
  graph: PreparedTsconfigGraph,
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
