import { assertConfigLoaderStartup } from '#config/loader-identity';
import { resolveExecutionConfigLocation } from '#config/loader-paths';
import { resolveGovernanceRoot } from '#utils/workspace-root';
import { loadCliConfig } from '../cli/command-runtime';
import type { GovernanceCommand } from '../cli/invocation';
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

export async function runDaemonCommand(
  command: GovernanceCommand,
): Promise<void> {
  const began = performance.now();
  const config = await loadCliConfig(command.flags, command.name);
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
