import { createHash } from 'node:crypto';
import type { ExecutionAdmissionRejection } from './admission/types';

import type { CheckerDependencyRequirement } from '#checkers';
import type { CheckerExecutionKind } from '#config/runner';

declare const checkerTargetIdBrand: unique symbol;
export type CheckerTargetId = string & {
  readonly [checkerTargetIdBrand]: 'CheckerTargetId';
};

export function checkerTargetId(value: string): CheckerTargetId {
  if (!/^checker-target:[a-f0-9]{64}$/u.test(value)) {
    throw new Error(`Invalid checker target id: ${value}.`);
  }

  return value as CheckerTargetId;
}

export function createCheckerTargetId(
  identity: readonly string[],
): CheckerTargetId {
  return checkerTargetId(
    `checker-target:${createHash('sha256').update(identity.join('\0')).digest('hex')}`,
  );
}

export interface TypecheckTarget {
  args: string[];
  checkerFamily?: 'astro' | 'svelte';
  checkerName?: string;
  command: string;
  configPath: string;
  cwd: string;
  dependencyRequirements?: readonly CheckerDependencyRequirement[];
  dependencyRootDir?: string;
  executionRootDir?: string;
  executionKind?: CheckerExecutionKind;
  id: CheckerTargetId;
  label?: string;
  sourceConfigPath?: string;
  workspaceRootDir?: string;
}

export interface TypecheckTargetResult {
  sourceConfigPath?: string;
  blockedBy?: readonly CheckerTargetId[];
  checkerName?: string;
  configPath: string;
  commandDurationMs?: number;
  durationMs: number;
  error?: Error;
  id: CheckerTargetId;
  status: number;
}

export type TypecheckRunnerResult = Omit<
  TypecheckTargetResult,
  'durationMs' | 'id'
> &
  Partial<Pick<TypecheckTargetResult, 'durationMs' | 'id'>>;

export type CheckerTargetOutcome =
  | ExecutionAdmissionRejection
  | {
      commandDurationMs?: number;
      durationMs: number;
      id: CheckerTargetId;
      status: 'passed';
    }
  | {
      commandDurationMs?: number;
      durationMs: number;
      error?: Error;
      exitCode: number;
      id: CheckerTargetId;
      status: 'failed';
    }
  | {
      blockedBy: readonly CheckerTargetId[];
      id: CheckerTargetId;
      status: 'blocked';
    };

export type TypecheckRunner = (
  target: TypecheckTarget,
  options?: {
    beforeDispatch?: (pid: number) => void;
    signal?: AbortSignal;
    onWatchReady?: () => void;
  },
) => Promise<TypecheckRunnerResult> | TypecheckRunnerResult;

function assertMatchingTargetIdentity(
  target: TypecheckTarget,
  result: TypecheckTargetResult,
): void {
  if (result.id !== target.id) {
    throw new Error(
      `Checker target result identity mismatch for ${target.id}.`,
    );
  }
}

function createCompletedOutcome(
  result: TypecheckTargetResult,
): CheckerTargetOutcome {
  const durationMs = result.durationMs;
  const command =
    result.commandDurationMs === undefined
      ? {}
      : { commandDurationMs: result.commandDurationMs };

  return result.status === 0
    ? { ...command, durationMs, id: result.id, status: 'passed' }
    : {
        ...command,
        durationMs,
        ...(result.error !== undefined && { error: result.error }),
        exitCode: result.status,
        id: result.id,
        status: 'failed',
      };
}

export function toCheckerTargetOutcome(
  target: TypecheckTarget,
  result: TypecheckTargetResult,
): CheckerTargetOutcome {
  assertMatchingTargetIdentity(target, result);

  return result.blockedBy === undefined
    ? createCompletedOutcome(result)
    : { blockedBy: result.blockedBy, id: result.id, status: 'blocked' };
}

export type BuildTargetCompletion =
  | TypecheckTargetResult
  | ExecutionAdmissionRejection
  | Extract<CheckerTargetOutcome, { status: 'blocked' }>;
