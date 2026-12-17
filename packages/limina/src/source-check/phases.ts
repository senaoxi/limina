import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import { currentProfile } from '../application/analysis/observability';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { ExecutionPhaseItemSnapshot } from '../check-reporting/snapshot';
import {
  measureTaskProgress,
  reportGovernanceWork,
} from '../execution/progress';
import { createGeneratedGraphPathAliases } from '../governance/source-config-rules';
import { sourceImportDigest } from '../governance/source-imports';
import type { SourceImportVerdictEntry } from '../governance/verdict-cache';
import { assertGovernanceInputsStable } from '../preflight/daemon-bridge';
import type { CaptureTaskReadView } from '../preflight/task-read-view';
import { createSourceDiagnosticFinding } from './finding-utilities';
import { addImportAuthorityOwnerConfigProblems } from './import-authority-config-findings';
import {
  compileImportAuthorityAllowRules,
  getSourceOwnerIdentity,
} from './import-authority-grants';
import { resolveKnipCliPath } from './knip';
import { sourceConfigPaths } from './plan';
import { isFinishSourceCheck } from './result-reporting';
import { normalizeSourceRules } from './rule-normalization';
import {
  createSourceCheckState,
  persistSourceVerdicts,
  type SourceCheckState,
} from './run-state';
import type { RunSourceCheckImplOptions } from './runner-types';
import { compileRuntimeModuleRules } from './runtime-modules';
import { addSourceImportProblem } from './source-import-validation';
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
    | 'incremental'
    | 'readView'
    | 'workspaceLookup'
  >
>;

async function runTsconfigGovernancePhase(
  state: TsconfigGovernancePhaseInput,
): Promise<void> {
  state.checkItems.start('tsconfig governance');
  const digest = state.incremental.evidence.tsconfig;
  const cached = state.incremental.previousCache?.tsconfigGovernance;
  if (cached !== undefined && cached.digest === digest) {
    state.findings.push(...cached.findings);
    state.checks.add(cached.checks);
    state.incremental.nextCache.tsconfigGovernance = cached;
    currentProfile()?.metric(
      'governance.source.tsconfig-hit',
      ['invocation'],
      'calls',
      1,
    );
    state.checkItems.record('tsconfig governance', { unit: 'checks' });
    return;
  }
  const startFinding = state.findings.length;
  const startChecks = state.checks.value;
  await addTsconfigGovernanceProblems({
    checks: state.checks,
    config: state.config,
    configPaths: sourceConfigPaths(state.generatedGraph),
    findings: state.findings,
    generatedGraph: state.generatedGraph,
    projectConfigCache:
      state.readView?.queries === undefined
        ? state.core.projectConfigs
        : state.readView.projectConfigs,
    workspaceLookup: state.workspaceLookup,
  });
  state.incremental.nextCache.tsconfigGovernance = {
    checks: state.checks.value - startChecks,
    digest,
    findings: state.findings.slice(startFinding),
  };
  state.checkItems.record('tsconfig governance', { unit: 'checks' });
}

type SourceProjectOwnershipPhaseInput = Readonly<
  Pick<
    SourceCheckState,
    | 'checkItems'
    | 'checks'
    | 'config'
    | 'findings'
    | 'incremental'
    | 'sourceProjectEntries'
    | 'workspaceLookup'
  >
>;

