import {
  assertIssueTaskMatchesCode,
  assertWritableLiminaCheckIssueCode,
  getLiminaCheckIssueRuleMetadata,
  isReadableLiminaCheckIssueCode,
} from '../codes';
import { isLiminaCheckRunSummary } from './run-validation';
import type {
  CanonicalLiminaCheckIssue,
  CheckIssueSnapshot,
  LiminaCheckIssue,
  LiminaCheckIssueEvidence,
  LiminaCheckIssueExternal,
  LiminaCheckIssueLocation,
  SourceIssueSnapshot,
  SourceIssueSnapshotIssue,
} from './types';
import {
  CHECK_ISSUE_SNAPSHOT_VERSION,
  SOURCE_ISSUE_SNAPSHOT_VERSION,
} from './types';
import {
  isCheckIssueSnapshotStatus,
  isKnownIssueTask,
  isLiminaCheckIssueSeverity,
  isOptionalArray,
  isOptionalString,
  isOptionalStringArray,
  isRecord,
  isSourceIssueSnapshotStatus,
} from './validation-shared';

function isOptionalNumber(value: unknown): boolean {
  return value === undefined || typeof value === 'number';
}

function isOptionalSeverity(value: unknown): boolean {
  return value === undefined || isLiminaCheckIssueSeverity(value);
}

function isOptionalExternal(value: unknown): boolean {
  return value === undefined || isLiminaCheckIssueExternal(value);
}

function isLiminaCheckIssueLocation(
  value: unknown,
): value is LiminaCheckIssueLocation {
  return (
    isRecord(value) &&
    isOptionalString(value.label) &&
    isOptionalString(value.filePath) &&
    isOptionalString(value.packageManifestPath) &&
    isOptionalString(value.scope) &&
    isOptionalNumber(value.line) &&
    isOptionalNumber(value.column)
  );
}

function isLiminaCheckIssueEvidence(
  value: unknown,
): value is LiminaCheckIssueEvidence {
  return (
    isRecord(value) &&
    isOptionalString(value.label) &&
    isOptionalString(value.value) &&
    isOptionalStringArray(value.lines)
  );
}

function isLiminaCheckIssueExternal(
  value: unknown,
): value is LiminaCheckIssueExternal {
  return (
    isRecord(value) &&
    isOptionalString(value.tool) &&
    isOptionalString(value.code) &&
    isOptionalString(value.message) &&
    isOptionalString(value.url)
  );
}

function isSourceIssueSnapshotIssue(
  value: unknown,
): value is SourceIssueSnapshotIssue {
  return (
    isRecord(value) &&
    typeof value.code === 'string' &&
    isOptionalString(value.ownerName) &&
    isOptionalString(value.filePath)
  );
}

function hasSourceSnapshotIssues(value: Record<string, unknown>): boolean {
  if (!Array.isArray(value.issues)) return false;
  for (const issue of value.issues) {
    if (!isSourceIssueSnapshotIssue(issue)) return false;
  }
  return true;
}

export function isSourceIssueSnapshot(
  value: unknown,
): value is SourceIssueSnapshot {
  return (
    isRecord(value) &&
    value.version === SOURCE_ISSUE_SNAPSHOT_VERSION &&
    typeof value.command === 'string' &&
    typeof value.createdAt === 'string' &&
    isSourceIssueSnapshotStatus(value.status) &&
    hasSourceSnapshotIssues(value)
  );
}

function hasLiminaCheckIssueBaseFields(
  value: Record<string, unknown>,
): boolean {
  const task = value.task;
  const code = value.code;
  return (
    typeof task === 'string' &&
    typeof code === 'string' &&
    typeof value.title === 'string' &&
    typeof value.reason === 'string' &&
    isKnownIssueTask(task) &&
    isReadableLiminaCheckIssueCode(code) &&
    getLiminaCheckIssueRuleMetadata(code).task === task
  );
}

function hasLiminaCheckIssueStructuredFields(
  value: Record<string, unknown>,
): boolean {
  return (
    isOptionalString(value.id) &&
    isOptionalString(value.domain) &&
    isOptionalString(value.detector) &&
    isOptionalString(value.summary) &&
    isOptionalSeverity(value.severity) &&
    isOptionalStringArray(value.fixSteps) &&
    isOptionalStringArray(value.verifyCommands) &&
    isOptionalArray(value.locations, isLiminaCheckIssueLocation) &&
    isOptionalArray(value.evidence, isLiminaCheckIssueEvidence) &&
    isOptionalExternal(value.external)
  );
}

function hasLiminaCheckIssuePresentationFields(
  value: Record<string, unknown>,
): boolean {
  return (
    isOptionalStringArray(value.detailLines) &&
    isOptionalString(value.fix) &&
    isOptionalString(value.packageManifestPath) &&
    isOptionalString(value.packageName) &&
    isOptionalString(value.filePath) &&
    isOptionalString(value.scope) &&
    isOptionalString(value.checkerName) &&
    isOptionalString(value.tool)
  );
}

export function isLiminaCheckIssue(value: unknown): value is LiminaCheckIssue {
  return (
    isRecord(value) &&
    hasLiminaCheckIssueBaseFields(value) &&
    hasLiminaCheckIssueStructuredFields(value) &&
    hasLiminaCheckIssuePresentationFields(value)
  );
}

export function assertWritableLiminaCheckIssue(
  issue: LiminaCheckIssue,
): asserts issue is CanonicalLiminaCheckIssue {
  assertWritableLiminaCheckIssueCode(issue.code);
  assertIssueTaskMatchesCode(issue.code, issue.task);
}

function hasCheckSnapshotIssues(value: Record<string, unknown>): boolean {
  if (!Array.isArray(value.issues)) return false;
  for (const issue of value.issues) {
    if (!isLiminaCheckIssue(issue)) return false;
  }
  return true;
}

function hasOptionalRun(value: Record<string, unknown>): boolean {
  return value.run === undefined || isLiminaCheckRunSummary(value.run);
}

export function isCurrentCheckIssueSnapshotStructure(
  value: unknown,
): value is CheckIssueSnapshot {
  return (
    isRecord(value) &&
    value.version === CHECK_ISSUE_SNAPSHOT_VERSION &&
    typeof value.command === 'string' &&
    typeof value.createdAt === 'string' &&
    isCheckIssueSnapshotStatus(value.status) &&
    hasCheckSnapshotIssues(value) &&
    hasOptionalRun(value)
  );
}

function getSnapshotCommand(snapshot: CheckIssueSnapshot): string {
  return snapshot.run === undefined ? snapshot.command : snapshot.run.command;
}

export function isCheckInventoryOwner(snapshot: CheckIssueSnapshot): boolean {
  return (
    snapshot.status === 'not-run' ||
    /^limina check(?:\s|$)/u.test(getSnapshotCommand(snapshot))
  );
}
