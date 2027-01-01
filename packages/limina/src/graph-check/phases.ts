import type { ProjectInfo } from '#core/import-graph/context';
import { appendRecords } from '#utils/collections';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import { addDeniedReferenceProblems } from './access-denied';
import { addDtsOptionProblems } from './dts-declaration-options';
import { addTypecheckParityProblems } from './dts-typecheck-parity';
import { getProjectCheckerName } from './finding-utilities';
import type { GraphConfigInvalidFinding } from './findings';
import { addReferenceCompletenessProblems } from './reference-completeness';
import { addGeneratedReferenceCycleProblems } from './reference-cycles';
import type { GraphCheckState, GraphRuleState } from './run-state';
import { addWorkspaceReferenceDependencyProblems } from './workspace-reference-dependencies';

function addGraphRouteDiagnostic(
  state: GraphCheckState,
  diagnostic: GraphCheckState['graphRoute']['diagnostics'][number],
): void {
  const filePath = diagnostic.filePath ?? state.config.configPath;

  state.findings.push({
    checkerName: diagnostic.checkerName,
    code: LIMINA_CHECK_ISSUE_CODES.graphConfigInvalid,
    evidence: [{ label: 'checker', value: diagnostic.checkerName }],
    facts: {
      configPath: state.config.configPath,
      kind: 'route',
    },
    filePath,
    locations: [{ filePath, label: 'checker graph route' }],
    presentation: {
      detailLines: diagnostic.detailLines,
      reason: diagnostic.reason,
      title: diagnostic.title,
    },
    task: 'graph:check',
  } satisfies GraphConfigInvalidFinding);
}

export function runGraphRoutePhase(state: GraphCheckState): void {
  state.checkItems.start('source graph routes');
  for (const diagnostic of state.graphRoute.diagnostics) {
    addGraphRouteDiagnostic(state, diagnostic);
  }

  state.checks.add(state.projectPaths.length);
  state.checkItems.record('source graph routes', { unit: 'projects' });
}

function validateProjectReferences(
  state: GraphRuleState,
  project: ProjectInfo,
  shouldSkipReferenceRules: boolean,
): void {
  const checkerName = getProjectCheckerName(
    state.projectCheckerNamesByPath,
    project.configPath,
  );

  addDtsOptionProblems(
    state.config,
    project,
    state.findings,
    state.checks,
    checkerName,
  );
  addDeniedReferenceProblems({
    checks: state.checks,
    config: state.config,
    findings: state.findings,
    project,
    projectCheckerNamesByPath: state.projectCheckerNamesByPath,
    projectsByPath: state.projectsByPath,
    rules: state.graphRules,
    skipReferenceRules: shouldSkipReferenceRules,
  });
}

export function runProjectReferencePhase(
  state: GraphCheckState,
  options?: { readonly skipDerivedReferenceChecks?: boolean },
): void {
  const trace = currentIncrementalTrace();
  const rule = 'graph:project-references';
  const isSkipDerived = options?.skipDerivedReferenceChecks === true;
  state.checkItems.start('project references');
  if ('reused' in state) {
    if (trace)
      for (const config of state.projectPaths)
        trace.emit({
          kind: 'client-graph-project',
          config: trace.path(config),
          rule,
          outcome: 'local-reuse',
        });
    state.checks.add(state.reused.references);
    state.checkItems.record('project references', {
      isCacheHit: true,
      unit: 'checks',
    });
    return;
  }
  for (const project of state.projects) {
    const cached = state.incremental?.hits.get(project.configPath);
    if (cached !== undefined) {
      trace?.emit({
        kind: 'client-graph-project',
        config: trace.path(project.configPath),
        rule,
        outcome: 'local-reuse',
      });
      state.checks.add(cached.checks);
      continue;
    }
    const started = trace?.now();
    const startFinding = state.findings.length;
    const startChecks = state.checks.value;
    addTypecheckParityProblems(
      state.config,
      project,
      state.findings,
      state.checks,
      getProjectCheckerName(
        state.projectCheckerNamesByPath,
        project.configPath,
      ),
      state.projectConfigCache,
      state.incremental?.inputs(project.configPath).companion,
    );
    validateProjectReferences(state, project, isSkipDerived);
    trace?.emit({
      kind: 'client-graph-project',
      config: trace.path(project.configPath),
      rule,
      outcome: 'evaluated',
      durationUs: trace.elapsed(started),
    });
    if (state.incremental === undefined) continue;
    const { digest, factsDigest } = state.incremental.inputs(
      project.configPath,
    );
    if (factsDigest !== undefined) {
      state.incremental.projects[project.configPath] = {
        checks: state.checks.value - startChecks,
        completenessChecks: 0,
        digest,
        factsDigest,
        findings: state.findings.slice(startFinding),
      };
    }
  }

  const isCacheHit =
    state.incremental?.cycles !== undefined &&
    state.incremental.hits.size === state.projects.length;
  if (state.incremental?.cycles) {
    state.checks.add(state.incremental.cycles.checks);
  } else if (isSkipDerived) {
    if (state.incremental) {
      state.incremental.cycles = {
        checks: 0,
        digest: state.incremental.cycleDigest,
        findings: [],
      };
    }
  } else {
    const startFinding = state.findings.length;
    const startChecks = state.checks.value;
    addGeneratedReferenceCycleProblems({
      checks: state.checks,
      config: state.config,
      findings: state.findings,
      projectCheckerNamesByPath: state.projectCheckerNamesByPath,
      projects: state.projects,
    });
    if (state.incremental && startFinding === state.findings.length)
      state.incremental.cycles = {
        digest: state.incremental.cycleDigest,
        checks: state.checks.value - startChecks,
        findings: [],
      };
  }
  state.checkItems.record('project references', { isCacheHit, unit: 'checks' });
}

