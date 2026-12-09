import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { isBuildGraphConfigPath } from '#core/tsconfig/actions';
import path from 'pathe';
import type { ExecutionPhaseItemSnapshot } from '../check-reporting/snapshot';
import { createUnitByProjectPath } from '../core/project-dependencies/project-alignment';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { measureTaskProgress } from '../execution/progress';
import { ProofLogger } from '../logger';
import { withPreflight } from '../preflight/resolve';
import {
  type CaptureTaskReadView,
  withTaskReadView,
} from '../preflight/task-read-view';
import {
  addAllowlistCoverage,
  addAllowlistFindings,
  type AllowlistEntry,
  collectConfiguredAllowlistEntries,
} from './allowlist';
import { addBuildGraphConfigFindings } from './build-graph-config-findings';
import { collectProjectContextsByPath } from './checker-context';
import { collectCheckerCoverageTargets } from './checker-targets';
import { cloneCoverageByFile, type CoverageSource } from './coverage';
import { collectCoverage } from './coverage-collection';
import { addDtsConfigFindings } from './declaration-config-findings';
import { addDefaultTsconfigEnvironmentFindings } from './default-tsconfig-environment-findings';
import { addDefaultTsconfigShapeFindings } from './default-tsconfig-shape-findings';
import type { ProofFinding } from './findings';
import { collectGovernedSourceEntries } from './framework-governance-common';
import { addFrameworkCapabilityFindings } from './framework-governance-coverage';
import { addFrameworkProjectionFindings } from './framework-governance-projections';
import { addFrameworkSourceCoverageFindings } from './framework-governance-source-coverage';
import { addFrameworkTargetFindings } from './framework-governance-targets';
import {
  addDuplicateGraphCoverageFindings,
  collectConfigFileOwners,
} from './graph-coverage-ownership';
import {
  createProofRunState,
  hasBlockingProofFindings,
  isFinishProofPhase,
  type ProofPhase,
  type ProofRunState,
  publishProofWarnings,
} from './run-state';
import type { RunProofCheckImplOptions } from './runner-types';
import {
  addSourceBoundaryMismatchFindings,
  addUncoveredSourceFindings,
} from './source-coverage-findings';
import { addSourceReferenceRoleFindings } from './source-reference-findings';
import { addDuplicateTypecheckOwnershipFindings } from './typecheck-ownership';

