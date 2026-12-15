import type { ResolvedLiminaConfig } from '#config/runner';
import type { AnalysisProviderSet } from '#core';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import {
  collectSourceProjectFacts,
  prepareSourceProjectEntries,
} from '../core/facts/source-projects';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import { reportGovernanceWork } from '../execution/progress';
import {
  type CheckCounter,
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import {
  projectSourceImports,
  type SourceImportInput,
} from '../governance/source-imports';
import {
  canUseVerdictCache,
  type ProjectVerdictEntry,
  readVerdictCache,
  type SourceImportVerdictEntry,
  type SourceKnipVerdictEntry,
  type SourceVerdictCacheData,
  verdictCacheRevision,
  type VerdictCacheScope,
  writeVerdictCache,
} from '../governance/verdict-cache';
import { type LiminaPreflightManager, resolvePreflight } from '../preflight';
import {
  governancePublication,
  readGovernanceFacts,
} from '../preflight/daemon-bridge';
import type {
  CaptureTaskReadView,
  TaskReadView,
} from '../preflight/task-read-view';
import type { SourceFinding } from './findings';
import { findWorkspaceRootPackage } from './import-authorization-resolution';
import { sourcePlanEvidence, type SourcePlanEvidence } from './plan';
import type { SourceCheckIssue } from './report';
import {
  type RunSourceCheckImplOptions,
  SOURCE_CHECK_ITEM_NAMES,
} from './runner-types';
import type { SourceProjectEntry } from './source-types';

type SourceFactConsumer = (
  entry: SourceProjectEntry,
  batch:
    | { imports: readonly SourceImportInput[]; digest?: string }
    | { matchedDigest: string },
) => void;

export interface SourceIncrementalState {
  readonly evidence: SourcePlanEvidence;
  readonly nextCache: {
    importAuthority: Record<string, SourceImportVerdictEntry>;
    knip?: SourceKnipVerdictEntry;
    ownership: Record<string, ProjectVerdictEntry<SourceFinding>>;
    tsconfigGovernance?: ProjectVerdictEntry<SourceFinding>;
  };
  readonly previousCache: SourceVerdictCacheData | undefined;
  readonly scope: VerdictCacheScope;
}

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
  readonly incremental: SourceIncrementalState;
  readonly options: RunSourceCheckImplOptions;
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
  const canRequestPlan =
    legacyGovernance === undefined && options.knipRunner === undefined;
  const verdictScope: VerdictCacheScope = {
    config,
    enabled: canUseVerdictCache({
      config,
      force: preflight.isForcedAnalysis,
      hasCustomMocks:
        preflight.isUsingCustomProviders || options.knipRunner !== undefined,
    }),
    namespace: preflight.artifactNamespace,
    assertCurrent: () => readView?.assertCurrent(),
    ...(canRequestPlan && governancePublication(generatedGraph, 'source')),
  };
  const previousCache = readVerdictCache<SourceVerdictCacheData>(
    verdictScope,
    'source',
  );
  const reply = canRequestPlan
    ? await readGovernanceFacts(
        generatedGraph,
        'source',
        verdictCacheRevision(verdictScope, 'source'),
      )
    : undefined;
  const summary =
    reply?.sourceEvidence?.mode === 'reuse' ? reply.sourceEvidence : undefined;
  if (
    summary &&
    (!previousCache ||
      summary.projects !== projectPaths.length ||
      previousCache.tsconfigGovernance?.digest !== summary.tsconfig ||
      previousCache.knip?.digest !== summary.knip)
  )
    throw new Error('Unqualified daemon source summary.');
  if (
    reply &&
    (!reply.sourceEvidence || reply.sourceAllMatched !== Boolean(summary))
  )
    throw new Error('Missing daemon source evidence.');
  const daemonEntries = reply?.sourceEntries;
  if (
    reply &&
    !summary &&
    (!daemonEntries ||
      daemonEntries.length !== projectPaths.length ||
      daemonEntries.some(
        ({ project }, index) => project.configPath !== projectPaths[index],
      ))
  )
    throw new Error('Incomplete daemon source projects.');
  if (reply) reportGovernanceWork(options, { unit: 'facts', ...reply.metrics });
  const sourceProjectEntries: SourceProjectEntry[] =
    legacyGovernance?.entries ??
    (summary
      ? []
      : daemonEntries === undefined
        ? await withInputs(() => prepareSourceProjectEntries(factInputs))
        : [...daemonEntries]);
  const evidence =
    reply?.sourceEvidence ??
    withInputs(() =>
      sourcePlanEvidence({
        config,
        generatedGraph,
        entries: sourceProjectEntries,
        workspaceContext,
        workspacePackages: packages,
        packageOwners,
        workspaceDependencyDeclarations,
        verified: readView,
      }),
    );
  const collectProjectFacts = async (consume: SourceFactConsumer) => {
    const entries = sourceProjectEntries;
    if (entries.length === 0) return;
    if (legacyGovernance !== undefined) {
      for (const entry of entries) {
        const facts = legacyGovernance.projectFacts.get(
          entry.project.configPath,
        );
        if (facts === undefined)
          throw new Error(
            `Missing prepared import facts for source-check project ${entry.project.configPath}.`,
          );
        consume(entry, { imports: projectSourceImports(facts) });
      }
      return;
    }
    if (reply !== undefined) {
      const byPath = new Map(
        reply.sourceFacts.map((fact) => [fact.projectPath, fact]),
      );
      for (const entry of entries) {
        const raw = byPath.get(entry.project.configPath);
        if (raw === undefined) {
          throw new Error(
            `Missing daemon source facts for project ${entry.project.configPath}.`,
          );
        }
        consume(entry, raw);
      }
      return;
    }
    await withInputs(() =>
      collectSourceProjectFacts(factInputs, entries, (entry, facts) =>
        consume(entry, { imports: projectSourceImports(facts) }),
      ),
    );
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
    incremental: {
      evidence,
      nextCache: {
        importAuthority: {},
        knip: previousCache?.knip,
        ownership: {},
        tsconfigGovernance: previousCache?.tsconfigGovernance,
      },
      previousCache,
      scope: verdictScope,
    },
    options,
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

export async function persistSourceVerdicts(
  state: SourceCheckState,
): Promise<void> {
  const { previousCache, nextCache, scope } = state.incremental;
  if (
    !scope.enabled ||
    state.incremental.evidence.mode === 'reuse' ||
    state.findings.length > 0 ||
    state.sourceIssues.length > 0
  )
    return;
  if (
    previousCache &&
    previousCache.tsconfigGovernance === nextCache.tsconfigGovernance &&
    previousCache.knip === nextCache.knip &&
    (['ownership', 'importAuthority'] as const).every(
      (key) =>
        Object.keys(previousCache[key]).length ===
          Object.keys(nextCache[key]).length &&
        Object.entries(nextCache[key]).every(
          ([name, row]) => previousCache[key][name] === row,
        ),
    )
  )
    return;
  await writeVerdictCache<SourceVerdictCacheData>(
    state.incremental.scope,
    'source',
    state.incremental.nextCache,
  );
}