function runSourceProjectOwnershipPhase(
  state: SourceProjectOwnershipPhaseInput,
): void {
  state.checkItems.start('source project ownership');
  const dirtyEntries: typeof state.sourceProjectEntries = [];
  const { evidence } = state.incremental;
  if (evidence.mode === 'reuse') {
    state.checks.add(evidence.ownershipChecks);
    state.checkItems.record('source project ownership', { unit: 'checks' });
    return;
  }
  const digests = evidence.ownership;
  for (const entry of state.sourceProjectEntries) {
    const configPath = entry.project.configPath;
    const digest = digests.get(configPath);
    if (!digest)
      throw new Error(`Missing source ownership evidence for ${configPath}.`);
    const cached = state.incremental.previousCache?.ownership[configPath];
    if (cached !== undefined && cached.digest === digest) {
      state.findings.push(...cached.findings);
      state.checks.add(cached.checks);
      state.incremental.nextCache.ownership[configPath] = cached;
    } else {
      dirtyEntries.push(entry);
    }
  }
  for (const entry of dirtyEntries) {
    const startFinding = state.findings.length;
    const startChecks = state.checks.value;
    addSourceProjectOwnerProblems({
      checks: state.checks,
      config: state.config,
      findings: state.findings,
      sourceProjectEntries: [entry],
      workspaceLookup: state.workspaceLookup,
    });
    const configPath = entry.project.configPath;
    state.incremental.nextCache.ownership[configPath] = {
      checks: state.checks.value - startChecks,
      digest: digests.get(configPath) ?? '',
      findings: state.findings.slice(startFinding),
    };
  }
  state.checkItems.record('source project ownership', { unit: 'checks' });
}

type SourceImportAuthorityPhaseInput = Readonly<
  Pick<
    SourceCheckState,
    | 'checkItems'
    | 'checks'
    | 'config'
    | 'findings'
    | 'generatedGraph'
    | 'incremental'
    | 'options'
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
  const compiled = compileImportAuthorityAllowRules(state.config);
  state.checks.add(compiled.checks);
  state.findings.push(...compiled.findings);
  const runtimeModuleRules = compileRuntimeModuleRules(state.config);
  const ownerIdentities = collectOwnerIdentities(state);

  addImportAuthorityOwnerConfigProblems({
    checks: state.checks,
    config: state.config,
    findings: state.findings,
    ownerIdentities,
  });
  const sourceRules = normalizeSourceRules({
    checks: state.checks,
    config: state.config,
    findings: state.findings,
    projectPathAliases: createGeneratedGraphPathAliases(state.generatedGraph),
    projectPaths: state.sourceProjectEntries.map(
      (entry) => entry.project.configPath,
    ),
    solutionConfigPaths: new Set(
      state.generatedGraph.ownershipPlan.solutions.keys(),
    ),
    sourceConfigPaths: state.generatedGraph.ownershipPlan.typeConfigs.keys(),
  });

  const { previousCache, nextCache, scope, evidence } = state.incremental;
  if (evidence.mode === 'reuse') {
    state.checks.add(evidence.importChecks);
    recordSourceWork(
      state.options,
      evidence.projects,
      evidence.projects,
      evidence.importFiles,
      0,
      0,
    );
    state.checkItems.record('source import authority', { unit: 'imports' });
    return;
  }
  const base = {
    checks: state.checks,
    config: state.config,
    importAuthorityAllowRules: compiled.rules,
    packages: state.packages,
    pathIndex: state.workspacePathIndex,
    findings: state.findings,
    rootPackage: state.rootPackage,
    runtimeModuleRules,
    sourceRules,
    workspaceLookup: state.workspaceLookup,
  };
  let hitCount = 0;
  let hitFiles = 0;
  let dirtyFiles = 0;
  let transferred = 0;
  await state.collectProjectFacts((entry, batch) => {
    const { configPath } = entry.project;
    const digest = scope.enabled ? evidence.imports.get(configPath) : undefined;
    if (!digest && scope.enabled)
      throw new Error(`Missing source authority evidence for ${configPath}.`);
    const previous = previousCache?.importAuthority[configPath];
    const cached = previous?.digest === digest ? previous : undefined;
    if ('imports' in batch && 'projectPath' in batch) transferred++;
    const factsDigest =
      'matchedDigest' in batch
        ? batch.matchedDigest
        : (batch.digest ?? (digest && sourceImportDigest(batch.imports)));
    if (cached && cached.factsDigest === factsDigest) {
      hitCount++;
      hitFiles += Object.keys(cached.files).length;
      state.checks.add(cached.checks);
      nextCache.importAuthority[configPath] = cached;
      return;
    }
    if (!('imports' in batch))
      throw new Error('Unqualified daemon source verdict.');
    const checkerName =
      entry.checkerNames.length === 1 ? entry.checkerNames[0] : undefined;
    if (!digest || !factsDigest) {
      for (const collected of batch.imports)
        addSourceImportProblem({
          base,
          checkerName,
          collected,
          project: entry.project,
        });
      dirtyFiles += new Set(
        batch.imports.map((input) => input.importRecord.filePath),
      ).size;
      return;
    }
    const startFinding = state.findings.length;
    const startChecks = state.checks.value;
    const files: SourceImportVerdictEntry['files'] = {};
    // Preserve the original occurrence order across files when reporting errors.
    const byFile = Map.groupBy(
      batch.imports,
      (input) => input.importRecord.filePath,
    );
    const dirty = new Set<string>();
    for (const [file, imports] of byFile) {
      const fileDigest = sourceImportDigest(imports);
      const earlier = cached?.files[file];
      if (earlier && earlier.digest === fileDigest) {
        hitFiles++;
        state.checks.add(earlier.checks);
        files[file] = earlier;
      } else {
        dirtyFiles++;
        dirty.add(file);
        files[file] = { digest: fileDigest, checks: 0 };
      }
    }
    for (const input of batch.imports) {
      const file = input.importRecord.filePath;
      if (!dirty.has(file)) continue;
      const before = state.checks.value;
      addSourceImportProblem({
        base,
        checkerName,
        collected: input,
        project: entry.project,
      });
      const row = files[file];
      if (row) row.checks += state.checks.value - before;
    }
    if (startFinding === state.findings.length)
      nextCache.importAuthority[configPath] = {
        checks: state.checks.value - startChecks,
        digest,
        factsDigest,
        files,
        findings: [],
      };
  });
  recordSourceWork(
    state.options,
    state.sourceProjectEntries.length,
    hitCount,
    hitFiles,
    dirtyFiles,
    transferred,
  );
  state.checkItems.record('source import authority', { unit: 'imports' });
}

