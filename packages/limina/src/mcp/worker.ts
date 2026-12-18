import { realpathSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { loadCliConfig } from '../cli/command-runtime';
import { isDaemonEnabled } from '../cli/daemon-policy';
import { executeGovernance } from '../cli/governance';
import type { GovernanceCommand } from '../cli/invocation';
import { dispatch } from '../daemon/client';

const { command, root, configPath } = workerData as {
  command: GovernanceCommand;
  root: string;
  configPath: string;
};
const controller = new AbortController();
parentPort!.once('message', () => controller.abort());
const start = performance.now();
const config = await loadCliConfig(command.flags, command.name);
if (
  realpathSync(config.rootDir) !== root ||
  realpathSync(config.configPath) !== configPath
)
  throw new Error('MCP workspace changed. Restart limina mcp.');
const configUs = Math.round((performance.now() - start) * 1000);
const signal = controller.signal;
signal.throwIfAborted();
const result = isDaemonEnabled()
  ? await dispatch({ command, config, configUs, signal, structured: true })
  : await executeGovernance(command, config, signal, true);
parentPort!.postMessage(result);
