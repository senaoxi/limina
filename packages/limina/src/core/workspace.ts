import type { ResolvedLiminaInputs } from '#config/runner';
import {
  collectImporters,
  collectRawWorkspacePackages,
  findPackageForSpecifier,
  type ImporterInfo,
  type PackageOwner,
  readSelectedWorkspacePackages,
  type WorkspacePackage,
  type WorkspaceSelection,
} from '#core/workspace/actions';
import path from 'pathe';
import { AnalysisInputDriftError } from './analysis-cache/contracts';
import { EpochInputs } from './analysis-cache/epoch-inputs';
import {
  collectWorkspaceDependencyDeclarations,
  type WorkspaceDependencyDeclaration,
} from './packages/authority';
import { mapPromise } from './promise';
import {
  cloneImporterInfo,
  clonePackageOwner,
  clonePackageOwners,
  cloneValidatedWorkspaceContext,
  cloneWorkspaceDependencyDeclaration,
  cloneWorkspacePackage,
  cloneWorkspacePackages,
  cloneWorkspaceRegionTopology,
} from './workspace/clones';
import {
  createWorkspaceLookupIndex,
  type WorkspaceLookupIndex,
} from './workspace/lookup';
import {
  collectWorkspaceRegionTopology,
  type WorkspaceRegionTopology,
} from './workspace/regions';
import {
  type DirectoryReplay,
  type ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from './workspace/validated-context';

export interface WorkspaceCoreMetricsRecorder {
  record(measurement: {
    readonly count?: number;
    readonly kind?: string;
    readonly name:
      | 'canonical-path-cache-hit'
      | 'canonical-path-cache-miss'
      | 'canonical-path'
      | 'provider-cache-hit'
      | 'provider-cache-miss'
      | 'workspace-directory-index-entry'
      | 'workspace-importer-ancestor-visit'
      | 'workspace-negative-lookup'
      | 'workspace-path-trie-segment-visit'
      | 'workspace-path-classification-hit'
      | 'workspace-path-classification-miss';
    readonly provider?: string;
  }): void;
}

export interface WorkspaceValidatedHandoff {
  readonly context: ValidatedWorkspaceContext;
  readonly inputs: EpochInputs;
}

export interface WorkspaceCoreDependencies {
  readonly deferOutputFields?: boolean;
  readonly handoff?: WorkspaceValidatedHandoff;
  readonly selection?: WorkspaceSelection;
  readonly runWithInputs?: <T>(operation: () => T) => T;
  readonly collectRawWorkspacePackages?: (
    config: ResolvedLiminaInputs,
  ) => Promise<WorkspacePackage[]>;
}

export class WorkspaceCore {
  readonly #deferOutputFields: boolean;
  readonly #handoff: WorkspaceValidatedHandoff | undefined;
  readonly #runWithInputs: <T>(operation: () => T) => T;
  readonly #collectRawWorkspacePackages: (
    config: ResolvedLiminaInputs,
  ) => Promise<WorkspacePackage[]>;

  readonly #config: ResolvedLiminaInputs;

  readonly #metrics: WorkspaceCoreMetricsRecorder | undefined;

  readonly #rawPackagesInputs = new EpochInputs();

  readonly #topologyInputs = new EpochInputs();

  #resolvedTopology: ValidatedWorkspaceContext | undefined;

  #importersPromise: Promise<ImporterInfo[]> | undefined;

  #lookupIndexPromise: Promise<WorkspaceLookupIndex> | undefined;

  #ownersPromise: Promise<PackageOwner[]> | undefined;

  #pathIndexPromise: Promise<WorkspaceRegionPathIndex> | undefined;

  #rawPackagesPromise: Promise<WorkspacePackage[]> | undefined;

  #topologyPromise: Promise<ValidatedWorkspaceContext> | undefined;

  #workspaceDependenciesPromise:
    | Promise<WorkspaceDependencyDeclaration[]>
    | undefined;

  constructor(
    config: ResolvedLiminaInputs,
    metrics?: WorkspaceCoreMetricsRecorder,
    dependencies: WorkspaceCoreDependencies = {},
  ) {
    this.#handoff = dependencies.handoff;
    this.#deferOutputFields = dependencies.deferOutputFields === true;
    const selection = dependencies.selection;
    this.#collectRawWorkspacePackages =
      dependencies.collectRawWorkspacePackages ??
      (selection
        ? async () => readSelectedWorkspacePackages(selection)
        : collectRawWorkspacePackages);
    this.#runWithInputs = inputRunner(dependencies);
    this.#config = config;
    this.#metrics = metrics;
  }

  #recordProviderCache(kind: 'hit' | 'miss', provider: string): void {
    this.#metrics?.record({
      kind: provider,
      name: kind === 'hit' ? 'provider-cache-hit' : 'provider-cache-miss',
      provider: 'workspace-core',
    });
  }

  get rootDir(): string {
    return this.#config.rootDir;
  }

  getRawPackages(): Promise<WorkspacePackage[]> {
    this.#rawPackagesPromise ??= this.#runWithInputs(() =>
      this.#rawPackagesInputs.collect(() =>
        this.#collectRawWorkspacePackages(this.#config),
      ),
    );
    return mapPromise(this.#rawPackagesPromise, cloneWorkspacePackages);
  }

  getPackages(): Promise<WorkspacePackage[]> {
    return mapPromise(this.getRegionTopology(), (topology) =>
      cloneWorkspacePackages(topology.packages),
    );
  }

  getRegionTopology(): Promise<WorkspaceRegionTopology> {
    return mapPromise(this.getValidatedContext(), cloneWorkspaceRegionTopology);
  }

  hydrateValidatedContext(context: ValidatedWorkspaceContext): void {
    const cloned = cloneValidatedWorkspaceContext(context);
    this.#resolvedTopology = cloned;
    this.#topologyPromise = Promise.resolve(cloned);
  }

  getValidatedContext(
    replay?: DirectoryReplay,
  ): Promise<ValidatedWorkspaceContext> {
    this.#topologyPromise ??= (async () => {
      const handoff = this.#handoff;
      if (handoff !== undefined) {
        const reused = await this.#runWithInputs(async () => {
          try {
            await handoff.inputs.assertStable();
            handoff.inputs.publish();
            this.#topologyInputs.append(handoff.inputs);
            return cloneValidatedWorkspaceContext(handoff.context);
          } catch (error) {
            if (error instanceof AnalysisInputDriftError) return null;
            throw error;
          }
        });
        if (reused !== null) {
          this.#resolvedTopology = reused;
          return reused;
        }
      }
      const rawPackages = await this.getRawPackages();
      const topology = await this.#runWithInputs(() =>
        this.#topologyInputs.collect(() =>
          collectWorkspaceRegionTopology(this.#config, {
            provider: collectRawWorkspacePackages,
            deferOutputFields: this.#deferOutputFields,
            rawPackages,
            replay,
          }),
        ),
      );
      const cloned = cloneValidatedWorkspaceContext(
        topology as ValidatedWorkspaceContext,
      );
      this.#resolvedTopology = cloned;
      return cloned;
    })();

    return mapPromise(this.#topologyPromise, cloneValidatedWorkspaceContext);
  }

  captureValidatedHandoff(): WorkspaceValidatedHandoff | undefined {
    if (this.#resolvedTopology === undefined) return undefined;
    const inputs = new EpochInputs();
    inputs.append(this.#rawPackagesInputs);
    inputs.append(this.#topologyInputs);
    inputs.compact();
    return {
      context: this.#resolvedTopology,
      inputs,
    };
  }

  getPackageOwners(): Promise<PackageOwner[]> {
    this.#ownersPromise ??= mapPromise(this.getPackages(), (packages) =>
      packages
        .map((workspacePackage) => ({
          directory: workspacePackage.directory,
          manifest: workspacePackage.manifest,
          ...(workspacePackage.name && { name: workspacePackage.name }),
          packageJsonPath: path.join(
            workspacePackage.directory,
            'package.json',
          ),
        }))
        .sort((left, right) => right.directory.length - left.directory.length)
        .map(clonePackageOwner),
    );

    return mapPromise(this.#ownersPromise, clonePackageOwners);
  }

  async findPackageBySpecifier(
    specifier: string,
  ): Promise<WorkspacePackage | null> {
    const workspacePackage = findPackageForSpecifier(
      specifier,
      await this.getPackages(),
    );

    return workspacePackage ? cloneWorkspacePackage(workspacePackage) : null;
  }

  async getImporters(): Promise<ImporterInfo[]> {
    this.#importersPromise ??= mapPromise(this.getPackages(), (packages) =>
      collectImporters(this.#config, packages).map(cloneImporterInfo),
    );

    return mapPromise(this.#importersPromise, (importers) =>
      importers.map(cloneImporterInfo),
    );
  }

  async getWorkspaceDependencyDeclarations(): Promise<
    WorkspaceDependencyDeclaration[]
  > {
    this.#workspaceDependenciesPromise ??= mapPromise(
      this.getValidatedContext(),
      (context) =>
        collectWorkspaceDependencyDeclarations(context).map(
          cloneWorkspaceDependencyDeclaration,
        ),
    );

    return mapPromise(this.#workspaceDependenciesPromise, (declarations) =>
      declarations.map(cloneWorkspaceDependencyDeclaration),
    );
  }

  getPathIndex(): Promise<WorkspaceRegionPathIndex> {
    if (this.#pathIndexPromise) {
      this.#recordProviderCache('hit', 'workspace-path-index');
      return this.#pathIndexPromise;
    }

    this.#recordProviderCache('miss', 'workspace-path-index');
    this.#pathIndexPromise = mapPromise(
      this.getValidatedContext(),
      (context) => new WorkspaceRegionPathIndex(context, this.#metrics),
    );
    return this.#pathIndexPromise;
  }

  getLookupIndex(): Promise<WorkspaceLookupIndex> {
    if (this.#lookupIndexPromise) {
      this.#recordProviderCache('hit', 'workspace-lookup-index');
      return this.#lookupIndexPromise;
    }

    this.#recordProviderCache('miss', 'workspace-lookup-index');
    this.#lookupIndexPromise = mapPromise(
      Promise.all([
        this.getImporters(),
        this.getPackageOwners(),
        this.getPackages(),
        this.getPathIndex(),
      ]),
      ([importers, owners, packages, pathIndex]) =>
        createWorkspaceLookupIndex({
          importers,
          owners,
          packages,
          pathIndex,
          rootDir: this.rootDir,
          metrics: this.#metrics,
        }),
    );
    return this.#lookupIndexPromise;
  }
}

function inputRunner(
  dependencies: WorkspaceCoreDependencies,
): <T>(operation: () => T) => T {
  return dependencies.runWithInputs ?? ((operation) => operation());
}
