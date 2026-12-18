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
import { existsSync } from 'node:fs';
import path from 'pathe';
import { currentProfile } from '../application/analysis/observability';
import { createUnitByProjectPath } from '../core/project-dependencies/project-alignment';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type {
  GovernanceTaskSummary,
  ProofCoverageData,
} from '../daemon/protocol';
import { reportGovernanceWork } from '../execution/progress';
import {
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import { hashGovernanceInput } from '../governance/digests';
import {
  type ProofVerdictCacheData,
  readVerdictCache,
  type VerdictCacheScope,
  writeVerdictCache,
} from '../governance/verdict-cache';
import { ProofLogger } from '../logger';
import type { LiminaPreflightManager } from '../preflight';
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
  if (allowlist.length > 0) {
    ProofLogger.info(
      `Explicit typecheck proof allowlist: ${allowlist.map((entry) => entry.file).join(', ')}`,
    );
  }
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

function finalizeProofCoverageData(
  base: Omit<ProofCoverageData, 'dataVersion'>,
): ProofCoverageData {
  return {
    ...base,
    dataVersion: hashGovernanceInput(['proof-coverage-v1', base]),
  };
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
}): ProofCoverageData {
  const {
    config,
    entryCollection,
    generatedGraph,
    graphCollection,
    projectConfigCache,
    workspaceContext,
    workspaceLookup,
  } = options;
  const allowlistPaths = uniqueSortedStrings(options.allowlistPaths);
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

  const emptyBase = {
    allowlistCoverage: [] as readonly (readonly [
      string,
      readonly CoverageSource[],
    ])[],
    allowlistInExpected: [] as readonly string[],
    allowlistPaths,
    boundaryFindings: [] as readonly ProofFinding[],
    checkerCoverageCount: 0,
    checkerTargetChecks: 0,
    checkerTargetFindings: [] as readonly ProofFinding[],
    dtsConfigCount: dtsConfigPaths.length,
    duplicateFindings: [] as readonly ProofFinding[],
    entryProjectCount: entryProjectPaths.length,
    expectedSourceFileCount: options.expectedSourceFiles.length,
    graphCoverageCount: 0,
    preCoverageFindings,
    projectConfigChecks,
    projectConfigFindings,
    rootDir: config.rootDir,
    uncoveredFindings: [] as readonly ProofFinding[],
  };

  if (
    preCoverageFindings.some(isBlockingProofFinding) ||
    projectConfigFindings.some(isBlockingProofFinding)
  ) {
    return finalizeProofCoverageData({
      ...emptyBase,
      stage: 'project-configs-failed',
    });
  }

  const targetCollection = collectCheckerCoverageTargets(
    config,
    generatedGraph,
    workspaceLookup,
  );
  if (targetCollection.findings.some(isBlockingProofFinding)) {
    return finalizeProofCoverageData({
      ...emptyBase,
      checkerTargetChecks: targetCollection.targets.length,
      checkerTargetFindings: targetCollection.findings,
      stage: 'checker-targets-failed',
    });
  }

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

  return finalizeProofCoverageData({
    ...emptyBase,
    allowlistCoverage,
    allowlistInExpected,
    boundaryFindings,
    checkerCoverageCount: countCoverageType(baseCoverageByFile, 'checker'),
    checkerTargetChecks: targetCollection.targets.length,
    checkerTargetFindings: targetCollection.findings,
    duplicateFindings,
    expectedSourceFileCount: sourceFiles.size,
    graphCoverageCount: countCoverageType(baseCoverageByFile, 'graph'),
    stage: 'complete',
    uncoveredFindings,
  });
}

