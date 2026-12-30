import { assertNoCheckerReaders } from '#utils/mutation/checker-writers';
import { workflowMode } from '#utils/workflow-mode';
import { currentProfile } from '../../application/analysis/observability';
import { checkerConfigRoot } from '../../domain/artifacts/build-scope';
import {
  type ArtifactSafetyMetricsRecorder,
  assertLiminaArtifactNamespace,
  type LiminaArtifactNamespace,
  toArtifactNamespaceRelativePath,
} from '../../domain/artifacts/namespace';
import {
  type ArtifactChange,
  type ArtifactPlan,
  assertArtifactPlan,
  type BuildArtifactScope,
  isRemoteArtifactPlan,
} from '../../domain/artifacts/plan';
import {
  acquireCrossProcessReadLease,
  acquireCrossProcessWriteLease,
  type CrossProcessLeaseOptions,
} from '../../utils/mutation/cross-process-lease';
import { observeAsyncWork } from '../analysis-profile';
import { CandidateAdmissionUnavailable } from './analysis-admission';
import { hasMaterializationCompleteness } from './candidate-completeness-seal';
import {
  deleteNonTargetOwnedPaths,
  getTargetArtifacts,
  orderArtifactChanges,
  validateArtifactPlanSafety,
  type VerifiedArtifactFiles,
  verifyDesiredTree,
  writeTargetArtifacts,
} from './materialization-operations';
import {
  createMaterializationMarker,
  MaterializationRecoveryRequired,
  readMaterializationMarker,
  readMaterializationStateSnapshot,
  removeMaterializationMarker,
  writeMaterializationMarker,
} from './materialization-state';

interface ArtifactMaterializationMetricsRecorder
  extends ArtifactSafetyMetricsRecorder {
  record(measurement: {
    readonly count?: number;
    readonly kind?: string;
    readonly name:
      | 'artifact-mutation'
      | 'artifact-safety-immediate-recheck'
      | 'artifact-safety-lstat'
      | 'artifact-safety-unique-node';
    readonly provider?: string;
  }): void;
}

export interface MaterializeGeneratedArtifactPlanOptions {
  // Reuse the result of this exact plan only after checking it under the lease.
  readonly wasApplied?: boolean;
  readonly afterPlanSafetyValidation?: () => Promise<void> | void;
  readonly beforeMutation?: (change: ArtifactChange) => Promise<void> | void;
  readonly metrics?: ArtifactMaterializationMetricsRecorder;
  /**
  Failure injection seam for marker cleanup regression tests.
  */
  readonly removeMarker?: (
    namespace: LiminaArtifactNamespace,
    scope?: BuildArtifactScope,
  ) => Promise<void>;
  readonly replan?: () => Promise<{
    namespace: LiminaArtifactNamespace;
    plan: ArtifactPlan;
  }>;
  readonly lease?: CrossProcessLeaseOptions;
}

function assertWritablePlan(
  namespace: LiminaArtifactNamespace,
  plan: ArtifactPlan,
): void {
  assertLiminaArtifactNamespace(namespace);
  assertArtifactPlan(plan);
  if (isRemoteArtifactPlan(plan)) {
    throw new Error(
      'Remote artifact plan omits file contents and must be materialized by the daemon.',
    );
  }
  if (plan.generationToken !== namespace.generationToken) {
    throw new Error(
      'Artifact plan belongs to a different preflight generation.',
    );
  }
}

function requireReplan(
  replan: MaterializeGeneratedArtifactPlanOptions['replan'],
): NonNullable<MaterializeGeneratedArtifactPlanOptions['replan']> {
  if (replan !== undefined) return replan;
  throw new Error(
    'Generated-artifact base revision changed before materialization.',
  );
}

function assertSameCanonicalRoot(
  original: LiminaArtifactNamespace,
  replanned: LiminaArtifactNamespace,
): void {
  if (replanned.canonicalRootDir === original.canonicalRootDir) return;
  throw new Error(
    'Generated-artifact replan changed the canonical lease root.',
  );
}

