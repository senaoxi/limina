import type { ResolvedLiminaConfig } from '#config/runner';
import type { AnalysisProviderSet } from '#core';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import {
  collectSourceProjectFacts,
  prepareSourceProjectEntries,
  type SourceFactConsumer,
} from '../core/facts/source-projects';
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
  readonly collectProjectFacts: (consume: SourceFactConsumer) => Promise<void>;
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
  const reads = readView?.queries ?? preflight;
  const generatedGraph = await reads.ensureGeneratedGraph();
  readView?.assertCurrent();
  const graphRoute = await reads.ensureSourceGraphProjectExtensions();
  const core = reads.providers;
  const projectPaths = graphRoute.projectExtensionsByPath
    .keys()
    .toArray()
    .sort((left, right) => Number(left > right) - Number(left < right));
  const workspaceLookup = await reads.ensureWorkspaceLookupIndex();
  const legacyGovernance =
    readView?.queries === undefined
      ? await preflight.ensureSourceGovernanceFacts(graphRoute)
      : undefined;
  const packages = await reads.ensureWorkspacePackages();
  const workspaceContext = await reads.ensureWorkspaceValidated();
  const workspacePathIndex = await reads.ensureWorkspacePathIndex();
  const packageOwners = await reads.ensurePackageOwners();
  const workspaceDependencyDeclarations =
    await reads.ensureWorkspaceDependencyDeclarations();
  const factInputs = {
    generatedGraph,
    graphRoute,
    pathIndex: workspacePathIndex,
    providers: core,
    rootDir: config.rootDir,
    workspaceLookup,
  };
  const withInputs = <T>(operation: () => T): T =>
    readView === undefined ? operation() : readView.runWithInputs(operation);
  const sourceProjectEntries =
    legacyGovernance?.entries ??
    (await withInputs(() => prepareSourceProjectEntries(factInputs)));
  const collectProjectFacts = async (consume: SourceFactConsumer) => {
    if (legacyGovernance === undefined) {
      await withInputs(() =>
        collectSourceProjectFacts(factInputs, sourceProjectEntries, consume),
      );
      return;
    }
    for (const entry of legacyGovernance.entries) {
      const facts = legacyGovernance.projectFacts.get(entry.project.configPath);
      if (facts === undefined)
        throw new Error(
          `Missing prepared import facts for source-check project ${entry.project.configPath}.`,
        );
      consume(entry, facts);
    }
  };
  readView?.assertCurrent();
  readView?.observe('generatedGraph', generatedGraph);
  readView?.observe('sourceGraphProjectExtensions', graphRoute);
  readView?.observeProviders(core);
  readView?.observe('workspaceLookup', workspaceLookup);
  if (legacyGovernance !== undefined)
    readView?.observe('sourceGovernance', legacyGovernance);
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
    collectProjectFacts,
    rootPackage: findWorkspaceRootPackage({ config, packages }),
    sourceIssues,
    sourceProjectEntries,
    workspaceContext,
    workspaceDependencyDeclarations,
    workspaceLookup,
    workspacePathIndex,
  };
}
