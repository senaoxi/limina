import { effectiveConfigVersion } from '#config/analysis-version';
import { assertConfigLoaderStartup } from '#config/loader-identity';
import { resolveExecutionConfigLocation } from '#config/loader-paths';
import type { ResolvedLiminaConfig } from '#config/runner';
import { resolveGovernanceRoot } from '#utils/workspace-root';
import { loadCliConfig } from '../cli/command-runtime';
import type { GovernanceCommand } from '../cli/invocation';
import { loadCliActions } from '../cli/load-actions';
import { observeCliPhase } from '../cli/profiling';
import type { GlobalFlags } from '../cli/types';
import { locateCheckIssueWorkspace } from '../cli/workspace-locator';
import { dispatch, manage } from './client';

export async function runDaemonAction(
  action: string,
  flags: GlobalFlags & { json?: boolean },
): Promise<void> {
  if (action === 'status' || action === 'stop') {
    const { rootDir } = locateCheckIssueWorkspace({ configPath: flags.config });
    return manage(rootDir, action, flags.json === true);
  }
  assertConfigLoaderStartup('native');
  const { configPath } = resolveExecutionConfigLocation({
    configPath: flags.config,
  });
  return manage(
    resolveGovernanceRoot(configPath).rootDir,
    action,
    flags.json === true,
  );
}

function canPrepareBuildPipelineInDaemon(
  config: ResolvedLiminaConfig,
  pipeline: string,
): boolean {
  if (effectiveConfigVersion(config) === undefined) return false;
  const { pipelines } = config;
  if (!pipelines || !Object.hasOwn(pipelines, pipeline)) return false;
  const steps = pipelines[pipeline];
  return (
    Array.isArray(steps) && steps.length === 1 && steps[0] === 'checker:build'
  );
}

export async function runDaemonCommand(
  command: GovernanceCommand,
): Promise<void> {
  const began = performance.now();
  const configCommand =
    command.name === 'checker'
      ? command.configPath === undefined
        ? 'check'
        : 'build'
      : command.name;
  const config = await loadCliConfig(command.flags, configCommand);
  if (
    command.name === 'check' &&
    command.pipeline !== undefined &&
    !canPrepareBuildPipelineInDaemon(config, command.pipeline)
  ) {
    const { runConfiguredCheck } = await observeCliPhase(
      'cli.check-load',
      loadCliActions,
    );
    await runConfiguredCheck({
      config,
      flags: command.flags,
      pipeline: command.pipeline,
    });
    return;
  }
  const configUs = Math.round((performance.now() - began) * 1000);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const result = await dispatch({
      command,
      config,
      configUs,
      signal: controller.signal,
      structured: false,
    });
    if (!result.passed) process.exitCode = 1;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
