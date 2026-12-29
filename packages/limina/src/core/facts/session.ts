import { currentIncrementalTrace } from '../../application/analysis/incremental-trace';
import {
  compressedEvidencePage,
  type CompressedEvidencePage,
  decodeEvidencePage,
} from '../analysis-cache/compressed-evidence-page';
import {
  currentEvidenceSpool,
  withProjectEvidence,
} from '../analysis-cache/evidence-scope';
import type { GovernedSourceUnit } from '../build-graph/types';
import type {
  ProjectDependencyCaches,
  ProjectDependencyCollection,
  ProjectDependencyRequest,
} from '../project-dependencies/contracts';
import { restoreDependencyEvidence } from '../project-dependencies/evidence';
import { createProjectSemanticCacheIdentity } from '../project-dependencies/identity';
import { collectProjectDependencies } from '../project-dependencies/provider';
import { collectRuntimeProjectDependencies } from '../project-dependencies/runtime-source';
import type { WorkspaceSourceBoundary } from '../typescript-semantic';
import type { FactProduct, SubscriptionPlan } from './subscription';

export class CoreSubscriptionViolationError extends Error {
  override readonly name = 'CoreSubscriptionViolationError';
  readonly product: FactProduct;
  readonly capabilities: readonly string[];

  constructor(product: FactProduct, capabilities: readonly string[]) {
    super(
      `Core fact product "${product}" is not subscribed by [${capabilities.join(', ')}].`,
    );
    this.product = product;
    this.capabilities = capabilities;
  }
}

export interface SubscribedCoreFactView {
  readonly plan: SubscriptionPlan;
  getRuntimeProjectDependencies(
    unit: GovernedSourceUnit,
  ): ProjectDependencyCollection;
  getWorkspaceSourceBoundary(): WorkspaceSourceBoundary;
}

class RuntimePage {
  readonly #page: CompressedEvidencePage;
  #current: WeakRef<ProjectDependencyCollection>;
  constructor(collection: ProjectDependencyCollection) {
    this.#page = compressedEvidencePage(collection);
    this.#current = new WeakRef(collection);
  }

  read(): ProjectDependencyCollection {
    const live = this.#current.deref();
    if (live !== undefined) return live;
    const decoded = decodeEvidencePage<ProjectDependencyCollection>(this.#page);
    for (const rows of [
      decoded.dependencies,
      decoded.failures,
      decoded.observations,
    ])
      for (const row of rows) restoreDependencyEvidence(row.evidence);
    this.#current = new WeakRef(decoded);
    return decoded;
  }
}

type RuntimeWork = ProjectDependencyCollection | RuntimePage;

function readRuntime(work: RuntimeWork): ProjectDependencyCollection {
  return work instanceof RuntimePage ? work.read() : work;
}

type GovernedRuntimeLoader = (
  unit: GovernedSourceUnit,
) => ProjectDependencyCollection | undefined;

/**
 * Provider-generation-scoped Core fact session.
 * Owns Stage A/B1 WorkspaceSourceBoundary publication, WorkIdentity-deduplicated
 * runtime & semantic dependency fact production, and subscription-enforced views.
 */
export class CoreFactSession {
  #workspaceSourceBoundary: WorkspaceSourceBoundary | undefined;
  readonly #projectDependencies: ProjectDependencyCaches;
  readonly #subscriptionPlan: SubscriptionPlan | undefined;
  readonly #runtimeDependenciesByWorkId = new Map<string, RuntimeWork>();
  readonly #governedRuntime = new Map<GovernedSourceUnit, RuntimeWork>();
  #loadGovernedRuntime: GovernedRuntimeLoader | undefined;
  #runtimeCollectionReuses = 0;

  getWorkspaceSourceBoundary = (): WorkspaceSourceBoundary => {
    if (this.#workspaceSourceBoundary !== undefined) {
      return this.#workspaceSourceBoundary;
    }
    throw new Error(
      'Workspace source boundary is unavailable before Stage A source membership preparation.',
    );
  };

  constructor(
    projectDependencies: ProjectDependencyCaches,
    subscriptionPlan?: SubscriptionPlan,
  ) {
    this.#projectDependencies = projectDependencies;
    this.#subscriptionPlan = subscriptionPlan;
  }

  getSubscriptionPlan(): SubscriptionPlan | undefined {
    return this.#subscriptionPlan;
  }

  getLockedWorkspaceSourceBoundary(): WorkspaceSourceBoundary {
    return (
      this.#projectDependencies.lockedWorkspaceSourceBoundary ??
      this.getWorkspaceSourceBoundary()
    );
  }

  publishWorkspaceSourceBoundary(boundary: WorkspaceSourceBoundary): void {
    this.#workspaceSourceBoundary = boundary;
  }

  hasWorkspaceSourceBoundary(): boolean {
    return this.#workspaceSourceBoundary !== undefined;
  }