export function runReferenceCompletenessPhase(state: GraphCheckState): void {
  const trace = currentIncrementalTrace();
  const rule = 'graph:reference-completeness';
  state.checkItems.start('reference completeness');
  if ('reused' in state) {
    if (trace)
      for (const config of state.projectPaths)
        trace.emit({
          kind: 'client-graph-project',
          config: trace.path(config),
          rule,
          outcome: 'local-reuse',
        });
    state.checks.add(state.reused.completeness);
    state.checkItems.record('reference completeness', {
      isCacheHit: true,
      unit: 'references',
    });
    return;
  }
  const { result, findingsByProjectPath } = state.referenceExpectations;
  if ('error' in result) {
    appendRecords(state.findings, state.referenceExpectations.findings);
    throw result.error;
  }
  const expectedReferencesByProjectPath = result.expected;

  for (const project of state.projects) {
    const cached = state.incremental?.hits.get(project.configPath);
    if (cached) {
      trace?.emit({
        kind: 'client-graph-project',
        config: trace.path(project.configPath),
        rule,
        outcome: 'local-reuse',
      });
      state.checks.add(cached.completenessChecks);
      continue;
    }
    const started = trace?.now();
    const startFinding = state.findings.length;
    const startChecks = state.checks.value;
    const expectationFindings =
      findingsByProjectPath.get(project.configPath) ?? [];
    appendRecords(state.findings, expectationFindings);
    addWorkspaceReferenceDependencyProblems({
      checks: state.checks,
      config: state.config,
      findings: state.findings,
      expected: expectedReferencesByProjectPath.get(project.configPath),
      packageTargets: state.packageTargets.get(project.configPath),
      project,
      projectCheckerNamesByPath: state.projectCheckerNamesByPath,
      projectsByPath: state.projectsByPath,
      workspaceLookup: state.workspaceLookup,
    });
    addReferenceCompletenessProblems({
      checks: state.checks,
      config: state.config,
      expectedReferencesByProjectPath,
      findings: state.findings,
      generatedGraph: state.generatedGraph,
      projectCheckerNamesByPath: state.projectCheckerNamesByPath,
      projects: [project],
      projectsByPath: state.projectsByPath,
    });
    trace?.emit({
      kind: 'client-graph-project',
      config: trace.path(project.configPath),
      rule,
      outcome: 'evaluated',
      durationUs: trace.elapsed(started),
    });
    if (state.incremental === undefined) continue;
    const existing = state.incremental.projects[project.configPath];
    if (existing)
      state.incremental.projects[project.configPath] = {
        ...existing,
        completenessChecks: state.checks.value - startChecks,
        findings: [...existing.findings, ...state.findings.slice(startFinding)],
      };
  }
  state.checkItems.record('reference completeness', {
    isCacheHit:
      state.projects.length > 0 &&
      state.incremental?.hits.size === state.projects.length,
    unit: 'references',
  });
}