function recordSourceWork(
  options: RunSourceCheckImplOptions,
  projects: number,
  hitCount: number,
  hitFiles: number,
  dirtyFiles: number,
  transferred: number,
): void {
  reportGovernanceWork(options, {
    unit: 'import file',
    reused: hitFiles,
    checked: dirtyFiles,
  });
  const profile = currentProfile();
  profile?.metric(
    'governance.source.hit-import-files',
    ['invocation'],
    'calls',
    hitFiles,
  );
  profile?.metric(
    'governance.source.dirty-import-files',
    ['invocation'],
    'calls',
    dirtyFiles,
  );
  profile?.metric(
    'governance.source.ipc-projects',
    ['invocation'],
    'calls',
    transferred,
  );
  profile?.metric(
    'governance.source.hit-projects',
    ['invocation'],
    'calls',
    hitCount,
  );
  profile?.metric(
    'governance.source.dirty-projects',
    ['invocation'],
    'calls',
    projects - hitCount,
  );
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
      incremental: state.incremental,
      sourceProjectEntries: state.sourceProjectEntries,
      workspaceLookup: state.workspaceLookup,
    });
    await runSourceImportAuthorityPhase({
      checkItems: state.checkItems,
      checks: state.checks,
      config: state.config,
      collectProjectFacts: state.collectProjectFacts,
      findings: state.findings,
      generatedGraph: state.generatedGraph,
      incremental: state.incremental,
      options: state.options,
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
  await assertGovernanceInputsStable(state.generatedGraph, 'source');
  await state.readView?.commitInputs();
  state.readView?.compare();
  state.readView?.assertCurrent();
  await persistSourceVerdicts(state);
  return isFinishSourceCheck({
    checkItems: state.checkItems,
    checks: state.checks,
    config: state.config,
    findings: state.findings,
    options: state.options,
    preflight: state.preflight,
    readView: state.readView,
    sourceIssues: state.sourceIssues,
    projectCount:
      state.incremental.evidence.mode === 'reuse'
        ? state.incremental.evidence.projects
        : state.sourceProjectEntries.length,
  });
}