  requireProduct(product: FactProduct): void {
    if (
      this.#subscriptionPlan !== undefined &&
      !this.#subscriptionPlan.products.includes(product)
    ) {
      throw new CoreSubscriptionViolationError(
        product,
        this.#subscriptionPlan.capabilities,
      );
    }
  }

  hasGovernedRuntime(unit: GovernedSourceUnit): boolean {
    return this.#governedRuntime.has(unit);
  }

  getGovernedRuntime(
    unit: GovernedSourceUnit,
  ): ProjectDependencyCollection | undefined {
    this.requireProduct('runtime-only');
    const work = this.#governedRuntime.get(unit);
    return work === undefined
      ? this.#loadGovernedRuntime?.(unit)
      : readRuntime(work);
  }

  registerGovernedRuntimeLoader(load: GovernedRuntimeLoader): void {
    this.#loadGovernedRuntime = load;
  }

  prepareRuntimeProjectDependencies(
    request: Omit<ProjectDependencyRequest, 'caches' | 'managedOutputLookup'>,
    unit?: GovernedSourceUnit,
  ): ProjectDependencyCollection {
    this.requireProduct('runtime-only');
    const workId = JSON.stringify([
      createProjectSemanticCacheIdentity(request.context),
      request.runtimeFileNames,
    ]);
    const cached = this.#runtimeDependenciesByWorkId.get(workId);
    if (cached !== undefined) {
      this.#runtimeCollectionReuses += 1;
      if (unit) this.#governedRuntime.set(unit, cached);
      const trace = currentIncrementalTrace();
      if (!trace) return readRuntime(cached);
      const started = trace.now();
      let result: ProjectDependencyCollection | undefined;
      try {
        result = readRuntime(cached);
        return result;
      } finally {
        trace.emit({
          kind: 'runtime-collection',
          config: trace.path(request.context.configPath),
          hit: true,
          fileSlots: 0,
          preparationHits: 0,
          preparationMisses: 0,
          directEvidence: 0,
          dependencies: result?.dependencies.length ?? 0,
          outcome: result?.failures.length === 0 ? 'completed' : 'failed',
          durationUs: trace.elapsed(started),
        });
      }
    }
    return withProjectEvidence(this.#projectDependencies, () => {
      const isPaged =
        currentEvidenceSpool() !== undefined &&
        request.context.semanticAuthority.family === 'typescript';
      const collection = collectRuntimeProjectDependencies({
        ...request,
        caches: isPaged
          ? { ...this.#projectDependencies, runtimeSourceResolvers: undefined }
          : this.#projectDependencies,
      });
      const work =
        isPaged &&
        (collection.dependencies.length > 0 ||
          collection.observations.length > 0)
          ? new RuntimePage(collection)
          : collection;
      this.#runtimeDependenciesByWorkId.set(workId, work);
      if (unit) this.#governedRuntime.set(unit, work);
      return collection;
    });
  }

  prepareSemanticProjectDependencies(
    request: Omit<ProjectDependencyRequest, 'caches'>,
  ): ProjectDependencyCollection {
    this.requireProduct('native');
    return withProjectEvidence(this.#projectDependencies, () =>
      collectProjectDependencies({
        ...request,
        caches: this.#projectDependencies,
      }),
    );
  }

  createSubscribedView(plan: SubscriptionPlan): SubscribedCoreFactView {
    const allowed = new Set<FactProduct>(plan.products);
    const requireProduct = (product: FactProduct): void => {
      if (!allowed.has(product)) {
        throw new CoreSubscriptionViolationError(product, plan.capabilities);
      }
    };
    return Object.freeze({
      plan,
      getRuntimeProjectDependencies: (
        unit: GovernedSourceUnit,
      ): ProjectDependencyCollection => {
        requireProduct('runtime-only');
        const collection = this.getGovernedRuntime(unit);
        if (collection === undefined)
          throw new Error(
            `Runtime facts have not been prepared for ${unit.configPath}.`,
          );
        return collection;
      },
      getWorkspaceSourceBoundary: (): WorkspaceSourceBoundary => {
        requireProduct('membership');
        return this.getWorkspaceSourceBoundary();
      },
    });
  }

  getFactCounters(): Readonly<{
    nativeResolutionReuses: number;
    runtimeCollectionReuses: number;
    runtimeOnlyResolutions: number;
  }> {
    return {
      nativeResolutionReuses:
        this.#projectDependencies.factCounters?.nativeResolutionReuses ?? 0,
      runtimeCollectionReuses: this.#runtimeCollectionReuses,
      runtimeOnlyResolutions:
        this.#projectDependencies.factCounters?.runtimeOnlyResolutions ?? 0,
    };
  }

  dispose(): void {
    this.#loadGovernedRuntime = undefined;
    this.#governedRuntime.clear();
    this.#runtimeDependenciesByWorkId.clear();
  }
}
