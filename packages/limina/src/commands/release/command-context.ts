import { toRelativePath } from '#utils/path';
import { createElapsedTimer } from 'logaria/helper';
import path from 'pathe';
import { clearCliScreen, ReleaseLogger } from '../../logger';
import type { PackageEntrySelectionPlan } from '../../package-check/runner';
import { type LiminaPreflightManager, resolvePreflight } from '../../preflight';
import {
  type CommandTaskHandle,
  createCommandFlowTask,
  isCommandReportDeferred,
  shouldClearCommandScreen,
} from '../command-shared';
import type { RunReleaseCheckOptions } from './types';

export type ReleaseCommandTask = CommandTaskHandle;

export interface ReleaseCommandContext {
  cwd: string;
  elapsed: ReturnType<typeof createElapsedTimer>;
  options: RunReleaseCheckOptions;
  preflight: LiminaPreflightManager;
  task: ReleaseCommandTask | undefined;
}

export function getSingleReleasePackageName(
  options: RunReleaseCheckOptions,
): string | undefined {
  return options.packageNames?.length === 1
    ? options.packageNames[0]
    : undefined;
}

export function createReleaseCommandContext(
  options: RunReleaseCheckOptions,
): ReleaseCommandContext {
  if (shouldClearCommandScreen(options)) {
    clearCliScreen();
  }

  if (!isCommandReportDeferred(options)) {
    ReleaseLogger.info('release check started');
  }
  return {
    cwd: path.resolve(options.cwd ?? process.cwd()),
    elapsed: createElapsedTimer(),
    options,
    preflight: resolvePreflight(options.config, options),
    task: createCommandFlowTask(options, 'release check'),
  };
}

export function logReleaseCheckPlan(options: {
  config: RunReleaseCheckOptions['config'];
  cwd: string;
  plan: PackageEntrySelectionPlan;
}): void {
  const entryLines = options.plan.entries.map((entry) =>
    [
      `    - ${entry.label}`,
      `      outDir: ${toRelativePath(options.config.rootDir, entry.outDir)}`,
    ].join('\n'),
  );
  ReleaseLogger.info(
    [
      'Release check plan:',
      `  config: ${toRelativePath(options.config.rootDir, options.config.configPath)}`,
      `  cwd: ${toRelativePath(options.config.rootDir, options.cwd)}`,
      `  selection: ${options.plan.selectionReason}`,
      '  entries:',
      ...entryLines,
    ].join('\n'),
  );
}
