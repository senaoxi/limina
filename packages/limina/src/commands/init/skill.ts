import type { SupportedPackageManager } from '#utils/workspace-root';
import { spawn } from 'node:child_process';
import { formatErrorMessage, InitLogger } from '../../logger';
import { promptOptionalAction } from './prompts';
import { formatCommand } from './shared';
import type { InitSkillInstallResult } from './types';
import { createSkillInstallCommand } from './workspace';

function createCommandExitError(
  code: number | null,
  signal: NodeJS.Signals | null,
): Error {
  return new Error(
    signal === null
      ? `Command exited with code ${code ?? 'unknown'}.`
      : `Command terminated by signal ${signal}.`,
  );
}

function runCommand(
  command: readonly [string, ...string[]],
  cwd: string,
): Promise<void> {
  const [bin, ...arguments_] = command;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, arguments_, { cwd, stdio: 'inherit' });
    const handleInterrupt = () => {
      child.kill('SIGINT');
    };
    const handleTerminate = () => {
      child.kill('SIGTERM');
    };
    const cleanupSignals = () => {
      process.off('SIGINT', handleInterrupt);
      process.off('SIGTERM', handleTerminate);
    };

    process.on('SIGINT', handleInterrupt);
    process.on('SIGTERM', handleTerminate);
    child.once('error', (error) => {
      cleanupSignals();
      reject(error);
    });
    child.once('close', (code, signal) => {
      cleanupSignals();
      if (code === 0) {
        resolve();
        return;
      }

      reject(createCommandExitError(code, signal));
    });
  });
}

function createSkippedResult(
  reason: string,
  commandText: string,
): InitSkillInstallResult {
  InitLogger.info(`skill install skipped; run ${commandText} to install it.`);
  return {
    flowStatus: 'skip',
    message: `limina skill (skipped: ${reason}; run ${commandText})`,
    status: 'skipped',
  };
}

function getPromptSkipReason(
  result: 'accepted' | 'rejected' | 'unavailable',
): string | null {
  if (result === 'accepted') {
    return null;
  }

  return result === 'unavailable' ? 'non-interactive' : 'declined';
}

async function resolveSkillInstallDecision(options: {
  commandText: string;
  yes: boolean | undefined;
}): Promise<InitSkillInstallResult | null> {
  if (options.yes === true) {
    return createSkippedResult('--yes', options.commandText);
  }

  const promptResult = await promptOptionalAction(
    'Install the Limina agent skill for this project?',
  );
  const skipReason = getPromptSkipReason(promptResult);
  return skipReason === null
    ? null
    : createSkippedResult(skipReason, options.commandText);
}

async function executeSkillInstall(options: {
  command: readonly [string, ...string[]];
  commandText: string;
  rootDirectory: string;
}): Promise<InitSkillInstallResult> {
  try {
    await runCommand(options.command, options.rootDirectory);
    InitLogger.success('limina skill installed.');
    return {
      flowStatus: 'pass',
      message: 'limina skill installed',
      status: 'installed',
    };
  } catch (error) {
    InitLogger.warn(
      [
        `limina skill install failed: ${formatErrorMessage(error)}`,
        `retry: ${options.commandText}`,
      ].join('\n'),
    );
    return {
      flowStatus: 'skip',
      message: `limina skill (skipped: install failed; retry: ${options.commandText})`,
      status: 'failed',
    };
  }
}

export async function installLiminaSkill(options: {
  packageManager?: SupportedPackageManager;
  rootDir: string;
  yes?: boolean;
}): Promise<InitSkillInstallResult> {
  const command = createSkillInstallCommand(options.packageManager);
  const commandText = formatCommand(command);
  const decision = await resolveSkillInstallDecision({
    commandText,
    yes: options.yes,
  });
  return (
    decision ??
    executeSkillInstall({
      command,
      commandText,
      rootDirectory: options.rootDir,
    })
  );
}
