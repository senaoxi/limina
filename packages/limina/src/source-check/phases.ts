import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import {
  collectGeneratedSourceConfigPaths,
  collectGovernedSourceConfigPaths,
} from '#core/build-graph/runner';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { ExecutionPhaseItemSnapshot } from '../check-reporting/snapshot';
import { measureTaskProgress } from '../execution/progress';
import type { CaptureTaskReadView } from '../preflight/task-read-view';
import { createSourceDiagnosticFinding } from './finding-utilities';
import { addImportAuthorityOwnerConfigProblems } from './import-authority-config-findings';
import {
  collectImportAuthorityAllowRules,
  getSourceOwnerIdentity,
} from './import-authority-grants';
import { resolveKnipCliPath } from './knip';
import { isFinishSourceCheck } from './result-reporting';
import { createSourceCheckState, type SourceCheckState } from './run-state';
import type { RunSourceCheckImplOptions } from './runner-types';
import { compileRuntimeModuleRules } from './runtime-modules';
import { addSourceImportProblems } from './source-import-validation';
import { addSourceProjectOwnerProblems } from './source-projects';
import { addTsconfigGovernanceProblems } from './tsconfig-governance';

type SourceRoutePhaseInput = Readonly<
  Pick<
    SourceCheckState,
    'checkItems' | 'checks' | 'findings' | 'graphRoute' | 'projectPaths'
  >
>;

async function runSourceRoutePhase(
  state: SourceRoutePhaseInput,
): Promise<void> {
  state.checkItems.start('source graph routes');
  state.findings.push(
    ...state.graphRoute.diagnostics.map((diagnostic) =>
      createSourceDiagnosticFinding({
        checkerName: diagnostic.checkerName,
        code: LIMINA_CHECK_ISSUE_CODES.sourceTsconfigGovernance,
        facts: {
          checkerName: diagnostic.checkerName,
          configPath: diagnostic.filePath,
          kind: 'checker-route',
        },
        filePath: diagnostic.filePath,
        lines: diagnostic.detailLines,
        reason: diagnostic.reason,
        title: diagnostic.title,
      }),
    ),
  );
  state.checks.add(state.projectPaths.length);
  state.checkItems.record('source graph routes', { unit: 'projects' });
}

type TsconfigGovernancePhaseInput = Readonly<
  Pick<
    SourceCheckState,
    | 'checkItems'
    | 'checks'
    | 'config'
    | 'core'
    | 'findings'
    | 'generatedGraph'
    | 'readView'
    | 'workspaceLookup'
  >
>;

async function runTsconfigGovernancePhase(
  state: TsconfigGovernancePhaseInput,
): Promise<void> {
  state.checkItems.start('tsconfig governance');
  await addTsconfigGovernanceProblems({
    checks: state.checks,
    config: state.config,
    configPaths: [
      ...new Set([
        ...collectGeneratedSourceConfigPaths(state.generatedGraph),
        ...collectGovernedSourceConfigPaths(state.generatedGraph),
      ]),
    ],
    findings: state.findings,
    generatedGraph: state.generatedGraph,
    projectConfigCache:
      state.readView?.queries === undefined
        ? state.core.projectConfigs
        : state.readView.projectConfigs,
    workspaceLookup: state.workspaceLookup,
  });
  state.checkItems.record('tsconfig governance', { unit: 'checks' });
}

type SourceProjectOwnershipPhaseInput = Readonly<
  Pick<
    SourceCheckState,
    | 'checkItems'
    | 'checks'
    | 'config'
    | 'findings'
    | 'sourceProjectEntries'
    | 'workspaceLookup'
  >
>;

function runSourceProjectOwnershipPhase(
  state: SourceProjectOwnershipPhaseInput,
): void {
  state.checkItems.start('source project ownership');
  addSourceProjectOwnerProblems({
    checks: state.checks,
    config: state.config,
    findings: state.findings,
    sourceProjectEntries: state.sourceProjectEntries,
    workspaceLookup: state.workspaceLookup,
  });
  state.checkItems.record('source project ownership', { unit: 'checks' });
}

type SourceImportAuthorityPhaseInput = Readonly<
  Pick<
    SourceCheckState,
    | 'checkItems'
    | 'checks'
    | 'config'
    | 'findings'
    | 'packageOwners'
    | 'packages'
    | 'collectProjectFacts'
    | 'rootPackage'
    | 'sourceProjectEntries'
    | 'workspaceLookup'
    | 'workspacePathIndex'
  >
