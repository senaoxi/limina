import {
  type MutationBoundarySnapshot,
  preflightMutationBoundary,
  recheckMutationBoundary,
} from '#utils/mutation-boundary';
import type { ManagedCheckerWriterScope } from '#utils/mutation/checker-writers';
import { toRelativePath } from '#utils/path';
import type { TypecheckTarget } from '../targets';
import { invalidateStaleBuildInfo } from './build-info';
import { withTargetLeafConfigPass } from './config';
import { proveManagedCheckerMutationContext } from './proof';
import {
  ManagedCheckerEmitBoundaryError,
  type ManagedMutationCoordinatorOptions,
  type ProvenManagedCheckerMutationContext,
} from './types';

async function collectInitialProofs(
  options: ManagedMutationCoordinatorOptions,
): Promise<Map<TypecheckTarget['id'], ProvenManagedCheckerMutationContext>> {
  return withTargetLeafConfigPass(options.generatedGraph, async () => {
    const entries = await Promise.all(
      options.targets.map(
        async (target) =>
          [
            target.id,
            await proveManagedCheckerMutationContext({
              artifactNamespace: options.artifactNamespace,
              checkers: options.checkers,
              generatedGraph: options.generatedGraph,
              projectRootDir: options.config.rootDir,
              target,
              workspaceContext: options.workspaceContext,
            }),
          ] as const,
      ),
    );
    return new Map(entries);
  });
}

function getAllMutationTargets(
  proofs: ReadonlyMap<unknown, ProvenManagedCheckerMutationContext>,
) {
  return proofs
    .values()
    .flatMap((proof) => proof.mutationTargets)
    .toArray();
}

function assertMatchingProof(options: {
  current: ProvenManagedCheckerMutationContext;
  expected: ProvenManagedCheckerMutationContext | undefined;
  message: string;
}): void {
  if (options.expected !== undefined) {
    if (options.current.fingerprint === options.expected.fingerprint) return;
  }
  throw new ManagedCheckerEmitBoundaryError(options.message);
}

export class ManagedCheckerMutationCoordinator {
  static async create(
    options: ManagedMutationCoordinatorOptions,
  ): Promise<ManagedCheckerMutationCoordinator> {
    const initialProofs = await collectInitialProofs(options);
    const snapshot = await preflightMutationBoundary(
      getAllMutationTargets(initialProofs),
    );
    return new ManagedCheckerMutationCoordinator(
      options,
      initialProofs,
      initialProofs.size === 1 ? snapshot.fingerprint : undefined,
    );
  }

  readonly #initialBoundaryFingerprint: string | undefined;

  readonly #initialProofs: ReadonlyMap<
    TypecheckTarget['id'],
    ProvenManagedCheckerMutationContext
  >;

  readonly #layerProofs = new Map<
    TypecheckTarget['id'],
    ProvenManagedCheckerMutationContext
  >();

  readonly #layerSnapshots = new Map<
    TypecheckTarget['id'],
    MutationBoundarySnapshot
  >();

  readonly #options: ManagedMutationCoordinatorOptions;
  readonly #refreshBuildInfo = new Set<string>();

  private constructor(
    options: ManagedMutationCoordinatorOptions,
    initialProofs: ReadonlyMap<
      TypecheckTarget['id'],
      ProvenManagedCheckerMutationContext
    >,
    initialBoundaryFingerprint: string | undefined,
  ) {
    this.#initialBoundaryFingerprint = initialBoundaryFingerprint;
    this.#options = options;
    this.#initialProofs = initialProofs;
  }

