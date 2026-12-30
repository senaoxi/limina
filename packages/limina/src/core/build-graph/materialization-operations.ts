import { compareCodeUnits } from '#utils/collections';
import { rm } from 'node:fs/promises';
import { performAtomicJsonWrite } from '../../check-reporting/atomic-write-operation';
import {
  assertArtifactPathLexicallyContained,
  assertArtifactPathOperationSafe,
  assertArtifactPlanPathsOperationSafe,
  ensureArtifactParentDirectory,
  type LiminaArtifactNamespace,
  resolveArtifactNamespaceRelativePath,
} from '../../domain/artifacts/namespace';
import type { ArtifactChange, ArtifactPlan } from '../../domain/artifacts/plan';
import { reserveEvidenceBytes } from '../../utils/evidence-budget';
import { readArtifactBytes } from './artifact-file-bytes';
import {
  captureRevisionStampsAndSizes,
  createMaterializationRevisionFromFiles,
  recordVerifiedMaterializationRevision,
} from './materialization-state';
import type { MaterializeGeneratedArtifactPlanOptions } from './materializer';

function isGeneratedManifestChange(change: ArtifactChange): boolean {
  return (
    change.status !== 'delete' && change.artifact.kind === 'generated-manifest'
  );
}

function getArtifactChangePath(change: ArtifactChange): string {
  return change.status === 'delete' ? change.path : change.artifact.path;
}

function compareArtifactChanges(
  left: ArtifactChange,
  right: ArtifactChange,
): number {
  const manifestDifference =
    Number(isGeneratedManifestChange(left)) -
    Number(isGeneratedManifestChange(right));
  return manifestDifference === 0
    ? compareCodeUnits(
        getArtifactChangePath(left),
        getArtifactChangePath(right),
      )
    : manifestDifference;
}

export function orderArtifactChanges(plan: ArtifactPlan): ArtifactChange[] {
  return [...plan.changes].sort(compareArtifactChanges);
}

function assertTargetPathsContained(
  namespace: LiminaArtifactNamespace,
  targetPaths: readonly string[],
): void {
  for (const targetPath of targetPaths) {
    assertArtifactPathLexicallyContained(namespace, targetPath);
  }
}

function assertOwnedPathsContained(
  namespace: LiminaArtifactNamespace,
  ownedPaths: readonly string[],
): void {
  for (const ownedPath of ownedPaths) {
    resolveArtifactNamespaceRelativePath(namespace, ownedPath);
  }
}

function recordMutation(
  options: MaterializeGeneratedArtifactPlanOptions,
  kind: string,
): void {
  options.metrics?.record({
    kind,
    name: 'artifact-mutation',
    provider: 'artifact-materializer',
  });
}

async function applyDeleteChange(
  namespace: LiminaArtifactNamespace,
  change: Extract<ArtifactChange, { status: 'delete' }>,
  options: MaterializeGeneratedArtifactPlanOptions,
): Promise<void> {
  await assertArtifactPathOperationSafe(namespace, change.path, {
    metrics: options.metrics,
    phase: 'immediate',
    targetKind: 'file',
  });
  await options.beforeMutation?.(change);
  recordMutation(options, 'delete');
  await rm(change.path, { force: true });
}