function logProofSuccess(options: {
  coverageByFile: Map<string, CoverageSource[]>;
  sourceFiles: Set<string>;
  state: ProofRunState;
}): void {
  if (options.state.options.logSuccess === false) return;
  const countCoverageType = (type: CoverageSource['type']): number =>
    options.coverageByFile
      .values()
      .filter((sources) => sources.some((source) => source.type === type))
      .toArray().length;
  ProofLogger.success(
    [
      `Checked ${options.state.entryProjectPaths.length} checker entry projects and ${options.state.dtsConfigPaths.length} dts configs.`,
      `Graph-capable checker entries cover ${countCoverageType('graph')} files; checker entries cover ${countCoverageType('checker')} files.`,
      `Configured source boundary covers ${options.sourceFiles.size} files.`,
    ].join('\n'),
  );
  const allowlist = options.state.config.proof?.allowlist ?? [];
  if (allowlist.length > 0) {
    ProofLogger.info(
      `Explicit typecheck proof allowlist: ${allowlist.map((entry) => entry.file).join(', ')}`,
    );
  }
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

export type { RunProofCheckOptions } from './runner-types';

function proofProjectConfigs(state: ProofRunState) {
  const cache =
    state.readView?.queries === undefined
      ? state.preflight.providers.projectConfigs
      : state.readView.projectConfigs;
  state.readView?.observeProjectConfigs(cache);
  return cache;
}

function collectSolutionConfigPaths(
  generatedGraph: ProofRunState['generatedGraph'],
): ReadonlySet<string> {
  return new Set(
    generatedGraph.sourceToBuild
      .values()
      .flatMap((sourceToBuild) => [...sourceToBuild])
      .filter(([, module]) => module.kind === 'solution')
      .map(([configPath]) => configPath),
  );
}

function addProjectConfigFindings(state: ProofRunState): void {
  const governedSources = createUnitByProjectPath(state.generatedGraph);
  const projectContexts = collectProjectContextsByPath(
    state.entryRoutes,
    state.config.rootDir,
    state.generatedGraph,
  );
  const solutionConfigPaths = collectSolutionConfigPaths(state.generatedGraph);
  const defaultTsconfigPaths = state.ordinaryConfigPaths.filter(
    (configPath) => path.basename(configPath) === 'tsconfig.json',
  );

  addDtsConfigFindings({
    config: state.config,
    dtsConfigPaths: state.dtsConfigPaths,
    findings: state.findings,
    governedSources,
    graphProjectPaths: new Set(state.entryProjectPaths),
    projectContextsByPath: projectContexts,
    projectConfigCache: proofProjectConfigs(state),
    typeInputProjections: new Map(
      state.generatedGraph.typeInputProjections?.map((receipt) => [
        receipt.generatedConfig,
        receipt,
      ]),
    ),
    virtualFiles: state.generatedGraph.generatedFiles,
    workspaceLookup: state.workspaceLookup,
  });
  addBuildGraphConfigFindings({
    buildGraphConfigPaths: state.entryProjectPaths.filter((configPath) =>
      isBuildGraphConfigPath(configPath, state.config.rootDir),
    ),
    config: state.config,
    findings: state.findings,
    virtualFiles: state.generatedGraph.generatedFiles,
    workspaceLookup: state.workspaceLookup,
  });
  addDefaultTsconfigShapeFindings({
    config: state.config,
    findings: state.findings,
    solutionConfigPaths,
    tsconfigPaths: defaultTsconfigPaths,
    workspaceLookup: state.workspaceLookup,
  });
  addSourceReferenceRoleFindings({
    config: state.config,
    findings: state.findings,
    ordinaryConfigPaths: state.ordinaryConfigPaths,
    solutionConfigPaths,
    workspaceLookup: state.workspaceLookup,
  });
  addDefaultTsconfigEnvironmentFindings({
    config: state.config,
    findings: state.findings,
    ordinaryConfigPaths: state.ordinaryConfigPaths,
    workspaceLookup: state.workspaceLookup,
  });
  addDuplicateTypecheckOwnershipFindings({
    config: state.config,
    findings: state.findings,
    generatedGraph: state.generatedGraph,
    governedSources,
    ordinaryConfigPaths: state.ordinaryConfigPaths,
    projectConfigCache: proofProjectConfigs(state),
    workspaceLookup: state.workspaceLookup,
  });
  state.checks.add(
    addFrameworkGovernanceFindings({
      config: state.config,
      findings: state.findings,
      generatedGraph: state.generatedGraph,
      workspaceLookup: state.workspaceLookup,
    }),
  );
}

async function isRunProjectConfigPhase(state: ProofRunState): Promise<boolean> {
  state.checkItems.start('project routes and configs');
  addProjectConfigFindings(state);
  state.checks.add(
    state.entryProjectPaths.length + state.dtsConfigPaths.length,
  );
  state.checkItems.record('project routes and configs', { unit: 'configs' });
  return isFinishProofPhase(state);
}

async function isRunCheckerTargetPhase(state: ProofRunState): Promise<boolean> {
  state.checkItems.start('checker coverage targets');
  const collection = collectCheckerCoverageTargets(
    state.config,
    state.generatedGraph,
    state.workspaceLookup,
  );

  state.findings.push(...collection.findings);
  state.checkerTargets = collection.targets;
  state.checks.add(collection.targets.length);
  state.checkItems.record('checker coverage targets', { unit: 'targets' });
  return isFinishProofPhase(state);
}

function addCoverageFindings(options: {
  allowlistEntries: AllowlistEntry[];
  baseCoverageByFile: Map<string, CoverageSource[]>;
  coverageByFile: Map<string, CoverageSource[]>;
  outsideCoverage: Map<string, CoverageSource[]>;
  sourceFiles: Set<string>;
  state: ProofRunState;
}): void {
  const uncoveredFindings: ProofFinding[] = [];

  addUncoveredSourceFindings({
    checkerTargets: options.state.checkerTargets,
    config: options.state.config,
    coverageByFile: options.coverageByFile,
    findings: uncoveredFindings,
    sourceFiles: options.sourceFiles,
    workspaceLookup: options.state.workspaceLookup,
  });
  options.state.findings.unshift(...uncoveredFindings);
  addDuplicateGraphCoverageFindings({
    config: options.state.config,
    findings: options.state.findings,
    ownersByFile: collectConfigFileOwners({
      config: options.state.config,
      generatedGraph: options.state.generatedGraph,
      graphRoutes: options.state.graphRoutes,
      projectConfigCache: proofProjectConfigs(options.state),
      sourceFiles: options.sourceFiles,
      virtualFiles: options.state.generatedGraph.generatedFiles,
    }),
    workspaceLookup: options.state.workspaceLookup,
  });
  addAllowlistFindings({
    allowlistEntries: options.allowlistEntries,
    baseCoverageByFile: options.baseCoverageByFile,
    config: options.state.config,
    findings: options.state.findings,
    sourceFiles: options.sourceFiles,
  });
  addSourceBoundaryMismatchFindings({
    config: options.state.config,
    findings: options.state.findings,
    outsideSourceCoverageByFile: options.outsideCoverage,
    workspaceLookup: options.state.workspaceLookup,
  });
}

async function isRunCoveragePhase(state: ProofRunState): Promise<boolean> {
  const sourceFiles = await state.checkItems.observe(
    'expected source files',
    state.ensureExpectedSourceFiles,
  );
  state.readView?.observe('expectedSourceFiles', sourceFiles);

  state.checkItems.start('proof allowlist');
  const allowlist = collectConfiguredAllowlistEntries(state.config);
  state.findings.push(...allowlist.findings);
  state.checks.add(allowlist.entries.length);
  state.checkItems.record('proof allowlist', { unit: 'rules' });
  state.checkItems.start('source coverage');
  const outsideCoverage = new Map<string, CoverageSource[]>();
  const baseCoverageByFile = collectCoverage({
    checkerTargets: state.checkerTargets,
    config: state.config,
    generatedGraph: state.generatedGraph,
    graphRoutes: state.graphRoutes,
    outsideSourceCoverageByFile: outsideCoverage,
    projectConfigCache: proofProjectConfigs(state),
    sourceFiles,
    virtualFiles: state.generatedGraph.generatedFiles,
  });
  const coverageByFile = cloneCoverageByFile(baseCoverageByFile);

  addAllowlistCoverage({
    allowlistEntries: allowlist.entries,
    coverageByFile,
    sourceFiles,
  });
  addCoverageFindings({
    baseCoverageByFile,
    coverageByFile,
    outsideCoverage,
    allowlistEntries: allowlist.entries,
    sourceFiles,
    state,
  });
  state.checks.add(sourceFiles.size);
  state.checkItems.record('source coverage', { unit: 'files' });

  if (!(await isFinishProofPhase(state))) {
    return false;
  }

  await publishProofWarnings(state);
  await state.readView?.commitInputs();
  state.readView?.assertCurrent();
  state.readView?.compare();
  logProofSuccess({ coverageByFile, sourceFiles, state });
  state.options.onStats?.({
    items: state.checkItems.getItems(),
    passed: state.checks.value,
    total: state.checks.value,
  });
  state.readView?.assertCurrent();
  return true;
}

const proofPhases: ProofPhase[] = [
  isRunProjectConfigPhase,
  isRunCheckerTargetPhase,
  isRunCoveragePhase,
];

async function isExecuteProofPhases(state: ProofRunState): Promise<boolean> {
  try {
    for (const phase of proofPhases) {
      if (
        !(await (state.readView === undefined
          ? phase(state)
          : state.readView.runWithInputs(() => phase(state))))
      ) {
        return false;
      }
    }
  } catch (error) {
    return state.checkItems.failActive(error);
  }

  return true;
}

export async function isRunProofCheckImpl(
  config: ResolvedLiminaConfig,
  options: RunProofCheckImplOptions = {},
  capture?: CaptureTaskReadView,
): Promise<boolean> {
  return withPreflight(config, options, undefined, (preflight) => {
    const isRunProof = async (borrow?: CaptureTaskReadView) => {
      let preparePhase: ExecutionPhaseItemSnapshot | undefined;
      const state = await measureTaskProgress(
        options.progress,
        'prepare proof inputs',
        () => createProofRunState(config, { ...options, preflight }, borrow),
        (prepared) => !hasBlockingProofFindings(prepared),
        (phase) => {
          preparePhase = phase;
        },
      );
      if (preparePhase !== undefined) {
        state.checkItems.recordPhase(preparePhase);
      }
      return isExecuteProofPhases(state);
    };
    return capture === undefined
      ? withTaskReadView('proof', isRunProof)
      : isRunProof(capture);
  });
}
