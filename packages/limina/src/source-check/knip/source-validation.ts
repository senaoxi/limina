import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import type { WorkspaceDependencyDeclaration } from '../../core/packages/authority';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../../core/workspace/validated-context';
import type { CheckCounter } from '../../execution/stats';
import type { SourceFinding } from '../findings';
import { collectKnipSourceIssues, type KnipCliRunner } from '../knip';
import type { SourceCheckIssue } from '../report';
import { createKnipAnalysisPlan, type KnipAnalysisPlan } from './analysis-plan';
import { addGeneratedKnipDiagnostics } from './diagnostics';
import type { OwnerSourceModuleSet } from './unused';
import {
  addUnusedDependencyProblems,
  addUnusedModuleProblems,
} from './unused/findings';
import { collectSourceKnipWorkspaceConfigs } from './workspace-config';

interface KnipValidationOptions {
  beforeAnalysis?: () => Promise<void>;
  afterAnalysis?: () => Promise<void>;
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  generatedGraph: GeneratedTsconfigGraphResult;
  findings: SourceFinding[];
  knipRunner?: KnipCliRunner;
  ownerModuleSets: OwnerSourceModuleSet[];
  sourceIssues: SourceCheckIssue[];
  workspaceDependencyDeclarations: WorkspaceDependencyDeclaration[];
  workspacePackages: WorkspacePackage[];
  workspaceContext: ValidatedWorkspaceContext;
  pathIndex: WorkspaceRegionPathIndex;
}

interface PreparedKnipAnalysis {
  plan: KnipAnalysisPlan;
}

function hasKnipWork(plan: KnipAnalysisPlan): boolean {
  return plan.needsDependencyAnalysis || plan.includeFiles;
}

function prepareKnipAnalysis(
  options: KnipValidationOptions,
): PreparedKnipAnalysis | null {
  const knipWorkspaceConfigs = collectSourceKnipWorkspaceConfigs({
    config: options.config,
    findings: options.findings,
    workspaceContext: options.workspaceContext,
  });
  addGeneratedKnipDiagnostics({
    checks: options.checks,
    config: options.config,
    diagnostics: options.generatedGraph.generatedKnipDiagnostics,
    findings: options.findings,
  });
  const plan = createKnipAnalysisPlan({
    config: options.config,
    declarations: options.workspaceDependencyDeclarations,
    findings: options.findings,
    generatedGraph: options.generatedGraph,
    knipWorkspaceConfigs,
    ownerModuleSets: options.ownerModuleSets,
    workspaceContext: options.workspaceContext,
    workspacePackages: options.workspacePackages,
  });

  if (options.findings.length > 0) {
    return null;
  }

  return hasKnipWork(plan) ? { plan } : null;
}

async function runPreparedKnipAnalysis(options: {
  base: KnipValidationOptions;
  prepared: PreparedKnipAnalysis;
}): Promise<void> {
  await options.base.beforeAnalysis?.();
  const knipIssues = await collectKnipSourceIssues({
    analysisGroups: options.prepared.plan.analysisGroups,
    config: options.base.config,
    ignoredKeys: options.prepared.plan.ignoredDependencies,
    includeFiles: options.prepared.plan.includeFiles,
    knipRunner: options.base.knipRunner,
    ownerProjects: options.prepared.plan.ownerProjects,
    workspacePackages: options.base.workspacePackages,
    workspaceContext: options.base.workspaceContext,
  });
  await options.base.afterAnalysis?.();

  addUnusedDependencyProblems({
    config: options.base.config,
    checks: options.base.checks,
    declarations: options.base.workspaceDependencyDeclarations,
    ignoredDependencies: options.prepared.plan.ignoredDependencies,
    issues: options.base.sourceIssues,
    knipIssues,
  });
  if (options.prepared.plan.includeFiles) {
    addUnusedModuleProblems({
      config: options.base.config,
      checks: options.base.checks,
      ignoredModuleKeys: options.prepared.plan.ignoredModuleKeys,
      issues: options.base.sourceIssues,
      knipIssues,
      ownerModuleSets: options.base.ownerModuleSets,
      pathIndex: options.base.pathIndex,
    });
  }
}

export async function addKnipBackedSourceProblems(
  options: KnipValidationOptions,
): Promise<void> {
  if (!isSourceKnipEnabled(options.config)) {
    return;
  }

  const prepared = prepareKnipAnalysis(options);
  if (!prepared) {
    return;
  }

  await runPreparedKnipAnalysis({ base: options, prepared });
}
