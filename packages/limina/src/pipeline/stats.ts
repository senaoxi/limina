import { toRelativePath } from '#utils/path';
import type {
  CheckerTargetCheckItemSnapshot,
  LiminaCheckItemUnit,
} from '../check-reporting/snapshot';
import type { LiminaCheckRunTaskStats } from '../execution/run-recorder';
import { createCheckItemStats } from '../execution/stats';
import type { TypecheckTargetResult } from '../typecheck/targets';
import type { CheckerTaskStatsInput } from './types';

function getProblemCount(problems: readonly string[] | undefined): number {
  return problems === undefined ? 1 : problems.length;
}

function getPreflightIssueCount(result: CheckerTaskStatsInput): number {
  return result.passed ? 0 : Math.max(1, getProblemCount(result.problems));
}

function createPreflightStats(
  result: CheckerTaskStatsInput,
): LiminaCheckRunTaskStats {
  const total = result.passed ? 0 : 1;
  return {
    items: [
      createCheckItemStats({
        issues: getPreflightIssueCount(result),
        name: result.passed
          ? 'framework checker entries'
          : 'checker dependency preflight',
        total,
        unit: 'checks',
      }),
      ...(result.phases ?? []),
    ],
    passed: 0,
    total,
  };
}

export function formatCheckerEntryName(
  projectRootDirectory: string,
  configPath: string,
  checkerName?: string,
): string {
  const relativePath = toRelativePath(projectRootDirectory, configPath);
  const checkerEntryMatch = /^\.limina\/tsconfig\/checkers\/([^/]+)\//u.exec(
    relativePath,
  );
  if (checkerEntryMatch !== null) {
    return `${checkerEntryMatch[1]} checker entry`;
  }
  return checkerName === undefined
    ? relativePath
    : `${checkerName}: ${relativePath}`;
}

function createTargetNameMap(
  result: CheckerTaskStatsInput,
): Map<string, string> {
  return new Map(
    result.targetResults.map((targetResult) => [
      targetResult.id,
      formatCheckerEntryName(
        result.projectRootDir,
        targetResult.sourceConfigPath ?? targetResult.configPath,
        targetResult.checkerName,
      ),
    ]),
  );
}

function getTargetStatus(
  targetResult: TypecheckTargetResult,
): 'failed' | 'passed' {
  return targetResult.status === 0 ? 'passed' : 'failed';
}

function createBlockedBy(options: {
  blockedBy: readonly string[];
  targetNamesById: ReadonlyMap<string, string>;
}): { id: string; name: string }[] {
  return options.blockedBy.map((id) => ({
    id,
    name: options.targetNamesById.get(id) ?? id,
  }));
}

function createTargetStatusFields(options: {
  targetNamesById: ReadonlyMap<string, string>;
  targetResult: TypecheckTargetResult;
}):
  | {
      blockedBy: { id: string; name: string }[];
      status: 'blocked';
    }
  | { status: 'failed' | 'passed' } {
  const blockedBy = options.targetResult.blockedBy;
  if (blockedBy === undefined) {
    return { status: getTargetStatus(options.targetResult) };
  }
  return {
    blockedBy: createBlockedBy({
      blockedBy,
      targetNamesById: options.targetNamesById,
    }),
    status: 'blocked',
  };
}

function createTargetStatsItem(options: {
  projectRootDir: string;
  targetNamesById: ReadonlyMap<string, string>;
  targetResult: TypecheckTargetResult;
  unit: LiminaCheckItemUnit;
}): CheckerTargetCheckItemSnapshot {
  const item = createCheckItemStats({
    durationMs: options.targetResult.durationMs,
    issues: options.targetResult.status === 0 ? 0 : 1,
    name: formatCheckerEntryName(
      options.projectRootDir,
      options.targetResult.sourceConfigPath ?? options.targetResult.configPath,
      options.targetResult.checkerName,
    ),
    total: 1,
    unit: options.unit,
  });
  return {
    ...item,
    ...(options.targetResult.commandDurationMs !== undefined && {
      commandDurationMs: options.targetResult.commandDurationMs,
    }),
    id: options.targetResult.id,
    itemKind: 'checker-target',
    ...createTargetStatusFields(options),
  };
}

function countPassedTargets(
  targetResults: readonly TypecheckTargetResult[],
): number {
  return targetResults.filter((target) => target.status === 0).length;
}

function inferCheckerTargetUnit(
  result: CheckerTaskStatsInput,
): 'entries' | 'targets' {
  return result.rootConfigPaths.every((configPath) =>
    /^\.limina\/tsconfig\/checkers\/[^/]+\//u.test(
      toRelativePath(result.projectRootDir, configPath),
    ),
  )
    ? 'entries'
    : 'targets';
}

export function createCheckerTaskStats(
  result: CheckerTaskStatsInput,
  options?: { unit?: 'entries' | 'targets' },
): LiminaCheckRunTaskStats {
  if (result.disabled === true) {
    throw new Error('Disabled checker tasks do not produce statistics.');
  }
  if (result.rootConfigPaths.length === 0) return createPreflightStats(result);
  const unit = options?.unit ?? inferCheckerTargetUnit(result);
  const targetNamesById = createTargetNameMap(result);
  for (const target of result.failedTargets)
    if (target.id !== undefined)
      targetNamesById.set(
        target.id,
        formatCheckerEntryName(
          result.projectRootDir,
          target.configPath,
          target.checkerName,
        ),
      );
  const notRun = (result.targetOutcomes ?? []).filter(
    (outcome) =>
      outcome.status === 'blocked' || outcome.status === 'admission-rejected',
  );
  return {
    items: [
      ...notRun.map((outcome) => ({
        ...createCheckItemStats({
          name: targetNamesById.get(outcome.id) ?? outcome.id,
          total: 0,
          unit,
        }),
        id: outcome.id,
        itemKind: 'checker-target' as const,
        status:
          outcome.status === 'blocked'
            ? ('blocked' as const)
            : ('failed' as const),
        ...(outcome.status === 'blocked' && {
          blockedBy: createBlockedBy({
            blockedBy: outcome.blockedBy,
            targetNamesById,
          }),
        }),
      })),
      ...(result.reusedTargetResults ?? []).map((target) => ({
        ...createCheckItemStats({
          name: `reused ${formatCheckerEntryName(result.projectRootDir, target.sourceConfigPath ?? target.configPath, target.checkerName)}`,
          total: 0,
          unit: 'entries' as const,
        }),
        id: target.id,
        itemKind: 'checker-target' as const,
        status: 'reused' as const,
      })),
      ...result.targetResults.map((targetResult) =>
        createTargetStatsItem({
          projectRootDir: result.projectRootDir,
          targetNamesById,
          targetResult,
          unit,
        }),
      ),
      ...(result.phases ?? []),
    ],
    passed: countPassedTargets(result.targetResults),
    total: result.targetResults.length,
  };
}

export function createCommandTaskStats(options: {
  durationMs: number;
  passed: boolean;
}): LiminaCheckRunTaskStats {
  const passed = options.passed ? 1 : 0;
  return {
    items: [
      createCheckItemStats({
        durationMs: options.durationMs,
        issues: options.passed ? 0 : 1,
        name: 'command execution',
        total: 1,
        unit: 'commands',
      }),
    ],
    passed,
    total: 1,
  };
}
