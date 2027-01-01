import { isIntegerNumber } from '#utils/validation/is-integer';
import type {
  CheckerTargetCheckItemSnapshot,
  LiminaCheckRunBlockedBy,
  LiminaCheckRunCheckItemSummary,
  LiminaCheckRunDaemonSummary,
  LiminaCheckRunSummary,
  LiminaCheckRunTaskSummary,
  LiminaCheckTaskDaemonSummary,
} from './types';
import {
  CHECKER_TARGET_ID_PATTERN,
  hasOnlyKeys,
  isFiniteNonNegativeNumber,
  isKnownIssueTask,
  isLiminaCheckDaemonAnalysisMode,
  isLiminaCheckRunCheckItemStatus,
  isLiminaCheckRunPhaseStatus,
  isLiminaCheckRunResult,
  isLiminaCheckRunTaskKind,
  isLiminaCheckRunTaskStatus,
  isNonEmptyString,
  isNonNegativeInteger,
  isOptionalArray,
  isOptionalFiniteNonNegativeNumber,
  isOptionalLiminaCheckItemUnit,
  isOptionalNonNegativeInteger,
  isOptionalRecord,
  isOptionalString,
  isRecord,
} from './validation-shared';

const CHECK_ITEM_STATISTIC_KEYS = new Set([
  'checksPassed',
  'checksTotal',
  'durationMs',
  'issues',
  'itemKind',
  'name',
  'status',
  'unit',
]);

const CHECKER_TARGET_CHECK_ITEM_KEYS = new Set([
  ...CHECK_ITEM_STATISTIC_KEYS,
  'blockedBy',
  'commandDurationMs',
  'id',
]);

const BLOCKED_BY_KEYS = new Set(['id', 'label']);
const CHECKER_TARGET_BLOCKER_KEYS = new Set(['id', 'name']);

const PHASE_ITEM_KEYS = new Set(['durationMs', 'itemKind', 'name', 'status']);

const TASK_DAEMON_KEYS = new Set([
  'bytes',
  'cachedRules',
  'calls',
  'codecDurationMs',
  'ipcDurationMs',
  'totalRules',
  'workDurationMs',
]);

const RUN_DAEMON_KEYS = new Set([
  'analysisDurationMs',
  'analysisMode',
  'bindDurationMs',
  'changedFiles',
  'connectDurationMs',
  'consumerPrepareDurationMs',
  'ipcBytes',
  'ipcCalls',
  'ipcCodecDurationMs',
  'ipcDurationMs',
  'queueDurationMs',
  'rebuiltProjects',
  'reusedProjects',
  'spawnDurationMs',
  'spawned',
  'totalProjects',
  'workDurationMs',
]);

const TASK_KEYS = new Set([
  'blockedBy',
  'checkItems',
  'checksPassed',
  'checksTotal',
  'completedAt',
  'daemon',
  'durationMs',
  'generation',
  'id',
  'issueTask',
  'kind',
  'label',
  'reason',
  'startedAt',
  'state',
]);

const RUN_KEYS = new Set([
  'blockedBy',
  'cachePublishDurationMs',
  'command',
  'completedAt',
  'configPath',
  'createdAt',
  'daemon',
  'durationMs',
  'pipeline',
  'result',
  'startedAt',
  'tasks',
]);

export function isLiminaCheckTaskDaemonSummary(
  value: unknown,
): value is LiminaCheckTaskDaemonSummary {
  if (!isRecord(value)) return false;
  const cached = value.cachedRules;
  const total = value.totalRules;
  return (
    hasOnlyKeys(value, TASK_DAEMON_KEYS) &&
    isNonNegativeInteger(value.calls) &&
    isNonNegativeInteger(value.bytes) &&
    isFiniteNonNegativeNumber(value.ipcDurationMs) &&
    isFiniteNonNegativeNumber(value.codecDurationMs) &&
    isFiniteNonNegativeNumber(value.workDurationMs) &&
    isOptionalNonNegativeInteger(cached) &&
    isOptionalNonNegativeInteger(total) &&
    (!isNonNegativeInteger(cached) ||
      !isNonNegativeInteger(total) ||
      cached <= total)
  );
}