function assertReplannedRevision(
  plan: ArtifactPlan,
  currentRevision: ArtifactPlan['baseRevision'],
): void {
  if (currentRevision === plan.baseRevision) return;
  throw new Error(
    'Generated-artifact base revision changed after the single allowed replan.',
  );
}

async function replanOnce(options: {
  namespace: LiminaArtifactNamespace;
  replan: NonNullable<MaterializeGeneratedArtifactPlanOptions['replan']>;
  scope?: BuildArtifactScope;
}) {
  const replanned = await options.replan();
  assertWritablePlan(replanned.namespace, replanned.plan);
  assertSameCanonicalRoot(options.namespace, replanned.namespace);
  if (replanned.plan.scope?.directory !== options.scope?.directory) {
    throw new Error('Generated-artifact replan changed the ownership scope.');
  }
  const current = await readMaterializationStateSnapshot(
    replanned.namespace,
    replanned.plan.scope,
  );
  assertReplannedRevision(replanned.plan, current.revision);
  return { ...replanned, current };
}

async function selectValidatedPlan(options: {
  wasApplied?: boolean;
  markerPresent: boolean;
  namespace: LiminaArtifactNamespace;
  plan: ArtifactPlan;
  replan?: MaterializeGeneratedArtifactPlanOptions['replan'];
}): Promise<{
  current: Awaited<ReturnType<typeof readMaterializationStateSnapshot>>;
  namespace: LiminaArtifactNamespace;
  plan: ArtifactPlan;
  recovered: boolean;
}> {
  const current = await readMaterializationStateSnapshot(
    options.namespace,
    options.plan.scope,
  );
  const expected = options.wasApplied
    ? options.plan.desiredRevision
    : options.plan.baseRevision;
  if (!options.markerPresent && current.revision === expected) {
    return {
      current,
      namespace: options.namespace,
      plan: options.plan,
      recovered: false,
    };
  }
  const replanned = await replanOnce({
    namespace: options.namespace,
    replan: requireReplan(options.replan),
    scope: options.plan.scope,
  });
  return {
    ...replanned,
    recovered: options.markerPresent,
  };
}

interface MaterializedArtifactPlan {
  namespace: LiminaArtifactNamespace;
  plan: ArtifactPlan;
  verified?: VerifiedArtifactFiles;
}

