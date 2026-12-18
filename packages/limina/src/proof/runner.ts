import type { ResolvedLiminaConfig } from '#config/runner';
import { uniqueCodeUnitSortedStrings as uniqueSortedStrings } from '#utils/collections';
import { currentProfile } from '../application/analysis/observability';
import type { ExecutionPhaseItemSnapshot } from '../check-reporting/snapshot';
import type { ProofCoverageData } from '../daemon/protocol';
import {
  measureTaskProgress,
  reportGovernanceWork,
} from '../execution/progress';
import {
  canUseVerdictCache,
  type ProofVerdictCacheData,
  readVerdictCache,
  type VerdictCacheScope,
  writeVerdictCache,
} from '../governance/verdict-cache';
import {
  assertGovernanceInputsStable,
  currentDaemonSession,
  getHydratedGraphBinding,
  governancePublication,
  readGovernanceFacts,
  runGovernanceTaskThroughDaemon,
} from '../preflight/daemon-bridge';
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
import { collectCheckerCoverageTargets } from './checker-targets';
import { cloneCoverageByFile, type CoverageSource } from './coverage';
import { collectCoverage } from './coverage-collection';
import {
  collectProofProjectConfigFindings,
  type DaemonProofCheckResult,
  evaluateDaemonProofCheck,
  isReportSkippedProofCheck,
  logProofSuccessCounts,
  parseProofCheckSummary,
  persistDaemonProofVerdict,
  proofUnits,
} from './daemon-proof-check';
import type { ProofFinding } from './findings';
import {
  addDuplicateGraphCoverageFindings,
  collectConfigFileOwners,
} from './graph-coverage-ownership';
import { createProofOnDemandCoverageMatcher } from './on-demand-coverage';
import { proofCacheScope, type ProofPlan, qualifyProof } from './plan';
import {
  createProofRunState,
  hasBlockingProofFindings,
  isFinishProofPhase,
  type ProofPhase,
  type ProofRunState,
  publishProofWarnings,
} from './run-state';
import {
  PROOF_PROGRESS_ITEM_NAMES,
  type RunProofCheckImplOptions,
} from './runner-types';
import {
  addSourceBoundaryMismatchFindings,
  addUncoveredSourceFindings,
} from './source-coverage-findings';

const PROOF_CHECK_TASK_ID = 'builtin:proof-check';