export function isLiminaCheckRunDaemonSummary(
  value: unknown,
): value is LiminaCheckRunDaemonSummary {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, RUN_DAEMON_KEYS) &&
    typeof value.spawned === 'boolean' &&
    (value.spawned || value.spawnDurationMs === undefined) &&
    isOptionalFiniteNonNegativeNumber(value.spawnDurationMs) &&
    isLiminaCheckDaemonAnalysisMode(value.analysisMode) &&
    isFiniteNonNegativeNumber(value.connectDurationMs) &&
    isFiniteNonNegativeNumber(value.queueDurationMs) &&
    isFiniteNonNegativeNumber(value.bindDurationMs) &&
    isFiniteNonNegativeNumber(value.analysisDurationMs) &&
    isOptionalFiniteNonNegativeNumber(value.consumerPrepareDurationMs) &&
    isNonNegativeInteger(value.ipcCalls) &&
    isNonNegativeInteger(value.ipcBytes) &&
    isFiniteNonNegativeNumber(value.ipcDurationMs) &&
    isFiniteNonNegativeNumber(value.ipcCodecDurationMs) &&
    isFiniteNonNegativeNumber(value.workDurationMs) &&
    isOptionalNonNegativeInteger(value.changedFiles) &&
    isOptionalNonNegativeInteger(value.rebuiltProjects) &&
    isOptionalNonNegativeInteger(value.reusedProjects) &&
    isOptionalNonNegativeInteger(value.totalProjects)
  );
}

export function isLiminaCheckRunBlockedBy(
  value: unknown,
): value is LiminaCheckRunBlockedBy {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, BLOCKED_BY_KEYS) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.label)
  );
}

function hasValidCheckItemStatistics(value: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(value.name) &&
    isLiminaCheckRunCheckItemStatus(value.status) &&
    isOptionalFiniteNonNegativeNumber(value.checksPassed) &&
    isOptionalFiniteNonNegativeNumber(value.checksTotal) &&
    isOptionalFiniteNonNegativeNumber(value.durationMs) &&
    isOptionalFiniteNonNegativeNumber(value.issues) &&
    isOptionalLiminaCheckItemUnit(value.unit)
  );
}

function isCheckerTargetBlocker(value: unknown): value is {
  id: string;
  name: string;
} {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, CHECKER_TARGET_BLOCKER_KEYS) &&
    isNonEmptyString(value.name) &&
    typeof value.id === 'string' &&
    CHECKER_TARGET_ID_PATTERN.test(value.id)
  );
}

function hasBlockedTargetEntries(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  for (const entry of value) {
    if (!isCheckerTargetBlocker(entry)) return false;
  }
  return true;
}

function hasValidCheckerTargetBlockers(
  value: Record<string, unknown>,
): boolean {
  return value.status === 'blocked'
    ? hasBlockedTargetEntries(value.blockedBy)
    : value.blockedBy === undefined;
}

function isValidationCheckItem(value: Record<string, unknown>): boolean {
  return (
    value.itemKind === 'check' && hasOnlyKeys(value, CHECK_ITEM_STATISTIC_KEYS)
  );
}

function hasCheckerTargetId(value: Record<string, unknown>): boolean {
  return (
    typeof value.id === 'string' && CHECKER_TARGET_ID_PATTERN.test(value.id)
  );
}

function isCheckerTargetCheckItem(
  value: Record<string, unknown>,
): value is Record<string, unknown> & CheckerTargetCheckItemSnapshot {
  return (
    value.itemKind === 'checker-target' &&
    hasOnlyKeys(value, CHECKER_TARGET_CHECK_ITEM_KEYS) &&
    isOptionalFiniteNonNegativeNumber(value.commandDurationMs) &&
    hasCheckerTargetId(value) &&
    hasValidCheckerTargetBlockers(value)
  );
}