async function materializeUnderWriteLease(options: {
  leaseOwner: Awaited<
    ReturnType<typeof acquireCrossProcessWriteLease>
  >['owner'];
  materialization: MaterializeGeneratedArtifactPlanOptions;
  namespace: LiminaArtifactNamespace;
  plan: ArtifactPlan;
}): Promise<MaterializedArtifactPlan> {
  const oldMarker = await readMaterializationMarker(
    options.namespace,
    options.plan.scope,
  );
  const selected = await selectValidatedPlan({
    wasApplied: options.materialization.wasApplied,
    markerPresent: oldMarker !== null,
    namespace: options.namespace,
    plan: options.plan,
    replan: options.materialization.replan,
  });
  return observeAsyncWork(
    currentProfile(),
    'graph.apply.artifacts',
    async () => {
      const current = selected.current;
      const orderedChanges = orderArtifactChanges(selected.plan);
      await validateArtifactPlanSafety({
        materialization: options.materialization,
        namespace: selected.namespace,
        orderedChanges,
        plan: selected.plan,
      });
      for (const change of orderedChanges) {
        if (change.status === 'delete') continue;
        const source = change.artifact.byteSource;
        source?.assertCurrent?.();
        source?.verify(source.chunks());
      }
      const marker = createMaterializationMarker({
        baseRevision: selected.plan.baseRevision,
        currentOwnedPaths: current.ownedPaths,
        desiredRevision: selected.plan.desiredRevision,
        oldMarker,
        owner: options.leaseOwner,
        planBaseOwnedPaths: selected.plan.baseOwnedPaths,
        planDeletePaths: selected.plan.changes.flatMap((change) =>
          change.status === 'delete'
            ? [toArtifactNamespaceRelativePath(selected.namespace, change.path)]
            : [],
        ),
        targetOwnedPaths: selected.plan.ownedPaths,
      });
      if (
        workflowMode() === 'active' &&
        !hasMaterializationCompleteness(options.plan, selected.plan)
      )
        throw new CandidateAdmissionUnavailable([
          'Compilation evidence is incomplete before materialization.',
        ]);
      const targetOwnedPaths = new Set(marker.targetOwnedPaths);
      const isNoOp =
        !selected.recovered &&
        options.materialization.removeMarker === undefined &&
        options.materialization.beforeMutation === undefined &&
        current.revision === selected.plan.desiredRevision &&
        ((options.materialization.wasApplied &&
          selected.plan === options.plan) ||
          (orderedChanges.every((change) => change.status === 'unchanged') &&
            marker.ownedPathUniverse.every((ownedPath) =>
              targetOwnedPaths.has(ownedPath),
            )));
      if (isNoOp) {
        return { namespace: selected.namespace, plan: selected.plan };
      }
      assertNoCheckerReaders(
        checkerConfigRoot(selected.namespace, selected.plan.scope),
      );
      await writeMaterializationMarker({
        marker,
        namespace: selected.namespace,
        scope: selected.plan.scope,
      });
      const targetArtifacts = getTargetArtifacts(
        selected.namespace,
        selected.plan,
      );
      await writeTargetArtifacts({
        force: selected.recovered,
        manifestOnly: false,
        materialization: options.materialization,
        namespace: selected.namespace,
        orderedChanges,
      });
      await deleteNonTargetOwnedPaths({
        materialization: options.materialization,
        namespace: selected.namespace,
        ownedPathUniverse: marker.ownedPathUniverse,
        targetOwnedPaths,
      });
      await writeTargetArtifacts({
        force: selected.recovered,
        manifestOnly: true,
        materialization: options.materialization,
        namespace: selected.namespace,
        orderedChanges,
      });
      const verified = await verifyDesiredTree({
        namespace: selected.namespace,
        plan: selected.plan,
        targetArtifacts,
      });
      await (
        options.materialization.removeMarker ?? removeMaterializationMarker
      )(selected.namespace, selected.plan.scope);
      return { namespace: selected.namespace, plan: selected.plan, verified };
    },
    'artifact-application-failed',
  );
}

export async function materializeGeneratedArtifactPlan(
  namespace: LiminaArtifactNamespace,
  plan: ArtifactPlan,
  options: MaterializeGeneratedArtifactPlanOptions = {},
): Promise<MaterializedArtifactPlan> {
  assertWritablePlan(namespace, plan);
  const lease = await acquireCrossProcessWriteLease(
    namespace.canonicalRootDir,
    options.lease,
  );
  try {
    return await materializeUnderWriteLease({
      leaseOwner: lease.owner,
      materialization: options,
      namespace,
      plan,
    });
  } finally {
    await lease.release();
  }
}

export async function withGeneratedArtifactReadLease<T>(
  namespace: LiminaArtifactNamespace,
  operation: () => Promise<T>,
  options: CrossProcessLeaseOptions & {
    readonly scope?: BuildArtifactScope;
  } = {},
): Promise<T> {
  const lease = await acquireCrossProcessReadLease(
    namespace.canonicalRootDir,
    options,
  );
  try {
    const marker = await readMaterializationMarker(namespace, options.scope);
    if (marker !== null) {
      throw new MaterializationRecoveryRequired(
        'Generated-artifact materialization was interrupted; a writer must recover it before readers can continue.',
      );
    }
    return await operation();
  } finally {
    await lease.release();
  }
}
