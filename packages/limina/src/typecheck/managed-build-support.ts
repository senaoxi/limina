import { toRelativePath } from '#utils/path';
import { shouldUseColor } from '#utils/reporting';
import { TypecheckLogger } from '../logger';
import { formatCheckIssueSummaryReport } from '../reporting';
import type { ResolvedBuildTarget } from './build/target-resolution';
import type { CheckerBuildExecutionResult } from './checker/build-execution';
import {
  formatFailedTargetSummaryReport,
  formatTypecheckProblemSummaryReport,
  shouldLogCheckReport,
} from './runner-shared';
import type { RunBuildOptions, RunBuildResult } from './runner-types';

export interface ManagedBuildContext {
  flowDepth: number;
  options: RunBuildOptions;
  projectRootDir: string;
  target: ResolvedBuildTarget;
}

export function createSelectionFailure(input: {
  options: RunBuildOptions;
  problem: string;
  projectRootDir: string;
  sourceConfigPath: string;
}): RunBuildResult {
  if (shouldLogCheckReport(input.options.report)) {
    TypecheckLogger.error(
      formatCheckIssueSummaryReport({
        color: shouldUseColor(),
        details: input.problem,
        issueCount: 1,
        pluralIssueLabel: 'build selection issues',
        singularIssueLabel: 'build selection issue',
        title: 'Build summary',
      }),
    );
  }
  return {
    failedTargets: [],
    failureKind: 'target-selection',
    passed: false,
    problems: [input.problem],
    projectRootDir: input.projectRootDir,
    rootConfigPaths: [],
    sourceConfigPath: input.sourceConfigPath,
  };
}

function reportPeerFailure(options: {
  context: ManagedBuildContext;
  problems: readonly string[];
}): void {
  const { progress, flow } = options.context.options;
  if (progress) progress.planItem('checker dependency preflight').fail();
  else
    flow?.fail('checker dependency preflight failed', {
      depth: options.context.flowDepth + 1,
    });
  if (!shouldLogCheckReport(options.context.options.report)) return;
  TypecheckLogger.error(
    formatTypecheckProblemSummaryReport({
      pluralIssueLabel: 'checker build issues',
      problems: options.problems,
      singularIssueLabel: 'checker build issue',
      title: 'Checker build summary',
    }),
  );
}

export function createManagedPeerFailure(options: {
  context: ManagedBuildContext;
  problems: readonly string[];
}): RunBuildResult | null {
  if (options.problems.length === 0) return null;
  reportPeerFailure(options);
  return {
    failedTargets: [],
    failureKind: 'peer-dependency',
    problems: [...options.problems],
    passed: false,
    projectRootDir: options.context.projectRootDir,
    rootConfigPaths: [],
    sourceConfigPath: options.context.target.sourceConfigPath,
  };
}

export function logManagedBuildStart(options: {
  context: ManagedBuildContext;
  cwd: string;
  rootConfigPaths: readonly string[];
  targetCount: number;
}): void {
  if (options.context.options.progress) return;
  options.context.options.flow?.info(
    `found ${options.targetCount} build target(s)`,
    { depth: options.context.flowDepth + 1 },
  );
  if (!shouldLogCheckReport(options.context.options.report)) return;
  TypecheckLogger.info(
    [
      `Running build for ${options.targetCount} generated target(s).`,
      `Source: ${toRelativePath(
        options.context.projectRootDir,
        options.context.target.sourceConfigPath,
      )}`,
      `CWD: ${toRelativePath(options.cwd, options.context.projectRootDir)}`,
      `Entries: ${options.rootConfigPaths
        .map((configPath) =>
          toRelativePath(options.context.projectRootDir, configPath),
        )
        .join(', ')}`,
    ].join('\n'),
  );
}

export function reportManagedFailure(options: {
  context: ManagedBuildContext;
  execution: CheckerBuildExecutionResult;
}): void {
  if (
    options.execution.failedResults.length === 0 ||
    !shouldLogCheckReport(options.context.options.report)
  )
    return;
  TypecheckLogger.error(
    formatFailedTargetSummaryReport({
      failedResults: options.execution.failedResults,
      heading: 'build failed:',
      pluralIssueLabel: 'failed checker build targets',
      projectRootDir: options.context.projectRootDir,
      singularIssueLabel: 'failed checker build target',
      title: 'Checker build summary',
    }),
  );
}

function shouldReportManagedSuccess(context: ManagedBuildContext): boolean {
  return (
    shouldLogCheckReport(context.options.report) &&
    context.options.flow?.interactive !== true
  );
}

export function reportManagedSuccess(options: {
  context: ManagedBuildContext;
  targetCount: number;
}): void {
  if (!shouldReportManagedSuccess(options.context)) return;
  TypecheckLogger.success(`Built ${options.targetCount} generated target(s).`);
}

export function createManagedExecutionFailure(options: {
  context: ManagedBuildContext;
  execution: CheckerBuildExecutionResult;
  rootConfigPaths: string[];
}): RunBuildResult {
  return {
    phases: options.execution.phases,
    targetResults: options.execution.results,
    targetOutcomes: options.execution.targetOutcomes,
    failedTargets: options.execution.failedTargets,
    failureKind: options.execution.failureKind,
    problems: options.execution.failedTargets.flatMap((target) =>
      target.message === undefined ? [] : [target.message],
    ),
    passed: false,
    projectRootDir: options.context.projectRootDir,
    rootConfigPaths: options.rootConfigPaths,
    sourceConfigPath: options.context.target.sourceConfigPath,
  };
}

export function createManagedSuccess(options: {
  context: ManagedBuildContext;
  execution: CheckerBuildExecutionResult;
  rootConfigPaths: string[];
}): RunBuildResult {
  return {
    phases: options.execution.phases,
    targetResults: options.execution.results,
    targetOutcomes: options.execution.targetOutcomes,
    failedTargets: options.execution.failedTargets,
    passed: true,
    projectRootDir: options.context.projectRootDir,
    rootConfigPaths: options.rootConfigPaths,
    sourceConfigPath: options.context.target.sourceConfigPath,
  };
}

export type { BuildTargetDescriptor } from './build/target-resolution';
