import type { CheckerProjectConfigCache } from '#checkers';
import type { ResolvedLiminaConfig } from '#config/runner';
import {
  collectGeneratedSourceConfigPaths,
  type GeneratedTsconfigGraphResult,
} from '#core/build-graph/runner';
import {
  type CheckerGraphProjectRoute,
  type CollectCheckerGraphProjectRoutesResult,
  isBuildGraphConfigPath,
  isDtsConfigPath,
} from '#core/tsconfig/actions';
import { uniqueCodeUnitSortedStrings as uniqueSortedStrings } from '#utils/collections';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'pathe';
import { currentProfile } from '../application/analysis/observability';
import { effectiveConfigVersion } from '../config/analysis-version';
import { createUnitByProjectPath } from '../core/project-dependencies/project-alignment';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type {
  GovernanceTaskSummary,
  ProofPhaseData,
  ProofSourceCoverageData,
} from '../daemon/protocol';
import { reportGovernanceWork } from '../execution/progress';
import {
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import { hashGovernanceInput } from '../governance/digests';
import type { GovernanceInput } from '../governance/subscriptions';
import {
  type ProofVerdictCacheData,
  readVerdictCache,
  type VerdictCacheScope,
  writeVerdictCache,
} from '../governance/verdict-cache';
import { ProofLogger, reportCommandResult } from '../logger';
import type { LiminaPreflightManager } from '../preflight';
import {
  type GovernanceDelivery,
  requestGovernanceRule,
} from '../preflight/daemon-bridge';
import type { TaskReadView } from '../preflight/task-read-view';
import {
  addAllowlistFindings,
  collectConfiguredAllowlistEntries,
} from './allowlist';
import { addBuildGraphConfigFindings } from './build-graph-config-findings';
import { collectProjectContextsByPath } from './checker-context';
import {
  collectCheckerCoverageTargets,
  createProofCheckerRouteFinding,
} from './checker-targets';
import type { CoverageSource } from './coverage';
import { collectCoverage } from './coverage-collection';
import { addDtsConfigFindings } from './declaration-config-findings';
import { addDefaultTsconfigEnvironmentFindings } from './default-tsconfig-environment-findings';
import { addDefaultTsconfigShapeFindings } from './default-tsconfig-shape-findings';
import { isBlockingProofFinding, type ProofFinding } from './findings';
import { collectGovernedSourceEntries } from './framework-governance-common';
import { addFrameworkCapabilityFindings } from './framework-governance-coverage';
import { addFrameworkProjectionFindings } from './framework-governance-projections';
import { addFrameworkSourceCoverageFindings } from './framework-governance-source-coverage';
import { addFrameworkTargetFindings } from './framework-governance-targets';
import {
  addDuplicateGraphCoverageFindings,
  collectConfigFileOwners,
} from './graph-coverage-ownership';
import { createProofOnDemandCoverageMatcher } from './on-demand-coverage';
import { isFinishProofPhase, publishProofWarnings } from './run-state';
import {
  PROOF_PROGRESS_ITEM_NAMES,
  type RunProofCheckImplOptions,
} from './runner-types';
import {
  addSourceBoundaryMismatchFindings,
  addUncoveredSourceFindings,
} from './source-coverage-findings';
import { addSourceReferenceRoleFindings } from './source-reference-findings';
import { addDuplicateTypecheckOwnershipFindings } from './typecheck-ownership';

export const proofUnits = {
  'project routes and configs': 'configs',
  'checker coverage targets': 'targets',
  'proof allowlist': 'rules',
  'source coverage': 'files',
} as const;

export function logProofSuccessCounts(options: {
  checkerCount: number;
  config: ResolvedLiminaConfig;
  dtsConfigCount: number;
  entryProjectCount: number;
  graphCount: number;
  logSuccess?: boolean;
  sourceFileCount: number;
}): void {
  if (options.logSuccess === false) return;
  ProofLogger.success(
    [
      `Checked ${options.entryProjectCount} checker entry projects and ${options.dtsConfigCount} dts configs.`,
      `Graph-capable checker entries cover ${options.graphCount} files; checker entries cover ${options.checkerCount} files.`,
      `Configured source boundary covers ${options.sourceFileCount} files.`,
    ].join('\n'),
  );
  const allowlist = options.config.proof?.allowlist ?? [];
  if (allowlist.length === 0) return;
  const message = `Explicit typecheck proof allowlist: ${allowlist.map((entry) => entry.file).join(', ')}`;
  reportCommandResult(() => ProofLogger.info(message));
}

function collectSolutionConfigPaths(
  generatedGraph: GeneratedTsconfigGraphResult,
): ReadonlySet<string> {
  return new Set(
    generatedGraph.sourceToBuild
      .values()
      .flatMap((sourceToBuild) => [...sourceToBuild])
      .filter(([, module]) => module.kind === 'solution')
      .map(([configPath]) => configPath),
  );
}

function addFrameworkGovernanceFindings(options: {
  config: ResolvedLiminaConfig;
  findings: ProofFinding[];
  generatedGraph: GeneratedTsconfigGraphResult;
  workspaceLookup: WorkspaceLookupIndex;
}): number {
  const entries = collectGovernedSourceEntries(options.generatedGraph);
  addFrameworkSourceCoverageFindings({ ...options, entries });
  addFrameworkCapabilityFindings({ ...options, entries });
  addFrameworkTargetFindings(options);
  addFrameworkProjectionFindings({ ...options, entries });
  return entries.length;
}

export function collectProofProjectConfigFindings(options: {
  config: ResolvedLiminaConfig;
  dtsConfigPaths: readonly string[];
  entryProjectPaths: readonly string[];
  entryRoutes: CheckerGraphProjectRoute[];
  findings: ProofFinding[];
  generatedGraph: GeneratedTsconfigGraphResult;
  getProjectConfigCache: () => CheckerProjectConfigCache;
  ordinaryConfigPaths: readonly string[];
  workspaceLookup: WorkspaceLookupIndex;
}): number {
  const governedSources = createUnitByProjectPath(options.generatedGraph);
  const projectContexts = collectProjectContextsByPath(
    options.entryRoutes,
    options.config.rootDir,
    options.generatedGraph,
  );
  const solutionConfigPaths = collectSolutionConfigPaths(
    options.generatedGraph,
  );
  const defaultTsconfigPaths = options.ordinaryConfigPaths.filter(
    (configPath) => path.basename(configPath) === 'tsconfig.json',
  );

  addDtsConfigFindings({
    config: options.config,
    dtsConfigPaths: [...options.dtsConfigPaths],
    findings: options.findings,
    governedSources,
    graphProjectPaths: new Set(options.entryProjectPaths),
    projectContextsByPath: projectContexts,
    projectConfigCache: options.getProjectConfigCache(),
    typeInputProjections: new Map(
      options.generatedGraph.typeInputProjections?.map((receipt) => [
        receipt.generatedConfig,
        receipt,
      ]),
    ),
    virtualFiles: options.generatedGraph.generatedFiles,
    workspaceLookup: options.workspaceLookup,
  });
  addBuildGraphConfigFindings({
    buildGraphConfigPaths: options.entryProjectPaths.filter((configPath) =>
      isBuildGraphConfigPath(configPath, options.config.rootDir),
    ),
    config: options.config,
    findings: options.findings,
    virtualFiles: options.generatedGraph.generatedFiles,
    workspaceLookup: options.workspaceLookup,
  });
  addDefaultTsconfigShapeFindings({
    config: options.config,
    findings: options.findings,
    solutionConfigPaths,
    tsconfigPaths: defaultTsconfigPaths,
    workspaceLookup: options.workspaceLookup,
  });
  addSourceReferenceRoleFindings({
    config: options.config,
    findings: options.findings,
    ordinaryConfigPaths: [...options.ordinaryConfigPaths],
    solutionConfigPaths,
    workspaceLookup: options.workspaceLookup,
  });
  addDefaultTsconfigEnvironmentFindings({
    config: options.config,
    findings: options.findings,
    ordinaryConfigPaths: [...options.ordinaryConfigPaths],
    workspaceLookup: options.workspaceLookup,
  });
  addDuplicateTypecheckOwnershipFindings({
    config: options.config,
    findings: options.findings,
    generatedGraph: options.generatedGraph,
    governedSources,
    ordinaryConfigPaths: [...options.ordinaryConfigPaths],
    projectConfigCache: options.getProjectConfigCache(),
    workspaceLookup: options.workspaceLookup,
  });
  return addFrameworkGovernanceFindings({
    config: options.config,
    findings: options.findings,
    generatedGraph: options.generatedGraph,
    workspaceLookup: options.workspaceLookup,
  });
}

function countCoverageType(
  coverageByFile: ReadonlyMap<string, readonly CoverageSource[]>,
  type: CoverageSource['type'],
): number {
  let count = 0;
  for (const sources of coverageByFile.values()) {
    if (sources.some((source) => source.type === type)) count++;
  }
  return count;
}

export function collectProofCoverageData(options: {
  readonly allowlistPaths: readonly string[];
  readonly config: ResolvedLiminaConfig;
  readonly entryCollection: CollectCheckerGraphProjectRoutesResult;
  readonly expectedSourceFiles: readonly string[];
  readonly generatedGraph: GeneratedTsconfigGraphResult;
  readonly graphCollection: CollectCheckerGraphProjectRoutesResult;
  readonly projectConfigCache: CheckerProjectConfigCache;
  readonly workspaceContext: ValidatedWorkspaceContext;
  readonly workspaceLookup: WorkspaceLookupIndex;
}): GovernanceInput[] {
  const {
    config,
    entryCollection,
    generatedGraph,
    graphCollection,
    projectConfigCache,
    workspaceContext,
    workspaceLookup,
  } = options;
  const { allowlistPaths } = options;
  const entryRoutes = entryCollection.routes;
  const graphRoutes = graphCollection.routes;
  const entryProjectPaths = uniqueSortedStrings(
    entryRoutes.flatMap((route) => route.projectPaths),
  );
  const dtsConfigPaths = entryProjectPaths.filter((configPath) =>
    isDtsConfigPath(configPath, config.rootDir),
  );
  const ordinaryConfigPaths = collectGeneratedSourceConfigPaths(generatedGraph);

  const preCoverageFindings: ProofFinding[] = [
    ...graphCollection.diagnostics.map((diagnostic) =>
      createProofCheckerRouteFinding({
        checkerName: diagnostic.checkerName,
        diagnostic,
        projection: 'graph',
        workspaceLookup,
      }),
    ),
    ...entryCollection.diagnostics.map((diagnostic) =>
      createProofCheckerRouteFinding({
        checkerName: diagnostic.checkerName,
        diagnostic,
        projection: 'checker-entry',
        workspaceLookup,
      }),
    ),
  ];

  const projectConfigFindings: ProofFinding[] = [];
  const frameworkChecks = collectProofProjectConfigFindings({
    config,
    dtsConfigPaths,
    entryProjectPaths,
    entryRoutes,
    findings: projectConfigFindings,
    generatedGraph,
    getProjectConfigCache: () => projectConfigCache,
    ordinaryConfigPaths,
    workspaceLookup,
  });
  const projectConfigChecks =
    frameworkChecks + entryProjectPaths.length + dtsConfigPaths.length;

  const routes: ProofPhaseData = {
    checks: projectConfigChecks,
    counts: {
      entryProjectCount: entryProjectPaths.length,
      dtsConfigCount: dtsConfigPaths.length,
    },
    findings: [...preCoverageFindings, ...projectConfigFindings],
  };
  const slices: GovernanceInput[] = [
    {
      kind: 'proof-project-routes',
      payload: routes,
      dataVersion: hashGovernanceInput([
        routes,
        entryProjectPaths,
        ordinaryConfigPaths,
        graphRoutes.map((route) => route.projectPaths),
      ]),
    },
  ];
  // No empty placeholder can be issued or acknowledged for a blocked phase.
  if (routes.findings.some(isBlockingProofFinding)) return slices;

  const targetCollection = collectCheckerCoverageTargets(
    config,
    generatedGraph,
    workspaceLookup,
  );
  const targets: ProofPhaseData = {
    checks: targetCollection.targets.length,
    findings: targetCollection.findings,
  };
  slices.push({
    kind: 'proof-checker-targets',
    payload: targets,
    dataVersion: hashGovernanceInput([
      targets,
      targetCollection.targets.map((target) => [
        target.checker.name,
        target.configPath,
        target.coverageConfigPaths,
      ]),
    ]),
  });
  if (targets.findings.some(isBlockingProofFinding)) return slices;

  const sourceFiles = new Set(options.expectedSourceFiles);
  const onDemandCoverage = createProofOnDemandCoverageMatcher({
    config,
    generatedGraph,
    workspaceContext,
    workspaceLookup,
  });
  const outsideCoverage = new Map<string, CoverageSource[]>();
  const baseCoverageByFile = collectCoverage({
    checkerTargets: targetCollection.targets,
    config,
    generatedGraph,
    graphRoutes,
    isAllowedOnDemandCoverage: onDemandCoverage.isAllowed,
    outsideSourceCoverageByFile: outsideCoverage,
    projectConfigCache,
    sourceFiles,
    virtualFiles: generatedGraph.generatedFiles,
  });

  const uncoveredFindings: ProofFinding[] = [];
  addUncoveredSourceFindings({
    checkerTargets: targetCollection.targets,
    config,
    coverageByFile: baseCoverageByFile,
    findings: uncoveredFindings,
    sourceFiles,
    workspaceLookup,
  });

  const duplicateFindings: ProofFinding[] = [];
  addDuplicateGraphCoverageFindings({
    config,
    findings: duplicateFindings,
    ownersByFile: collectConfigFileOwners({
      config,
      generatedGraph,
      graphRoutes,
      isAllowedOnDemandCoverage: onDemandCoverage.isAllowed,
      projectConfigCache,
      sourceFiles,
      virtualFiles: generatedGraph.generatedFiles,
    }),
    workspaceLookup,
  });

  const boundaryFindings: ProofFinding[] = [];
  addSourceBoundaryMismatchFindings({
    config,
    findings: boundaryFindings,
    outsideSourceCoverageByFile: outsideCoverage,
    workspaceLookup,
  });

  const allowlistInExpected = allowlistPaths.filter((filePath) =>
    sourceFiles.has(filePath),
  );
  const allowlistCoverage: (readonly [string, readonly CoverageSource[]])[] =
    [];
  for (const filePath of allowlistPaths) {
    const coverage = baseCoverageByFile.get(filePath);
    if (coverage !== undefined) {
      allowlistCoverage.push([filePath, coverage]);
    }
  }

  const coverage: ProofSourceCoverageData = {
    allowlistCoverage,
    allowlistInExpected,
    boundaryFindings,
    checkerCoverageCount: countCoverageType(baseCoverageByFile, 'checker'),
    duplicateFindings,
    expectedSourceFileCount: sourceFiles.size,
    graphCoverageCount: countCoverageType(baseCoverageByFile, 'graph'),
    uncoveredFindings,
  };
  slices.push(
    {
      kind: 'proof-allowlist',
      dataVersion: hashGovernanceInput([
        effectiveConfigVersion(config),
        allowlistPaths,
      ]),
    },
    {
      kind: 'proof-allowlist-paths',
      dataVersion: hashGovernanceInput(
        allowlistPaths.map((file) => [file, existsSync(file)]),
      ),
    },
    {
      kind: 'proof-coverage',
      dataVersion: hashGovernanceInput([options.expectedSourceFiles, coverage]),
      payload: coverage,
    },
  );
  return slices;
}

type EvaluatedProofPhase = ProofPhaseData & {
  readonly leading?: readonly ProofFinding[];
};

function coveragePhase(
  config: ResolvedLiminaConfig,
  data: ProofSourceCoverageData,
  allowlist: ReturnType<typeof collectConfiguredAllowlistEntries>,
): EvaluatedProofPhase {
  const sourceFiles = new Set(data.allowlistInExpected);
  const leading = data.uncoveredFindings.filter(
    (finding) => !finding.filePath || !sourceFiles.has(finding.filePath),
  );
  const findings = [...data.duplicateFindings];
  addAllowlistFindings({
    allowlistEntries: allowlist.entries,
    baseCoverageByFile: new Map(
      data.allowlistCoverage.map(([filePath, coverage]) => [
        filePath,
        [...coverage],
      ]),
    ),
    config,
    findings,
    sourceFiles,
  });
  findings.push(...data.boundaryFindings);
  return {
    checks: data.expectedSourceFileCount,
    findings,
    leading,
    counts: {
      graphCoverageCount: data.graphCoverageCount,
      checkerCoverageCount: data.checkerCoverageCount,
    },
  };
}

export async function runDaemonProofCheck(options: {
  readonly config: ResolvedLiminaConfig;
  readonly preflight: LiminaPreflightManager;
  readonly readView: TaskReadView | undefined;
  readonly runOptions: RunProofCheckImplOptions;
  readonly scope: VerdictCacheScope;
}): Promise<boolean | undefined> {
  const { config, preflight, readView, runOptions, scope } = options;
  const request = {
    cache: scope.enabled,
    taskId: 'proof:check',
    checkId: randomUUID(),
    snapshotId: preflight.daemonSnapshotId,
  } as const;
  // Only paths cross the wire. The foreground owns both validation and the
  // effective list applied to coverage, even on a validation hit.
  const allowlist = collectConfiguredAllowlistEntries(config);
  const allowlistPaths = uniqueSortedStrings(
    allowlist.entries.map((entry) => entry.filePath),
  );
  const routes = await requestGovernanceRule<ProofPhaseData>({
    ...request,
    subtaskId: 'proof:project-routes',
    allowlistPaths,
  });
  if (!routes) return undefined;
  const isBlocked = (delivery: GovernanceDelivery<ProofPhaseData>) =>
    delivery.kind === 'execute' &&
    delivery.payload.findings.some(isBlockingProofFinding);
  const areRoutesBlocked = isBlocked(routes);
  const targets = areRoutesBlocked
    ? undefined
    : await requestGovernanceRule<ProofPhaseData>({
        ...request,
        subtaskId: 'proof:checker-targets',
      });
  if (!areRoutesBlocked && !targets) return undefined;
  const canCover = targets && !isBlocked(targets);
  const validation = canCover
    ? await requestGovernanceRule<void>({
        ...request,
        subtaskId: 'proof:allowlist',
      })
    : undefined;
  if (canCover && !validation) return undefined;
  const coverage = canCover
    ? await requestGovernanceRule<ProofSourceCoverageData>({
        ...request,
        subtaskId: 'proof:source-coverage',
      })
    : undefined;
  if (canCover && !coverage) return undefined;

  // No task output or receipt is emitted until a pure-compute disconnect
  // can no longer force a replay of work already shown to the caller.
  readView?.assertCurrent();
  const findings: ProofFinding[] = [];
  const checks = createCheckCounter();
  const checkItems = createCheckItemAccumulator(
    () => findings.filter(isBlockingProofFinding).length,
    () => checks.value,
    { plannedItems: PROOF_PROGRESS_ITEM_NAMES, progress: runOptions.progress },
  );
  const phaseTarget = {
    checkItems,
    checks,
    config,
    findings,
    options: runOptions,
    preflight,
    readView,
  };
  let areAllAccepted = true;
  let isReused = true;
  async function record<T>(
    name: keyof typeof proofUnits,
    delivery: GovernanceDelivery<T>,
    evaluate: (payload: T) => EvaluatedProofPhase,
  ): Promise<GovernanceTaskSummary> {
    checkItems.start(name);
    let summary: GovernanceTaskSummary;
    if (delivery.kind === 'skip') {
      summary = delivery.summary;
    } else {
      isReused = false;
      const phase = evaluate(delivery.payload);
      summary = { checks: phase.checks, counts: phase.counts };
      // The local runner puts uncovered files ahead of earlier allowlist diagnostics.
      if (phase.leading) findings.unshift(...phase.leading);
      findings.push(...phase.findings);
      if (phase.findings.length === 0 && !phase.leading?.length) {
        if (!(await delivery.report({ status: 'ok', summary })))
          areAllAccepted = false;
      } else if (
        phase.findings.some(isBlockingProofFinding) ||
        phase.leading?.some(isBlockingProofFinding)
      ) {
        await delivery.report({ status: 'error' });
      }
    }
    checks.add(summary.checks);
    checkItems.record(name, { unit: proofUnits[name] });
    return summary;
  }

  const configs = await record(
    'project routes and configs',
    routes,
    (data) => data,
  );
  const areRoutesValid = await isFinishProofPhase(phaseTarget);
  if (!targets || !areRoutesValid) return false;
  const checker = await record(
    'checker coverage targets',
    targets,
    (data) => data,
  );
  const areTargetsValid = await isFinishProofPhase(phaseTarget);
  if (!validation || !coverage || !areTargetsValid) return false;
  await checkItems.observe('expected source files', () => Promise.resolve());
  const rules = await record('proof allowlist', validation, () => ({
    checks: allowlist.entries.length,
    findings: allowlist.findings,
  }));
  const files = await record('source coverage', coverage, (data) =>
    coveragePhase(config, data, allowlist),
  );
  reportGovernanceWork(runOptions, {
    unit: 'coverage',
    reused: coverage.kind === 'skip',
  });
  if (scope.enabled)
    currentProfile()?.metric(
      'governance.proof.hit',
      ['invocation'],
      'calls',
      Number(isReused),
    );
  if (!(await isFinishProofPhase(phaseTarget))) return false;
  await publishProofWarnings(phaseTarget);
  readView?.assertCurrent();
  const counts = {
    entryProjectCount: configs.counts!.entryProjectCount!,
    dtsConfigCount: configs.counts!.dtsConfigCount!,
    expectedSourceFileCount: files.checks,
    checkerCoverageCount: files.counts!.checkerCoverageCount!,
    graphCoverageCount: files.counts!.graphCoverageCount!,
  };
  if (!isReused && areAllAccepted && scope.enabled && findings.length === 0) {
    const digest = hashGovernanceInput([
      routes.dataVersion,
      targets.dataVersion,
      validation.dataVersion,
      coverage.dataVersion,
      config.proof?.allowlist,
      allowlistPaths.map((file) => [file, existsSync(file)]),
    ]);
    if (
      readVerdictCache<ProofVerdictCacheData>(scope, 'proof')?.digest !== digest
    ) {
      await writeVerdictCache<ProofVerdictCacheData>(scope, 'proof', {
        ...counts,
        digest,
        checks: checks.value,
        findings: [],
        phaseChecks: {
          'project routes and configs': configs.checks,
          'checker coverage targets': checker.checks,
          'proof allowlist': rules.checks,
          'source coverage': files.checks,
        },
      });
    }
  }
  logProofSuccessCounts({
    checkerCount: counts.checkerCoverageCount,
    config,
    dtsConfigCount: counts.dtsConfigCount,
    entryProjectCount: counts.entryProjectCount,
    graphCount: counts.graphCoverageCount,
    logSuccess: runOptions.logSuccess,
    sourceFileCount: counts.expectedSourceFileCount,
  });
  runOptions.onStats?.({
    items: checkItems.getItems(),
    passed: checks.value,
    total: checks.value,
  });
  readView?.assertCurrent();
  return true;
}