async function applyWriteChange(
  namespace: LiminaArtifactNamespace,
  change: Exclude<ArtifactChange, { status: 'delete' | 'unchanged' }>,
  options: MaterializeGeneratedArtifactPlanOptions,
): Promise<void> {
  await ensureArtifactParentDirectory(namespace, change.artifact.path, {
    metrics: options.metrics,
  });
  await assertArtifactPathOperationSafe(namespace, change.artifact.path, {
    metrics: options.metrics,
    phase: 'immediate',
    targetKind: 'file',
  });
  await options.beforeMutation?.(change);
  recordMutation(options, change.status);
  const { artifact } = change;
  const source = artifact.byteSource;
  if (source !== undefined) {
    source.assertCurrent?.();
    const reservation = reserveEvidenceBytes('disk', 0);
    try {
      await performAtomicJsonWrite({
        namespace,
        options: {
          writePayload: async (handle) => {
            let bytes = 0;
            for (const chunk of source.chunks()) {
              bytes +=
                typeof chunk === 'string'
                  ? Buffer.byteLength(chunk)
                  : chunk.byteLength;
              reservation.resize(bytes);
              await handle.writeFile(chunk);
            }
          },
          verifyTemporary: (path) => source.verify(readArtifactBytes(path)),
        },
        targetPath: artifact.path,
        value: undefined,
      });
    } finally {
      reservation.release();
    }
    return;
  }
  await performAtomicJsonWrite({
    namespace,
    options: {
      appendNewline: false,
      serialize: () =>
        typeof artifact.content === 'string'
          ? artifact.content
          : Buffer.from(artifact.content).toString(),
    },
    targetPath: artifact.path,
    value: artifact.content,
  });
}

export async function validateArtifactPlanSafety(options: {
  materialization: MaterializeGeneratedArtifactPlanOptions;
  namespace: LiminaArtifactNamespace;
  orderedChanges: readonly ArtifactChange[];
  plan: ArtifactPlan;
}): Promise<void> {
  const targetPaths = options.orderedChanges.map(getArtifactChangePath);
  assertTargetPathsContained(options.namespace, targetPaths);
  assertOwnedPathsContained(options.namespace, options.plan.ownedPaths);
  await assertArtifactPlanPathsOperationSafe(options.namespace, targetPaths, {
    metrics: options.materialization.metrics,
  });
  await options.materialization.afterPlanSafetyValidation?.();
}

type TargetArtifact = Exclude<ArtifactChange, { status: 'delete' }>['artifact'];

export function getTargetArtifacts(
  namespace: LiminaArtifactNamespace,
  plan: ArtifactPlan,
): Map<string, TargetArtifact> {
  const ownedByAbsolutePath = new Map<string, string>();
  for (const ownedPath of plan.ownedPaths) {
    const absolutePath = resolveArtifactNamespaceRelativePath(
      namespace,
      ownedPath,
    );
    if (!ownedByAbsolutePath.has(absolutePath)) {
      ownedByAbsolutePath.set(absolutePath, ownedPath);
    }
  }
  const artifacts = new Map<string, TargetArtifact>();
  for (const change of plan.changes) {
    if (change.status === 'delete') continue;
    const ownedPath = ownedByAbsolutePath.get(change.artifact.path);
    if (ownedPath !== undefined) artifacts.set(ownedPath, change.artifact);
  }
  return artifacts;
}

export async function deleteNonTargetOwnedPaths(options: {
  namespace: LiminaArtifactNamespace;
  ownedPathUniverse: readonly string[];
  targetOwnedPaths: ReadonlySet<string>;
  materialization: MaterializeGeneratedArtifactPlanOptions;
}): Promise<void> {
  for (const relativePath of options.ownedPathUniverse) {
    if (options.targetOwnedPaths.has(relativePath)) continue;
    await applyDeleteChange(
      options.namespace,
      {
        path: resolveArtifactNamespaceRelativePath(
          options.namespace,
          relativePath,
        ),
        status: 'delete',
      },
      options.materialization,
    );
  }
}

function isSkipsUnchangedChange(
  isForce: boolean,
  change: ArtifactChange,
): boolean {
  return !isForce && change.status === 'unchanged';
}

function shouldWriteChange(options: {
  change: ArtifactChange;
  force: boolean;
  manifestOnly: boolean;
}): options is {
  change: Exclude<ArtifactChange, { status: 'delete' }>;
  force: boolean;
  manifestOnly: boolean;
} {
  return (
    !(
      options.change.status === 'delete' ||
      isSkipsUnchangedChange(options.force, options.change)
    ) && isGeneratedManifestChange(options.change) === options.manifestOnly
  );
}