  async #captureLayerSnapshots(
    proofs: readonly ProvenManagedCheckerMutationContext[],
    previousFingerprint?: string,
  ): Promise<void> {
    if (proofs.length === 1) {
      const proof = proofs[0]!;
      this.#layerSnapshots.set(
        proof.targetId,
        await preflightMutationBoundary(
          proof.mutationTargets,
          previousFingerprint,
        ),
      );
      return;
    }
    const snapshots = await Promise.all(
      proofs.map(
        async (proof) =>
          [
            proof.targetId,
            await preflightMutationBoundary(
              proof.mutationTargets,
              previousFingerprint,
            ),
          ] as const,
      ),
    );
    for (const [targetId, snapshot] of snapshots) {
      this.#layerSnapshots.set(targetId, snapshot);
    }
  }

  async #prove(
    target: TypecheckTarget,
  ): Promise<ProvenManagedCheckerMutationContext> {
    return proveManagedCheckerMutationContext({
      artifactNamespace: this.#options.artifactNamespace,
      checkers: this.#options.checkers,
      generatedGraph: this.#options.generatedGraph,
      projectRootDir: this.#options.config.rootDir,
      target,
      workspaceContext: this.#options.workspaceContext,
    });
  }

  projectedOutputPaths(target: TypecheckTarget): readonly string[] {
    return this.#initialProofs.get(target.id)?.projectedOutputPaths ?? [];
  }

  writerScopes(target: TypecheckTarget): readonly ManagedCheckerWriterScope[] {
    const proof = this.#initialProofs.get(target.id);
    if (!proof)
      throw new ManagedCheckerEmitBoundaryError(
        `No managed checker mutation proof for ${target.configPath}.`,
      );
    return proof.buildStateProofs.map((leaf) => leaf.writerScope);
  }

  requireBuildInfoRefresh(scopes: readonly ManagedCheckerWriterScope[]): void {
    for (const scope of scopes) this.#refreshBuildInfo.add(scope.producer);
  }

  async beforeLayerRun(
    targets: readonly TypecheckTarget[],
    authorize?: () => Promise<void>,
  ): Promise<void> {
    const layerProofs = await withTargetLeafConfigPass(
      this.#options.generatedGraph,
      async () => {
        const computed = await Promise.all(
          targets.map((target) => this.#prove(target)),
        );
        const proofs: ProvenManagedCheckerMutationContext[] = [];
        for (const [index, target] of targets.entries()) {
          const current = computed[index]!;
          assertMatchingProof({
            current,
            expected: this.#initialProofs.get(target.id),
            message: `Managed checker emit proof drifted before provider layer: ${toRelativePath(this.#options.config.rootDir, target.configPath)}.`,
          });
          this.#layerProofs.set(target.id, current);
          proofs.push(current);
        }
        return proofs;
      },
    );
    const layerSnapshot = await preflightMutationBoundary(
      layerProofs.flatMap((proof) => proof.mutationTargets),
      layerProofs.length === 1 ? this.#initialBoundaryFingerprint : undefined,
    );
    await authorize?.();
    const buildInfo = await invalidateStaleBuildInfo(
      layerProofs,
      this.#refreshBuildInfo,
    );
    await this.#captureLayerSnapshots(
      layerProofs,
      buildInfo === 'unchanged' && layerProofs.length === 1
        ? layerSnapshot.fingerprint
        : undefined,
    );
    for (const proof of layerProofs)
      for (const leaf of proof.buildStateProofs)
        this.#refreshBuildInfo.delete(leaf.writerScope.producer);
  }

  async beforeTargetRun(target: TypecheckTarget): Promise<void> {
    const current = await withTargetLeafConfigPass(
      this.#options.generatedGraph,
      () => this.#prove(target),
    );
    const expected =
      this.#layerProofs.get(target.id) ?? this.#initialProofs.get(target.id);
    assertMatchingProof({
      current,
      expected,
      message: `Managed checker emit proof drifted immediately before runner: ${toRelativePath(this.#options.config.rootDir, target.configPath)}.`,
    });
    const layerSnapshot = this.#layerSnapshots.get(target.id);
    if (layerSnapshot === undefined) {
      throw new ManagedCheckerEmitBoundaryError(
        `Managed checker target has no provider-layer boundary snapshot: ${toRelativePath(this.#options.config.rootDir, target.configPath)}.`,
      );
    }
    await recheckMutationBoundary(layerSnapshot);
  }
}
