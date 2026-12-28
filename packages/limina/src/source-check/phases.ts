import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import type { PackageOwner } from '#core/workspace/actions';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import { currentProfile } from '../application/analysis/observability';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { ExecutionPhaseItemSnapshot } from '../check-reporting/snapshot';
import {
  measureTaskProgress,
  reportGovernanceWork,
} from '../execution/progress';
import type { CheckCounter } from '../execution/stats';
import {
  sourceImportDigest,
  type SourceImportInput,
} from '../governance/source-imports';
import {
  createGeneratedGraphPathAliases,
  sourceConfigPaths,
} from '../governance/source-inputs';
import {
  createSourcePackageReads,
  sourceFactsVersion,
} from '../governance/source-package-reads';
import type { SourceImportVerdictEntry } from '../governance/verdict-cache';
import { assertGovernanceInputsStable } from '../preflight/daemon-bridge';
import type { CaptureTaskReadView } from '../preflight/task-read-view';
import { createSourceDiagnosticFinding } from './finding-utilities';
import type { SourceFinding } from './findings';
import { addImportAuthorityOwnerConfigProblems } from './import-authority-config-findings';
import {
  compileImportAuthorityAllowRules,
  getSourceOwnerIdentity,
} from './import-authority-grants';
import { importIdentity } from './import-evidence';
import { resolveKnipCliPath } from './knip';
import { addProjectOwnerProblems } from './project-owner-findings';
import { isFinishSourceCheck } from './result-reporting';
import { normalizeSourceRules } from './rule-normalization';
import {
  createSourceCheckState,
  persistSourceVerdicts,
  type SourceCheckState,
} from './run-state';
import type { RunSourceCheckImplOptions } from './runner-types';
import { compileRuntimeModuleRules } from './runtime-modules';
import {
  hasEvaluatedImport,
  type SourceImportOptions,
} from './source-import-validation';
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

function runTsconfigGovernancePhase(state: SourceCheckState): void {
  state.checkItems.start('tsconfig governance');
  const checked = addTsconfigGovernanceProblems({
    checks: state.checks,
    config: state.config,
    configPaths: sourceConfigPaths(state.generatedGraph),
    findings: state.findings,
    generatedGraph: state.generatedGraph,
    previous: state.incremental.previousCache?.tsconfigGovernance,
    next: state.incremental.nextCache.tsconfigGovernance,
    workspaceLookup: state.workspaceLookup,
  });
  if (checked === 0)
    currentProfile()?.metric(
      'governance.source.tsconfig-hit',
      ['invocation'],
      'calls',
      1,
    );
  state.checkItems.record('tsconfig governance', {
    isCacheHit:
      checked === 0 &&
      Object.keys(state.incremental.nextCache.tsconfigGovernance).length > 0,
    unit: 'checks',
  });
}

