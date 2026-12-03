import type { ResolvedLiminaConfig } from '#config/runner';
import type { AnalysisProviderSet } from '#core';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import type { SourceProjectFacts } from '../core/facts/source-projects';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import {
  type CheckCounter,
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import { type LiminaPreflightManager, resolvePreflight } from '../preflight';
import type {
  CaptureTaskReadView,
  TaskReadView,
} from '../preflight/task-read-view';
import type { SourceFinding } from './findings';
import { findWorkspaceRootPackage } from './import-authorization-resolution';
import {
  collectOwnerSourceModuleSets,
  type OwnerSourceModuleSet,
} from './knip/unused';
import type { SourceCheckIssue } from './report';
import {
  type RunSourceCheckImplOptions,
  SOURCE_CHECK_ITEM_NAMES,
} from './runner-types';
import type { SourceProjectEntry } from './source-types';

export interface SourceCheckState {
  readonly checks: CheckCounter;
  readonly checkItems: ReturnType<typeof createCheckItemAccumulator>;
  readonly config: ResolvedLiminaConfig;
  readonly core: AnalysisProviderSet;
  readonly findings: SourceFinding[];
  readonly generatedGraph: GeneratedTsconfigGraphResult;
  readonly graphRoute: Awaited<
    ReturnType<LiminaPreflightManager['ensureSourceGraphProjectExtensions']>
  >;
  readonly options: RunSourceCheckImplOptions;
  readonly ownerModuleSets: OwnerSourceModuleSet[];
  readonly packageOwners: PackageOwner[];
  readonly packages: WorkspacePackage[];
  readonly preflight: LiminaPreflightManager;
  readonly readView: TaskReadView | undefined;
  readonly projectPaths: string[];
  readonly rootPackage: WorkspacePackage | null;
  readonly sourceIssues: SourceCheckIssue[];
  readonly projectFacts: ReadonlyMap<string, SourceProjectFacts>;
  readonly sourceProjectEntries: SourceProjectEntry[];
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspaceDependencyDeclarations: WorkspaceDependencyDeclaration[];
  readonly workspaceLookup: WorkspaceLookupIndex;
  readonly workspacePathIndex: WorkspaceRegionPathIndex;
}

export async function createSourceCheckState(
  config: ResolvedLiminaConfig,
  options: RunSourceCheckImplOptions,
  capture?: CaptureTaskReadView,
): Promise<SourceCheckState> {
  const findings: SourceFinding[] = [];
  const sourceIssues: SourceCheckIssue[] = [];
  const checks = createCheckCounter();
  const checkItems = createCheckItemAccumulator(
    () => findings.length + sourceIssues.length,
    () => checks.value,
    { plannedItems: SOURCE_CHECK_ITEM_NAMES, progress: options.progress },
  );
  const preflight = resolvePreflight(config, options, 'source:check');
  const readView = capture?.(preflight);
  const generatedGraph = await preflight.ensureGeneratedGraph();
  const graphRoute = await preflight.ensureSourceGraphProjectExtensions();
  const core = preflight.providers;
  const projectPaths = graphRoute.projectExtensionsByPath
    .keys()
    .toArray()
    .sort((left, right) => Number(left > right) - Number(left < right));
  const workspaceLookup = await preflight.ensureWorkspaceLookupIndex();
  const sourceGovernance =
    await preflight.ensureSourceGovernanceFacts(graphRoute);
  const { entries: sourceProjectEntries, projectFacts } = sourceGovernance;
  const packages = await preflight.ensureWorkspacePackages();
  const workspaceContext = await preflight.ensureWorkspaceValidated();
  const workspacePathIndex = await preflight.ensureWorkspacePathIndex();
  const packageOwners = await preflight.ensurePackageOwners();
  const workspaceDependencyDeclarations =
    await preflight.ensureWorkspaceDependencyDeclarations();
  readView?.observe('generatedGraph', generatedGraph);
  readView?.observe('sourceGraphProjectExtensions', graphRoute);
  readView?.observeProviders(core);
  readView?.observe('workspaceLookup', workspaceLookup);
  readView?.observe('sourceGovernance', sourceGovernance);
  readView?.observe('workspacePackages', packages);
  readView?.observe('validatedWorkspaceContext', workspaceContext);
  readView?.observe('packageOwners', packageOwners);
  readView?.observe('workspaceDependencies', workspaceDependencyDeclarations);
  return {
    checks,
    checkItems,
    config,
    core,
    findings,
    generatedGraph,
    graphRoute,
    options,
    ownerModuleSets: collectOwnerSourceModuleSets({
      pathIndex: workspacePathIndex,
      workspaceContext,
      sourceProjectEntries,
      workspaceLookup,
    }),
    packageOwners,
    packages,
    preflight,
    readView,
    projectPaths,
    projectFacts,
    rootPackage: findWorkspaceRootPackage({ config, packages }),
    sourceIssues,
    sourceProjectEntries,
    workspaceContext,
    workspaceDependencyDeclarations,
    workspaceLookup,
    workspacePathIndex,
  };
}