export interface ParsedProofCheckSummary {
  readonly checkerCoverageCount: number;
  readonly dtsConfigCount: number;
  readonly entryProjectCount: number;
  readonly expectedSourceFileCount: number;
  readonly graphCoverageCount: number;
  readonly phaseChecks: ProofVerdictCacheData['phaseChecks'];
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseProofCheckSummary(
  summary: GovernanceTaskSummary | undefined,
): ParsedProofCheckSummary | undefined {
  const phases = summary?.phaseChecks;
  const counts = summary?.counts;
  const configs = phases?.['project routes and configs'];
  const targets = phases?.['checker coverage targets'];
  const rules = phases?.['proof allowlist'];
  const files = phases?.['source coverage'];
  if (
    !isNonNegativeInteger(configs) ||
    !isNonNegativeInteger(targets) ||
    !isNonNegativeInteger(rules) ||
    !isNonNegativeInteger(files) ||
    !isNonNegativeInteger(counts?.checkerCoverageCount) ||
    !isNonNegativeInteger(counts?.dtsConfigCount) ||
    !isNonNegativeInteger(counts?.entryProjectCount) ||
    !isNonNegativeInteger(counts?.expectedSourceFileCount) ||
    !isNonNegativeInteger(counts?.graphCoverageCount)
  ) {
    return undefined;
  }
  if (files !== counts.expectedSourceFileCount) return undefined;
  const totalChecks = configs + targets + rules + files;
  if (summary?.checks !== undefined && summary.checks !== totalChecks) {
    return undefined;
  }
  return {
    checkerCoverageCount: counts.checkerCoverageCount,
    dtsConfigCount: counts.dtsConfigCount,
    entryProjectCount: counts.entryProjectCount,
    expectedSourceFileCount: counts.expectedSourceFileCount,
    graphCoverageCount: counts.graphCoverageCount,
    phaseChecks: {
      'project routes and configs': configs,
      'checker coverage targets': targets,
      'proof allowlist': rules,
      'source coverage': files,
    },
  };
}

export async function isReportSkippedProofCheck(options: {
  readonly config: ResolvedLiminaConfig;
  readonly readView: TaskReadView | undefined;
  readonly runOptions: RunProofCheckImplOptions;
  readonly summary: ParsedProofCheckSummary;
}): Promise<true> {
  const { config, readView, runOptions, summary } = options;
  readView?.assertCurrent();
  const checks = createCheckCounter();
  const checkItems = createCheckItemAccumulator(
    () => 0,
    () => checks.value,
    { plannedItems: PROOF_PROGRESS_ITEM_NAMES, progress: runOptions.progress },
  );
  for (const name of PROOF_PROGRESS_ITEM_NAMES) {
    if (name === 'expected source files') {
      await checkItems.observe(name, () => Promise.resolve());
      continue;
    }
    checkItems.start(name);
    checks.add(summary.phaseChecks[name]);
    checkItems.record(name, { unit: proofUnits[name] });
  }
  currentProfile()?.metric('governance.proof.hit', ['invocation'], 'calls', 1);
  reportGovernanceWork(runOptions, { unit: 'coverage', reused: true });
  readView?.assertCurrent();
  logProofSuccessCounts({
    checkerCount: summary.checkerCoverageCount,
    config,
    dtsConfigCount: summary.dtsConfigCount,
    entryProjectCount: summary.entryProjectCount,
    graphCount: summary.graphCoverageCount,
    logSuccess: runOptions.logSuccess,
    sourceFileCount: summary.expectedSourceFileCount,
  });
  runOptions.onStats?.({
    items: checkItems.getItems(),
    passed: checks.value,
    total: checks.value,
  });
  readView?.assertCurrent();
  return true;
}

export interface DaemonProofCheckResult {
  readonly passed: boolean;
  readonly pendingVerdict?: ProofVerdictCacheData;
  readonly shouldReport: boolean;
  readonly summary: GovernanceTaskSummary | undefined;
}

export async function evaluateDaemonProofCheck(options: {
  readonly canCache: boolean;
  readonly config: ResolvedLiminaConfig;
  readonly data: ProofCoverageData;
  readonly preflight: LiminaPreflightManager;
  readonly readView: TaskReadView | undefined;
  readonly runOptions: RunProofCheckImplOptions;
  readonly scope: VerdictCacheScope;
}): Promise<DaemonProofCheckResult> {
  const { canCache, config, data, preflight, readView, runOptions, scope } =
    options;
  const findings: ProofFinding[] = [...data.preCoverageFindings];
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

  checkItems.start('project routes and configs');
  findings.push(...data.projectConfigFindings);
  checks.add(data.projectConfigChecks);
  checkItems.record('project routes and configs', { unit: 'configs' });
  if (
    data.stage === 'project-configs-failed' ||
    !(await isFinishProofPhase(phaseTarget))
  ) {
    return { passed: false, shouldReport: true, summary: undefined };
  }

  checkItems.start('checker coverage targets');
  findings.push(...data.checkerTargetFindings);
  checks.add(data.checkerTargetChecks);
  checkItems.record('checker coverage targets', { unit: 'targets' });
  if (
    data.stage === 'checker-targets-failed' ||
    !(await isFinishProofPhase(phaseTarget))
  ) {
    return { passed: false, shouldReport: true, summary: undefined };
  }

  await checkItems.observe('expected source files', () => Promise.resolve());

  checkItems.start('proof allowlist');
  const allowlist = collectConfiguredAllowlistEntries(config);
  findings.push(...allowlist.findings);
  checks.add(allowlist.entries.length);
  checkItems.record('proof allowlist', { unit: 'rules' });

  checkItems.start('source coverage');
  const allowlistInExpectedSet = new Set(data.allowlistInExpected);
  const allowlistedExpected = new Set(
    allowlist.entries
      .map((entry) => entry.filePath)
      .filter((filePath) => allowlistInExpectedSet.has(filePath)),
  );
  const remainingUncovered = data.uncoveredFindings.filter(
    (finding) =>
      finding.filePath === undefined ||
      !allowlistedExpected.has(finding.filePath),
  );
  findings.unshift(...remainingUncovered);
  findings.push(...data.duplicateFindings);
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
    sourceFiles: allowlistInExpectedSet,
  });
  findings.push(...data.boundaryFindings);
  checks.add(data.expectedSourceFileCount);
  checkItems.record('source coverage', { unit: 'files' });

  if (!(await isFinishProofPhase(phaseTarget))) {
    if (canCache) {
      currentProfile()?.metric(
        'governance.proof.hit',
        ['invocation'],
        'calls',
        0,
      );
    }
    reportGovernanceWork(runOptions, { unit: 'coverage', reused: false });
    return { passed: false, shouldReport: true, summary: undefined };
  }

  const phaseChecks: ProofVerdictCacheData['phaseChecks'] = {
    'project routes and configs': data.projectConfigChecks,
    'checker coverage targets': data.checkerTargetChecks,
    'proof allowlist': allowlist.entries.length,
    'source coverage': data.expectedSourceFileCount,
  };
  let isReused = false;
  let pendingVerdict: ProofVerdictCacheData | undefined;
  if (canCache && findings.length === 0) {
    const previous = readVerdictCache<ProofVerdictCacheData>(scope, 'proof');
    const digest = hashGovernanceInput({
      allowlist: config.proof?.allowlist,
      allowlistExists: allowlist.entries.map((entry) => [
        entry.filePath,
        existsSync(entry.filePath),
      ]),
      dataVersion: data.dataVersion,
    });
    if (previous?.digest === digest) {
      isReused = true;
    } else {
      pendingVerdict = {
        checkerCoverageCount: data.checkerCoverageCount,
        checks: checks.value,
        digest,
        dtsConfigCount: data.dtsConfigCount,
        entryProjectCount: data.entryProjectCount,
        expectedSourceFileCount: data.expectedSourceFileCount,
        findings: [],
        graphCoverageCount: data.graphCoverageCount,
        phaseChecks,
      };
    }
  }
  if (canCache) {
    currentProfile()?.metric(
      'governance.proof.hit',
      ['invocation'],
      'calls',
      Number(isReused),
    );
  }
  reportGovernanceWork(runOptions, { unit: 'coverage', reused: isReused });
  await publishProofWarnings(phaseTarget);
  readView?.assertCurrent();
  logProofSuccessCounts({
    checkerCount: data.checkerCoverageCount,
    config,
    dtsConfigCount: data.dtsConfigCount,
    entryProjectCount: data.entryProjectCount,
    graphCount: data.graphCoverageCount,
    logSuccess: runOptions.logSuccess,
    sourceFileCount: data.expectedSourceFileCount,
  });
  runOptions.onStats?.({
    items: checkItems.getItems(),
    passed: checks.value,
    total: checks.value,
  });
  readView?.assertCurrent();

  const shouldReport = canCache && findings.length === 0;
  return {
    passed: true,
    ...(pendingVerdict !== undefined && { pendingVerdict }),
    shouldReport,
    summary: shouldReport
      ? {
          checks: checks.value,
          counts: {
            checkerCoverageCount: data.checkerCoverageCount,
            dtsConfigCount: data.dtsConfigCount,
            entryProjectCount: data.entryProjectCount,
            expectedSourceFileCount: data.expectedSourceFileCount,
            graphCoverageCount: data.graphCoverageCount,
          },
          phaseChecks,
        }
      : undefined,
  };
}

export async function persistDaemonProofVerdict(
  scope: VerdictCacheScope,
  verdict: ProofVerdictCacheData | undefined,
): Promise<void> {
  if (verdict === undefined || !scope.enabled) return;
  await writeVerdictCache(scope, 'proof', verdict);
}