function reportProofSuccess(
  state: ProofRunState,
  counts: NonNullable<ProofRunState['coverageCounts']>,
): void {
  state.readView?.assertCurrent();
  logProofSuccessCounts({
    checkerCount: counts.checkerCoverageCount,
    config: state.config,
    dtsConfigCount: state.dtsConfigPaths.length,
    entryProjectCount: state.entryProjectPaths.length,
    graphCount: counts.graphCoverageCount,
    logSuccess: state.options.logSuccess,
    sourceFileCount: counts.expectedSourceFileCount,
  });
  state.options.onStats?.({
    items: state.checkItems.getItems(),
    passed: state.checks.value,
    total: state.checks.value,
  });
  state.readView?.assertCurrent();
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

function addProjectConfigFindings(state: ProofRunState): void {
  state.checks.add(
    collectProofProjectConfigFindings({
      config: state.config,
      dtsConfigPaths: state.dtsConfigPaths,
      entryProjectPaths: state.entryProjectPaths,
      entryRoutes: state.entryRoutes,
      findings: state.findings,
      generatedGraph: state.generatedGraph,
      getProjectConfigCache: () => proofProjectConfigs(state),
      ordinaryConfigPaths: state.ordinaryConfigPaths,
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
  isAllowedOnDemandCoverage: (filePath: string) => boolean;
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
      isAllowedOnDemandCoverage: options.isAllowedOnDemandCoverage,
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
  const workspaceContext = await (
    state.readView?.queries ?? state.preflight
  ).ensureWorkspaceValidated();
  state.readView?.observe('validatedWorkspaceContext', workspaceContext);
  const onDemandCoverage = createProofOnDemandCoverageMatcher({
    config: state.config,
    generatedGraph: state.generatedGraph,
    workspaceContext,
    workspaceLookup: state.workspaceLookup,
  });
  const outsideCoverage = new Map<string, CoverageSource[]>();
  const baseCoverageByFile = collectCoverage({
    checkerTargets: state.checkerTargets,
    config: state.config,
    generatedGraph: state.generatedGraph,
    graphRoutes: state.graphRoutes,
    isAllowedOnDemandCoverage: onDemandCoverage.isAllowed,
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
    isAllowedOnDemandCoverage: onDemandCoverage.isAllowed,
    outsideCoverage,
    allowlistEntries: allowlist.entries,
    sourceFiles,
    state,
  });
  state.checks.add(sourceFiles.size);
  state.checkItems.record('source coverage', { unit: 'files' });
  reportGovernanceWork(state.options, { unit: 'coverage', reused: false });

  if (!(await isFinishProofPhase(state))) {
    return false;
  }

  await publishProofWarnings(state);
  if (getHydratedGraphBinding(state.generatedGraph))
    await assertGovernanceInputsStable(state.generatedGraph, 'proof');
  await state.readView?.commitInputs();
  state.readView?.assertCurrent();
  state.readView?.compare();
  const countCoverageType = (type: CoverageSource['type']): number =>
    coverageByFile
      .values()
      .filter((sources) => sources.some((source) => source.type === type))
      .toArray().length;
  state.coverageCounts = {
    checkerCoverageCount: countCoverageType('checker'),
    expectedSourceFileCount: sourceFiles.size,
    graphCoverageCount: countCoverageType('graph'),
  };
  return true;
}

const proofPhases: ProofPhase[] = [
  isRunProjectConfigPhase,
  isRunCheckerTargetPhase,
  isRunCoveragePhase,
];

function proofPhaseChecks(
  state: ProofRunState,
): ProofVerdictCacheData['phaseChecks'] | undefined {
  const totals = new Map<string, number>();
  for (const item of state.checkItems.getItems()) {
    if (
      item.itemKind === 'check' &&
      item.status === 'passed' &&
      item.checksTotal !== undefined
    )
      totals.set(item.name, item.checksTotal);
  }
  const configs = totals.get('project routes and configs');
  const targets = totals.get('checker coverage targets');
  const rules = totals.get('proof allowlist');
  const files = totals.get('source coverage');
  if (
    configs === undefined ||
    targets === undefined ||
    rules === undefined ||
    files === undefined
  )
    return undefined;
  return {
    'project routes and configs': configs,
    'checker coverage targets': targets,
    'proof allowlist': rules,
    'source coverage': files,
  };
}

async function isRestoreProof(
  state: ProofRunState,
  cached: ProofVerdictCacheData,
): Promise<boolean> {
  for (const name of PROOF_PROGRESS_ITEM_NAMES) {
    if (name === 'expected source files') {
      const sourceFiles = await state.checkItems.observe(
        name,
        state.ensureExpectedSourceFiles,
      );
      state.readView?.observe('expectedSourceFiles', sourceFiles);
      if (sourceFiles.size !== cached.expectedSourceFileCount)
        throw new Error('Proof source boundary changed. Rerun the command.');
      continue;
    }
    state.checkItems.start(name);
    state.checks.add(cached.phaseChecks[name]);
    state.checkItems.record(name, { unit: proofUnits[name] });
  }
  if (getHydratedGraphBinding(state.generatedGraph))
    await assertGovernanceInputsStable(state.generatedGraph, 'proof');
  await state.readView?.commitInputs();
  state.readView?.assertCurrent();
  state.readView?.compare();
  reportGovernanceWork(state.options, { unit: 'coverage', reused: true });
  reportProofSuccess(state, cached);
  return true;
}

async function resolveProofPlan(
  state: ProofRunState,
  scope: VerdictCacheScope,
): Promise<ProofPlan> {
  await readGovernanceFacts(state.generatedGraph, 'proof', []);
  if (!scope.enabled || state.findings.length > 0)
    return { mode: 'full', revision: undefined };
  const previous = readVerdictCache<ProofVerdictCacheData>(scope, 'proof');
  const qualify = () => qualifyProof(state, scope, previous);
  return state.readView === undefined
    ? qualify()
    : state.readView.runWithInputs(qualify);
}

async function isExecuteProofPhases(state: ProofRunState): Promise<boolean> {
  const publication = governancePublication(state.generatedGraph, 'proof');
  const scope: VerdictCacheScope = {
    ...proofCacheScope(state.preflight),
    ...publication,
    assertCurrent: () => state.readView?.assertCurrent(),
    beforePublish: async () => {
      await publication.beforePublish?.();
      await state.readView?.assertInputsStable();
    },
  };
  const plan = await resolveProofPlan(state, scope);
  state.readView?.assertCurrent();
  if (scope.enabled)
    currentProfile()?.metric(
      'governance.proof.hit',
      ['invocation'],
      'calls',
      Number(plan.mode === 'reuse'),
    );
  try {
    if (plan.mode === 'reuse') return await isRestoreProof(state, plan.verdict);
    for (const phase of proofPhases) {
      if (
        !(await (state.readView === undefined
          ? phase(state)
          : state.readView.runWithInputs(() => phase(state))))
      )
        return false;
    }
  } catch (error) {
    return state.checkItems.failActive(error);
  }

  if (
    plan.digest !== undefined &&
    state.coverageCounts !== undefined &&
    state.findings.length === 0
  ) {
    const phaseChecks = proofPhaseChecks(state);
    if (phaseChecks !== undefined)
      await writeVerdictCache<ProofVerdictCacheData>(scope, 'proof', {
        ...state.coverageCounts,
        checks: state.checks.value,
        digest: plan.digest,
        dtsConfigCount: state.dtsConfigPaths.length,
        entryProjectCount: state.entryProjectPaths.length,
        findings: [],
        phaseChecks,
      });
  }
  // onStats is the end of the task. A later workspace edit belongs to the
  // independent analysis publication barrier, even on a cold Proof run.
  if (state.coverageCounts) reportProofSuccess(state, state.coverageCounts);
  return true;
}

function isUsingCustomProofProviders(
  options: RunProofCheckImplOptions,
): boolean {
  const preflight = options.preflight;
  return (
    preflight === undefined ||
    preflight.isUsingCustomProviders ||
    (options.providers !== undefined &&
      options.providers !== preflight.providers)
  );
}

export async function isRunProofCheckImpl(
  config: ResolvedLiminaConfig,
  options: RunProofCheckImplOptions = {},
  capture?: CaptureTaskReadView,
): Promise<boolean> {
  return withPreflight(config, options, undefined, (preflight) => {
    const isRunProof = async (borrow?: CaptureTaskReadView) => {
      const scoped = { ...options, preflight };
      const session = currentDaemonSession();
      const isDaemonEligible =
        session !== undefined &&
        !session.client.isClosed &&
        session.config.configPath === config.configPath &&
        !isUsingCustomProofProviders(scoped);
      if (isDaemonEligible) {
        const canCache = canUseVerdictCache({
          config,
          force: preflight.isForcedAnalysis || session.force,
          hasCustomMocks: false,
        });
        const allowlistPaths = uniqueSortedStrings(
          collectConfiguredAllowlistEntries(config).entries.map(
            (entry) => entry.filePath,
          ),
        );
        const readView = borrow?.(preflight);
        const scope: VerdictCacheScope = {
          config,
          enabled: canCache,
          namespace: preflight.artifactNamespace,
          assertCurrent: () => readView?.assertCurrent(),
        };
        const outcome = await runGovernanceTaskThroughDaemon<
          ProofCoverageData,
          DaemonProofCheckResult
        >({
          allowlistPaths,
          cache: canCache,
          configPath: config.configPath,
          dataKind: 'proof-coverage',
          run: async (data) => {
            const result = await evaluateDaemonProofCheck({
              canCache,
              config,
              data,
              preflight,
              readView,
              runOptions: scoped,
              scope,
            });
            return {
              shouldReport: result.shouldReport,
              ...(preflight.daemonSnapshotId !== undefined && {
                snapshotId: preflight.daemonSnapshotId,
              }),
              status: result.passed ? 'ok' : 'error',
              summary: result.summary,
              value: result,
            };
          },
          snapshotId: preflight.daemonSnapshotId,
          taskId: PROOF_CHECK_TASK_ID,
        });
        if (outcome?.kind === 'skip') {
          const summary = parseProofCheckSummary(outcome.summary);
          if (summary !== undefined) {
            return isReportSkippedProofCheck({
              config,
              readView,
              runOptions: scoped,
              summary,
            });
          }
        } else if (outcome !== undefined) {
          if (outcome.reported && outcome.value.pendingVerdict !== undefined) {
            await persistDaemonProofVerdict(
              scope,
              outcome.value.pendingVerdict,
            );
          }
          return outcome.value.passed;
        }
      }
      let preparePhase: ExecutionPhaseItemSnapshot | undefined;
      const state = await measureTaskProgress(
        options.progress,
        'prepare proof inputs',
        () => createProofRunState(config, scoped, borrow),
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
