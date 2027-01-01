import { realpathSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { loadCliConfig } from '../cli/command-runtime';
import { daemonPolicy } from '../cli/daemon-policy';
import { executeGovernance } from '../cli/governance';
import { enableCliCompileCache } from '../cli/load-actions';
import { dispatch } from '../daemon/client';
import type { McpWorkerRequest, McpWorkerResponse } from './protocol';

enableCliCompileCache();

const port = parentPort!;
port.once('message', async (request: McpWorkerRequest) => {
  if (request.kind !== 'run') return;
  const { command, root, configPath } = request;
  const controller = new AbortController();
  port.once('message', () => controller.abort());
  try {
    // Capture the caller's decision before executable config can change env.
    const { route } = daemonPolicy();
    const start = performance.now();
    const config = await loadCliConfig(command.flags, command.name);
    if (
      realpathSync(config.rootDir) !== root ||
      realpathSync(config.configPath) !== configPath
    ) {
      throw new Error('MCP workspace changed. Restart limina mcp.');
    }
    const configUs = Math.round((performance.now() - start) * 1000);
    const signal = controller.signal;
    signal.throwIfAborted();
    const result = route
      ? await dispatch({
          command,
          config,
          configUs,
          route,
          signal,
          structured: true,
        })
      : await executeGovernance(command, config, signal, true);
    port.postMessage({ kind: 'result', result } satisfies McpWorkerResponse);
  } catch (error) {
    port.postMessage({
      kind: 'error',
      message: error instanceof Error ? error.message : String(error),
    } satisfies McpWorkerResponse);
  }
});
port.postMessage({ kind: 'ready' } satisfies McpWorkerResponse);