>;

function collectOwnerIdentities(
  state: SourceImportAuthorityPhaseInput,
): Set<string> {
  return new Set(
    state.packageOwners.map((owner) =>
      getSourceOwnerIdentity({ config: state.config, owner }),
    ),
  );
}

async function runSourceImportAuthorityPhase(
  state: SourceImportAuthorityPhaseInput,
): Promise<void> {
  state.checkItems.start('source import authority');
  const importAuthorityAllowRules = collectImportAuthorityAllowRules({
    checks: state.checks,
    config: state.config,
    findings: state.findings,
  });
  const runtimeModuleRules = compileRuntimeModuleRules(state.config);

  addImportAuthorityOwnerConfigProblems({
    checks: state.checks,
    config: state.config,
    findings: state.findings,
    ownerIdentities: collectOwnerIdentities(state),
  });
  await state.collectProjectFacts((entry, facts) =>
    addSourceImportProblems({
      checks: state.checks,
      config: state.config,
      entry,
      facts,
      importAuthorityAllowRules,
      packages: state.packages,
      pathIndex: state.workspacePathIndex,
      findings: state.findings,
      rootPackage: state.rootPackage,
      runtimeModuleRules,
      workspaceLookup: state.workspaceLookup,
    }),
  );
  state.checkItems.record('source import authority', { unit: 'imports' });
}

function resolveKnipDependency(
  resolveCliPath: RunSourceCheckImplOptions['resolveKnipCliPath'],
): void {
  const resolver = resolveCliPath ?? resolveKnipCliPath;
  resolver();
}

function precheckKnipDependency(
  config: ResolvedLiminaConfig,
  options: RunSourceCheckImplOptions,
): void {
  if (options.knipRunner !== undefined || !isSourceKnipEnabled(config)) return;
  resolveKnipDependency(options.resolveKnipCliPath);
}

export async function prepareSourceCheck(
  config: ResolvedLiminaConfig,
  options: RunSourceCheckImplOptions = {},
  capture?: CaptureTaskReadView,
): Promise<SourceCheckState> {
  let preparePhase: ExecutionPhaseItemSnapshot | undefined;
  const state = await measureTaskProgress(
    options.progress,
    'prepare source check inputs',
    () => {
      precheckKnipDependency(config, options);
      return createSourceCheckState(config, options, capture);
    },
    undefined,
    (phase) => {
      preparePhase = phase;
    },
  );
  if (preparePhase !== undefined) state.checkItems.recordPhase(preparePhase);

  try {
    await runSourceRoutePhase({
      checkItems: state.checkItems,
      checks: state.checks,
      findings: state.findings,
      graphRoute: state.graphRoute,
      projectPaths: state.projectPaths,
    });
    await (state.readView === undefined
      ? runTsconfigGovernancePhase(state)
      : state.readView.runWithInputs(() => runTsconfigGovernancePhase(state)));
  } catch (error) {
    return state.checkItems.failActive(error);
  }
  return state;
}

export async function isFinishSourceCheckAnalysis(
  state: SourceCheckState,
): Promise<boolean> {
  try {
    runSourceProjectOwnershipPhase({
      checkItems: state.checkItems,
      checks: state.checks,
      config: state.config,
      findings: state.findings,
      sourceProjectEntries: state.sourceProjectEntries,
      workspaceLookup: state.workspaceLookup,
    });
    await runSourceImportAuthorityPhase({
      checkItems: state.checkItems,
      checks: state.checks,
      config: state.config,
      collectProjectFacts: state.collectProjectFacts,
      findings: state.findings,
      packageOwners: state.packageOwners,
      packages: state.packages,
      rootPackage: state.rootPackage,
      sourceProjectEntries: state.sourceProjectEntries,
      workspaceLookup: state.workspaceLookup,
      workspacePathIndex: state.workspacePathIndex,
    });
  } catch (error) {
    return state.checkItems.failActive(error);
  }
  await state.readView?.commitInputs();
  state.readView?.compare();
  return isFinishSourceCheck({
    checkItems: state.checkItems,
    checks: state.checks,
    config: state.config,
    findings: state.findings,
    options: state.options,
    preflight: state.preflight,
    readView: state.readView,
    sourceIssues: state.sourceIssues,
    sourceProjectEntries: state.sourceProjectEntries,
  });
}