function asWriteChange(
  change: Exclude<ArtifactChange, { status: 'delete' }>,
): Exclude<ArtifactChange, { status: 'delete' | 'unchanged' }> {
  return change.status === 'unchanged'
    ? { artifact: change.artifact, status: 'update' }
    : change;
}

const maxConcurrentArtifactWrites = 16;

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  let hasFailed = false;
  const runWorker = async () => {
    while (!hasFailed) {
      const current = index++;
      if (current >= items.length) return;
      try {
        await worker(items[current]!);
      } catch (error) {
        hasFailed = true;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, runWorker),
  );
}

export async function writeTargetArtifacts(options: {
  force: boolean;
  manifestOnly: boolean;
  materialization: MaterializeGeneratedArtifactPlanOptions;
  namespace: LiminaArtifactNamespace;
  orderedChanges: readonly ArtifactChange[];
}): Promise<void> {
  const changes = options.orderedChanges.filter(
    (change): change is Exclude<ArtifactChange, { status: 'delete' }> =>
      shouldWriteChange({ ...options, change }),
  );
  const plainChanges: Exclude<ArtifactChange, { status: 'delete' }>[] = [];
  const sequentialChanges: Exclude<ArtifactChange, { status: 'delete' }>[] = [];
  const seenPaths = new Set<string>();
  const canParallelize =
    !options.manifestOnly &&
    options.materialization.beforeMutation === undefined &&
    changes.length > 1;
  if (canParallelize) {
    for (const change of changes) {
      if (
        change.artifact.byteSource === undefined &&
        !seenPaths.has(change.artifact.path)
      ) {
        seenPaths.add(change.artifact.path);
        plainChanges.push(change);
      } else {
        sequentialChanges.push(change);
      }
    }
  } else {
    sequentialChanges.push(...changes);
  }
  if (plainChanges.length > 0) {
    await runWithConcurrency(
      plainChanges,
      maxConcurrentArtifactWrites,
      (change) =>
        applyWriteChange(
          options.namespace,
          asWriteChange(change),
          options.materialization,
        ),
    );
  }
  for (const change of sequentialChanges) {
    await applyWriteChange(
      options.namespace,
      asWriteChange(change),
      options.materialization,
    );
  }
}

export interface VerifiedArtifactFiles {
  readonly paths: readonly string[];
  readonly stamps: readonly string[];
}

export async function verifyDesiredTree(options: {
  namespace: LiminaArtifactNamespace;
  plan: ArtifactPlan;
  targetArtifacts: Map<string, TargetArtifact>;
}): Promise<VerifiedArtifactFiles | undefined> {
  const ownedPaths = options.plan.ownedPaths;
  const absolutePaths: string[] = [];
  for (const relativePath of ownedPaths) {
    if (!options.targetArtifacts.has(relativePath)) {
      throw new Error(
        `Generated-artifact plan is missing desired content for ${relativePath}.`,
      );
    }
    absolutePaths.push(
      resolveArtifactNamespaceRelativePath(options.namespace, relativePath),
    );
  }
  const { stamps: beforeStamps, byteLengths } =
    captureRevisionStampsAndSizes(absolutePaths);
  const actualRevision = await createMaterializationRevisionFromFiles(
    ownedPaths.map((relativePath, index) => ({
      path: relativePath,
      absolutePath: absolutePaths[index]!,
      byteLength: byteLengths[index],
    })),
    { shouldAllowMissing: false },
  );
  if (actualRevision === options.plan.desiredRevision) {
    const stamps = recordVerifiedMaterializationRevision(
      options.namespace,
      ownedPaths,
      absolutePaths,
      beforeStamps,
      actualRevision,
      options.plan.scope,
    );
    return stamps && { paths: absolutePaths, stamps };
  }
  throw new Error(
    'Generated-artifact desired tree verification failed after materialization.',
  );
}