function isExecutionPhaseItem(value: Record<string, unknown>): boolean {
  return (
    value.itemKind === 'phase' &&
    hasOnlyKeys(value, PHASE_ITEM_KEYS) &&
    isNonEmptyString(value.name) &&
    isLiminaCheckRunPhaseStatus(value.status) &&
    isOptionalFiniteNonNegativeNumber(value.durationMs)
  );
}

function isSupportedCheckItem(value: Record<string, unknown>): boolean {
  return isValidationCheckItem(value) || isCheckerTargetCheckItem(value);
}

export function isLiminaCheckRunCheckItemSummary(
  value: unknown,
): value is LiminaCheckRunCheckItemSummary {
  return (
    isRecord(value) &&
    (isExecutionPhaseItem(value) ||
      (hasValidCheckItemStatistics(value) && isSupportedCheckItem(value)))
  );
}

function hasKnownTask(value: Record<string, unknown>): boolean {
  return (
    typeof value.issueTask === 'string' && isKnownIssueTask(value.issueTask)
  );
}

function hasValidTaskIdentity(value: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.label) &&
    hasKnownTask(value) &&
    isLiminaCheckRunTaskKind(value.kind) &&
    isLiminaCheckRunTaskStatus(value.state)
  );
}

function hasValidTaskGeneration(value: Record<string, unknown>): boolean {
  return isIntegerNumber(value.generation) && value.generation >= 0;
}

function hasValidTaskTiming(value: Record<string, unknown>): boolean {
  return (
    isOptionalString(value.startedAt) &&
    isOptionalString(value.completedAt) &&
    isOptionalString(value.reason)
  );
}

function hasValidTaskStatistics(value: Record<string, unknown>): boolean {
  return (
    isOptionalFiniteNonNegativeNumber(value.checksPassed) &&
    isOptionalFiniteNonNegativeNumber(value.checksTotal) &&
    isOptionalFiniteNonNegativeNumber(value.durationMs)
  );
}

export function isLiminaCheckRunTaskSummary(
  value: unknown,
): value is LiminaCheckRunTaskSummary {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, TASK_KEYS) &&
    hasValidTaskIdentity(value) &&
    hasValidTaskGeneration(value) &&
    hasValidTaskTiming(value) &&
    hasValidTaskStatistics(value) &&
    isOptionalArray(value.checkItems, isLiminaCheckRunCheckItemSummary) &&
    isOptionalRecord(value.blockedBy, isLiminaCheckRunBlockedBy) &&
    isOptionalRecord(value.daemon, isLiminaCheckTaskDaemonSummary)
  );
}

function hasValidRunIdentity(value: Record<string, unknown>): boolean {
  return (
    typeof value.command === 'string' &&
    typeof value.createdAt === 'string' &&
    isLiminaCheckRunResult(value.result)
  );
}

function hasValidRunTiming(value: Record<string, unknown>): boolean {
  return (
    isOptionalString(value.startedAt) &&
    isOptionalString(value.completedAt) &&
    isOptionalFiniteNonNegativeNumber(value.durationMs) &&
    isOptionalFiniteNonNegativeNumber(value.cachePublishDurationMs)
  );
}

function hasValidRunMetadata(value: Record<string, unknown>): boolean {
  return isOptionalString(value.configPath) && isOptionalString(value.pipeline);
}

function hasValidRunTasks(value: Record<string, unknown>): boolean {
  if (!Array.isArray(value.tasks)) return false;
  for (const task of value.tasks) {
    if (!isLiminaCheckRunTaskSummary(task)) return false;
  }
  return true;
}

export function isLiminaCheckRunSummary(
  value: unknown,
): value is LiminaCheckRunSummary {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, RUN_KEYS) &&
    hasValidRunIdentity(value) &&
    hasValidRunTasks(value) &&
    hasValidRunTiming(value) &&
    hasValidRunMetadata(value) &&
    isOptionalRecord(value.blockedBy, isLiminaCheckRunBlockedBy) &&
    isOptionalRecord(value.daemon, isLiminaCheckRunDaemonSummary)
  );
}