function runSourceProjectOwnershipPhase(state: SourceCheckState): void {
  state.checkItems.start('source project ownership');
  const trace = currentIncrementalTrace();
  const { evidence, previousCache, nextCache } = state.incremental;
  let isCacheHit: boolean;
  if (evidence.mode === 'reuse') {
    if (trace)
      for (const { project } of state.sourceProjectEntries)
        trace.emit({
          kind: 'client-source-project',
          rule: 'source:project-ownership',
          config: trace.path(project.configPath),
          outcome: 'local-reuse',
        });
    isCacheHit = evidence.projects > 0;
    state.checks.add(evidence.ownershipChecks);
  } else {
    isCacheHit = evidence.ownership.size > 0;
    for (const [path, { digest, owners }] of evidence.ownership) {
      const cached = previousCache?.ownership[path];
      trace?.emit({
        kind: 'client-source-project',
        rule: 'source:project-ownership',
        config: trace.path(path),
        outcome: cached?.digest === digest ? 'local-reuse' : 'evaluated',
      });
      if (cached?.digest === digest) {
        state.checks.add(cached.checks);
        nextCache.ownership[path] = cached;
        continue;
      }
      isCacheHit = false;
      const before = state.checks.value;
      const start = state.findings.length;
      addProjectOwnerProblems({ ...state, owners });
      if (start === state.findings.length)
        nextCache.ownership[path] = {
          checks: state.checks.value - before,
          digest,
          findings: [],
        };
    }
  }
  state.checkItems.record('source project ownership', {
    isCacheHit,
    unit: 'checks',
  });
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

export interface EvaluatedProjectImportsResult {
  readonly cacheEntry?: SourceImportVerdictEntry;
  readonly dirtyFiles: number;
  readonly hitFiles: number;
  readonly passed: boolean;
}

export function traceSourceImportFiles(
  configPath: string,
  files: SourceImportVerdictEntry['files'] | Set<string>,
  request?: string,
  dirty?: ReadonlySet<string>,
): void {
  const trace = currentIncrementalTrace();
  if (!trace) return;
  const config = trace.path(configPath);
  const paths = files instanceof Set ? files : Object.keys(files);
  for (const file of paths) {
    trace.emit({
      kind: 'client-source-file',
      config,
      file: trace.path(file),
      request,
      outcome: dirty?.has(file) ? 'dirty' : 'hit',
    });
  }
}

export function evaluateSourceProjectImports(options: {
  readonly base: SourceImportOptions;
  readonly cached: SourceImportVerdictEntry | undefined;
  readonly checkerNames: readonly string[];
  readonly configPath: string;
  readonly digest: string | undefined;
  readonly factsDigest: string | undefined;
  readonly imports: readonly SourceImportInput[];
  readonly request?: string;
  readonly resolverConfigPath: string;
}): EvaluatedProjectImportsResult {
  const { base, cached, checkerNames, digest, factsDigest, imports } = options;
  const project = {
    configPath: options.configPath,
    resolverConfigPath: options.resolverConfigPath,
  };
  const checkerName = checkerNames.length === 1 ? checkerNames[0] : undefined;
  const startFinding = base.findings.length;
  if (!digest || !factsDigest) {
    for (const collected of imports) {
      hasEvaluatedImport({ base, checkerName, collected, project });
    }
    const dirty = new Set(imports.map((input) => input.importRecord.filePath));
    traceSourceImportFiles(options.configPath, dirty, options.request, dirty);
    return {
      dirtyFiles: dirty.size,
      hitFiles: 0,
      passed: startFinding === base.findings.length,
    };
  }
  const startChecks = base.checks.value;
  const files: SourceImportVerdictEntry['files'] = {};
  const dirty = new Set<string>();
  for (const input of imports) {
    const record = input.importRecord;
    const file = record.filePath;
    const row = files[file] ?? { checks: 0, records: {} };
    files[file] = row;
    const identity = importIdentity(record);
    const before = base.checks.value;
    const next: Record<string, string> = {};
    const isChanged = hasEvaluatedImport({
      base,
      checkerName,
      collected: input,
      project,
      next,
      previous: cached?.files[file]?.records[identity],
    });
    if (isChanged || cached?.files[file]?.records[identity] === undefined)
      dirty.add(file);
    row.records[identity] = next;
    row.checks += base.checks.value - before;
  }
  const dirtyFiles = dirty.size;
  traceSourceImportFiles(options.configPath, files, options.request, dirty);
  const hitFiles = Object.keys(files).length - dirtyFiles;
  const isPassed = startFinding === base.findings.length;
  return {
    cacheEntry: isPassed
      ? {
          checks: base.checks.value - startChecks,
          digest,
          factsDigest,
          files,
          findings: [],
        }
      : { partial: true, files },
    dirtyFiles,
    hitFiles,
    passed: isPassed,
  };
}

export function compileSourcePolicy(options: {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  packageOwners: readonly PackageOwner[];
  projectPathAliases: ReadonlyMap<string, string>;
  projectPaths: readonly string[];
  solutionConfigPaths: ReadonlySet<string>;
  sourceConfigPaths: Iterable<string>;
  validate?: boolean;
  warn?: (message: string) => void;
}): Pick<
  SourceImportOptions,
  'importAuthorityAllowRules' | 'runtimeModuleRules' | 'sourceRules'
> {
  const { checks, config, findings } = options;
  const compiled = compileImportAuthorityAllowRules(config);
  if (options.validate !== false) {
    checks.add(compiled.checks);
    findings.push(...compiled.findings);
    addImportAuthorityOwnerConfigProblems({
      checks,
      config,
      findings,
      ownerIdentities: new Set(
        options.packageOwners.map((owner) =>
          getSourceOwnerIdentity({ config, owner }),
        ),
      ),
    });
  }
  const sourceRules = normalizeSourceRules({
    ...options,
    checks: options.validate === false ? undefined : checks,
    findings: options.validate === false ? [] : findings,
    warnOnUnmatched: options.validate,
  });
  return {
    importAuthorityAllowRules: compiled.rules,
    runtimeModuleRules: compileRuntimeModuleRules(config),
    sourceRules,
  };
}

async function runSourceImportAuthorityPhase(
  state: SourceImportAuthorityPhaseInput,
): Promise<void> {
  state.checkItems.start('source import authority');
  const beforePolicy = state.checks.value;
  const policy = compileSourcePolicy({
    checks: state.checks,
    config: state.config,
    findings: state.findings,
    packageOwners: state.packageOwners,
    projectPathAliases: createGeneratedGraphPathAliases(state.generatedGraph),
    projectPaths: state.sourceProjectEntries.map(
      (entry) => entry.project.configPath,
    ),
    solutionConfigPaths: new Set(
      state.generatedGraph.ownershipPlan.solutions.keys(),
    ),
    sourceConfigPaths: state.generatedGraph.ownershipPlan.typeConfigs.keys(),
  });

  const hasPolicyChecks = state.checks.value !== beforePolicy;
  const { previousCache, nextCache, scope, evidence } = state.incremental;
  const trace = currentIncrementalTrace();
  if (evidence.mode === 'reuse') {
    if (trace) {
      for (const { project } of state.sourceProjectEntries) {
        const config = project.configPath;
        trace.emit({
          kind: 'client-source-project',
          rule: 'source:import-authority',
          config: trace.path(config),
          outcome: 'local-reuse',
        });
        const cached = previousCache?.importAuthority[config];
        if (cached) traceSourceImportFiles(config, cached.files);
      }
    }
    state.checks.add(evidence.importChecks);
    recordSourceWork(
      state.options,
      evidence.projects,
      evidence.projects,
      evidence.importFiles,
      0,
      0,
    );
    state.checkItems.record('source import authority', {
      isCacheHit: !hasPolicyChecks && evidence.projects > 0,
      unit: 'imports',
    });
    return;
  }
  const base = {
    checks: state.checks,
    config: state.config,
    ...policy,
    packages: state.packages,
    pathIndex: state.workspacePathIndex,
    findings: state.findings,
    rootPackage: state.rootPackage,
    workspaceLookup: state.workspaceLookup,
  };
  const packageVersion = createSourcePackageReads({
    root: state.config.rootDir,
    packages: state.packages,
    lookup: state.workspaceLookup,
  });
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
    const complete = previous?.partial ? undefined : previous;
    const cached = complete?.digest === digest ? complete : undefined;
    if ('imports' in batch && 'projectPath' in batch) transferred++;
    const imports =
      'matchedDigest' in batch
        ? batch.matchedDigest
        : (batch.digest ?? (digest && sourceImportDigest(batch.imports)));
    const workspace = evidence.workspaceVersion;
    const observed = imports ? { workspace, imports } : undefined;
    // Unchanged snapshots need no manifest replay. A workspace change only
    // invalidates policies whose observed package keys changed.
    const factsDigest = imports
      ? complete?.observed?.workspace === workspace &&
        complete.observed.imports === imports
        ? complete.factsDigest
        : 'imports' in batch
          ? sourceFactsVersion(imports, packageVersion(batch.imports))
          : undefined
      : undefined;
    if (cached && cached.factsDigest === factsDigest) {
      trace?.emit({
        kind: 'client-source-project',
        rule: 'source:import-authority',
        config: trace.path(configPath),
        outcome: 'local-reuse',
      });
      traceSourceImportFiles(configPath, cached.files);
      hitCount++;
      hitFiles += Object.keys(cached.files).length;
      state.checks.add(cached.checks);
      nextCache.importAuthority[configPath] = { ...cached, observed };
      return;
    }
    if (!('imports' in batch))
      throw new Error('Unqualified daemon source verdict.');
    const evaluated = evaluateSourceProjectImports({
      base,
      cached: previous,
      checkerNames: entry.checkerNames,
      configPath,
      digest,
      factsDigest,
      imports: batch.imports,
      resolverConfigPath: entry.project.resolverConfigPath,
    });
    trace?.emit({
      kind: 'client-source-project',
      rule: 'source:import-authority',
      config: trace.path(configPath),
      outcome: 'evaluated',
    });
    hitFiles += evaluated.hitFiles;
    dirtyFiles += evaluated.dirtyFiles;
    if (evaluated.cacheEntry !== undefined) {
      nextCache.importAuthority[configPath] = evaluated.cacheEntry.partial
        ? evaluated.cacheEntry
        : { ...evaluated.cacheEntry, observed };
    }
  });
  recordSourceWork(
    state.options,
    state.sourceProjectEntries.length,
    hitCount,
    hitFiles,
    dirtyFiles,
    transferred,
  );
  state.checkItems.record('source import authority', {
    isCacheHit:
      !hasPolicyChecks &&
      hitCount > 0 &&
      hitCount === state.sourceProjectEntries.length,
    unit: 'imports',
  });
}

export function recordSourceWork(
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

export function precheckKnipDependency(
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
    if (state.readView === undefined) runTsconfigGovernancePhase(state);
    else state.readView.runWithInputs(() => runTsconfigGovernancePhase(state));
  } catch (error) {
    return state.checkItems.failActive(error);
  }
  return state;
}

export async function isFinishSourceCheckAnalysis(
  state: SourceCheckState,
): Promise<boolean> {
  try {
    runSourceProjectOwnershipPhase(state);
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
