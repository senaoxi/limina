import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import {
  type MutationBoundarySnapshot,
  type MutationBoundaryTarget,
  preflightMutationBoundary,
  recheckMutationBoundary,
} from '#utils/mutation-boundary';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import ts from 'typescript';
import { createOutputMatcher } from '../../core/workspace/validated/descriptors/stability';
import { isDeclarationInputFile } from '../output/plan';
import {
  ManagedCheckerEmitBoundaryError,
  type ProvenManagedCheckerMutationContext,
} from './types';

// A declaration imported from a package output can change without a source
// timestamp or project reference telling the solution builder to recheck.
export function outputDeclarationVersion(
  inputs: ReadonlySet<string>,
  outputRoots: readonly string[],
  projected: ReadonlySet<string>,
): string | undefined {
  const isOutput = createOutputMatcher(outputRoots);
  const declarations: [string, string][] = [];
  for (const file of inputs) {
    if (!isDeclarationInputFile(file) || projected.has(file) || !isOutput(file))
      continue;
    const contents = ts.sys.readFile(file);
    if (contents !== undefined)
      declarations.push([file, analysisHash(contents)]);
  }
  return declarations.length === 0
    ? undefined
    : analysisHash(declarations.sort(([a], [b]) => compareCodeUnits(a, b)));
}

function hasMissingOutput(outputPaths: readonly string[]): boolean {
  return outputPaths.some((outputPath) => !existsSync(outputPath));
}

function indexFileBoundaryTargets(
  targets: readonly MutationBoundaryTarget[],
): Map<string, MutationBoundaryTarget> {
  const byPath = new Map<string, MutationBoundaryTarget>();
  for (const target of targets) {
    if (target.kind === 'file' && target.authority.scope === 'file') {
      byPath.set(target.path, target);
    }
  }
  return byPath;
}

export function findBuildInfoBoundaryTarget(
  buildInfoPath: string,
  targets: readonly MutationBoundaryTarget[],
  indexedFileTargets?: ReadonlyMap<string, MutationBoundaryTarget>,
): MutationBoundaryTarget {
  const boundaryTarget =
    indexedFileTargets === undefined
      ? targets.findLast((target) => {
          return (
            target.kind === 'file' &&
            target.authority.scope === 'file' &&
            target.path === buildInfoPath
          );
        })
      : indexedFileTargets.get(buildInfoPath);
  if (boundaryTarget !== undefined) return boundaryTarget;
  throw new ManagedCheckerEmitBoundaryError(
    `Managed checker build info has no authenticated mutation target: ${buildInfoPath}.`,
  );
}

function addStaleBuildInfoTargets(
  proof: ProvenManagedCheckerMutationContext,
  targetsByPath: Map<string, MutationBoundaryTarget>,
  refreshProducers: ReadonlySet<string>,
): void {
  let indexedFileTargets: Map<string, MutationBoundaryTarget> | undefined;
  for (const buildState of proof.buildStateProofs) {
    const buildInfoPath = buildState.tsBuildInfoPath;
    if (buildInfoPath === undefined || !existsSync(buildInfoPath)) continue;
    // Vue plugins can derive virtual source from the caller's environment.
    // Disk timestamps alone cannot establish freshness for these leaves.
    if (
      !buildState.requiresVuePluginRefresh &&
      !refreshProducers.has(buildState.writerScope.producer) &&
      !hasMissingOutput(buildState.outputPaths)
    )
      continue;
    indexedFileTargets ??= indexFileBoundaryTargets(proof.mutationTargets);
    targetsByPath.set(
      buildInfoPath,
      findBuildInfoBoundaryTarget(
        buildInfoPath,
        proof.mutationTargets,
        indexedFileTargets,
      ),
    );
  }
}

function collectStaleBuildInfoTargets(
  proofs: readonly ProvenManagedCheckerMutationContext[],
  refreshProducers: ReadonlySet<string>,
): MutationBoundaryTarget[] {
  const targetsByPath = new Map<string, MutationBoundaryTarget>();
  for (const proof of proofs) {
    addStaleBuildInfoTargets(proof, targetsByPath, refreshProducers);
  }
  return targetsByPath
    .values()
    .toArray()
    .sort((left, right) => compareCodeUnits(left.path, right.path));
}

async function captureTargetSnapshots(
  targets: readonly MutationBoundaryTarget[],
): Promise<Map<string, MutationBoundarySnapshot>> {
  const snapshots = new Map<string, MutationBoundarySnapshot>();
  for (const target of targets) {
    snapshots.set(target.path, await preflightMutationBoundary([target]));
  }
  return snapshots;
}

async function removeStaleTarget(options: {
  snapshot: MutationBoundarySnapshot;
  target: MutationBoundaryTarget;
}): Promise<void> {
  await recheckMutationBoundary(options.snapshot);
  await rm(options.target.path, { force: true });
}

function requireTargetSnapshot(
  target: MutationBoundaryTarget,
  snapshots: ReadonlyMap<string, MutationBoundarySnapshot>,
): MutationBoundarySnapshot {
  const snapshot = snapshots.get(target.path);
  if (snapshot !== undefined) return snapshot;
  throw new ManagedCheckerEmitBoundaryError(
    `Managed checker build info snapshot disappeared: ${target.path}.`,
  );
}

async function removeStaleTargets(
  targets: readonly MutationBoundaryTarget[],
  snapshots: ReadonlyMap<string, MutationBoundarySnapshot>,
): Promise<void> {
  for (const target of targets) {
    await removeStaleTarget({
      snapshot: requireTargetSnapshot(target, snapshots),
      target,
    });
  }
}

export async function invalidateStaleBuildInfo(
  proofs: readonly ProvenManagedCheckerMutationContext[],
  refreshProducers: ReadonlySet<string>,
): Promise<'unchanged' | 'invalidated'> {
  const staleTargets = collectStaleBuildInfoTargets(proofs, refreshProducers);
  if (staleTargets.length === 0) return 'unchanged';
  await preflightMutationBoundary(staleTargets);
  await removeStaleTargets(
    staleTargets,
    await captureTargetSnapshots(staleTargets),
  );
  return 'invalidated';
}
