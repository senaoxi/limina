import type { ResolvedLiminaConfig } from '#config/runner';
import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import type { CommandPipelineStep } from './command-cache';
import {
  type CommandExecutionContext,
  createCommandExecutionContext,
  createCommandResult,
  markCommandError,
  markCommandOutcome,
  normalizeProcessError,
} from './command-context';
import { runInteractiveCommand } from './command-interactive';
import type {
  BuiltinTaskResult,
  CommandProcessDependencies,
  RunPipelineOptions,
} from './types';

function getSpawnSync(
  context: CommandExecutionContext,
): NonNullable<CommandProcessDependencies['spawnSync']> {
  return (
    context.options.commandProcess?.spawnSync ??
    ((
      command: string,
      arguments_: readonly string[],
      options: SpawnSyncOptions,
    ) => spawnSync(command, [...arguments_], options))
  );
}

function throwProcessError(
  context: CommandExecutionContext,
  error: unknown,
): never {
  const normalized = normalizeProcessError(error);
  markCommandError(context, normalized);
  throw normalized;
}

function runSynchronousCommand(
  context: CommandExecutionContext,
): BuiltinTaskResult {
  const timeoutMs = context.options.commandProcess?.timeoutMs;
  let result: ReturnType<NonNullable<CommandProcessDependencies['spawnSync']>>;
  try {
    result = getSpawnSync(context)(
      context.step.command,
      context.step.args ?? [],
      {
        ...context.commandOptions,
        stdio: 'inherit',
        ...(timeoutMs !== undefined && { timeout: timeoutMs }),
      },
    );
  } catch (error) {
    return throwProcessError(context, error);
  }
  if (result.error !== undefined) {
    return throwProcessError(context, result.error);
  }
  const exitCode = result.status ?? 1;
  const isPassed = exitCode === 0;
  markCommandOutcome(context, isPassed, exitCode);
  return createCommandResult(context, isPassed, exitCode);
}

export async function runCommandStep(
  config: ResolvedLiminaConfig,
  step: CommandPipelineStep,
  options: RunPipelineOptions = {},
): Promise<BuiltinTaskResult> {
  const context = createCommandExecutionContext({
    config,
    pipelineOptions: options,
    step,
  });
  return options.flow?.interactive === true
    ? runInteractiveCommand(context)
    : runSynchronousCommand(context);
}
