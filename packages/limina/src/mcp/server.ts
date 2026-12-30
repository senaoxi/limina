import { assertConfigLoaderStartup } from '#config/loader-identity';
import { resolveExecutionConfigLocation } from '#config/loader-paths';
import { resolveGovernanceRoot } from '#utils/workspace-root';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { z } from 'zod';
import {
  readStandaloneIssueInvocation,
  toCheckIssueSnapshot,
} from '../check-reporting/snapshot';
import { queryLatestCheckAttempt } from '../check-reporting/snapshot/check-attempt-query';
import type { GovernanceCommand } from '../cli/invocation';
import { parseConfigLoader } from '../cli/parse';
import type { GlobalFlags } from '../cli/types';
import { resolveInternalProcessEntry } from '../execution/internal-process-entry';
import { McpWorkerPool } from './worker-pool';

function resolveMcpWorkerEntry() {
  return resolveInternalProcessEntry({
    moduleUrl: import.meta.url,
    sourceFileName: 'worker.ts',
    bundleFileName: 'mcp-worker.js',
    sourceLoader: 'direct',
  });
}

async function queryIssues(root: string, invocation?: string) {
  const query = invocation
    ? {
        state: 'invocation',
        snapshot: toCheckIssueSnapshot(
          await readStandaloneIssueInvocation(root, invocation),
        ),
      }
    : await queryLatestCheckAttempt(root);
  const snapshot = query.snapshot;
  return {
    status: query.state,
    invocationId: invocation,
    summary: snapshot?.run,
    issueCount: snapshot?.issues.length ?? 0,
    issues: snapshot?.issues.slice(0, 50) ?? [],
    ...('message' in query && { message: query.message }),
  };
}

function response(value: Record<string, unknown>, isError = false) {
  return {
    structuredContent: value,
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    isError,
  };
}
async function answer(
  operation: () => Promise<Record<string, unknown>>,
  signal?: AbortSignal,
) {
  try {
    return response(await operation());
  } catch (error) {
    return response(
      {
        status: signal?.aborted ? 'cancelled' : 'error',
        message: error instanceof Error ? error.message : String(error),
      },
      true,
    );
  }
}

export async function serveMcp(flags: GlobalFlags): Promise<void> {
  try {
    import.meta.resolve('@modelcontextprotocol/server');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND')
      throw error;
    throw new Error(
      'Install @modelcontextprotocol/server@^2.5.0 in this workspace to use limina mcp.',
      { cause: error },
    );
  }
  assertConfigLoaderStartup(parseConfigLoader(flags.configLoader) ?? 'native');
  const { McpServer } = await import('@modelcontextprotocol/server');
  const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
  const { configPath } = resolveExecutionConfigLocation({
    configPath: flags.config,
  });
  const root = realpathSync(resolveGovernanceRoot(configPath).rootDir);
  const globals = {
    config: configPath,
    configLoader: flags.configLoader,
    mode: flags.mode,
  };
  const binding = {
    root,
    configPath: realpathSync(configPath),
    flags: globals,
  };
  const version = createRequire(import.meta.url)('limina/package.json').version;
  const connection = new AbortController();
  const abortConnection = () => connection.abort();
  process.stdin.once('end', abortConnection);
  process.stdin.once('close', abortConnection);
  const workerEntry = resolveMcpWorkerEntry();
  const workerPool = workerEntry
    ? new McpWorkerPool(workerEntry, connection.signal)
    : undefined;
  workerPool?.warmStandby();
  serveStdio(() => {
    const server = new McpServer(
      { name: 'limina', version },
      { capabilities: { tools: {} } },
    );
    const execute = (command: GovernanceCommand, request: AbortSignal) => {
      const signal = AbortSignal.any([request, connection.signal]);
      return answer(async () => {
        if (!workerPool)
          throw new Error('MCP configuration worker is unavailable.');
        const result = await workerPool.run(binding, command, signal);
        return {
          status: result.aborted
            ? 'aborted'
            : result.passed
              ? 'passed'
              : 'failed',
          ...result,
        };
      }, signal);
    };
    server.registerTool(
      'limina_check',
      {
        description:
          'Run all default checks and the selected Checker. Writes managed build artifacts and issue snapshots.',
        inputSchema: z.strictObject({ force: z.boolean().optional() }),
      },
      ({ force }, context) =>
        execute(
          { name: 'check', flags: { ...globals, force } },
          context.mcpReq.signal,
        ),
    );
    server.registerTool(
      'limina_graph_export',
      {
        description:
          'Return the dependency graph without writing an export file.',
        inputSchema: z.strictObject({
          view: z.enum(['all', 'artifact', 'source']).optional(),
        }),
      },
      ({ view }, context) =>
        execute(
          { name: 'graph', action: 'export', flags: { ...globals, view } },
          context.mcpReq.signal,
        ),
    );
    const actions = [
      {
        name: 'graph',
        action: 'check',
        description: 'Check project references. Records standalone failures.',
      },
      {
        name: 'graph',
        action: 'prepare',
        description:
          'Materialize managed project references and update analysis cache.',
      },
      {
        name: 'source',
        action: 'check',
        description:
          'Check source boundaries and write source issue snapshots.',
      },
      {
        name: 'proof',
        action: 'check',
        description: 'Check type coverage. Records standalone failures.',
      },
    ] as const;
    for (const action of actions) {
      server.registerTool(
        `limina_${action.name}_${action.action}`,
        {
          description: action.description,
          inputSchema: z.strictObject({}),
        },
        (_input, context) =>
          execute({ ...action, flags: globals }, context.mcpReq.signal),
      );
    }
    server.registerTool(
      'limina_issues',
      {
        description:
          'Read the latest check or a standalone failure by invocation ID. Does not run checks.',
        annotations: { readOnlyHint: true },
        inputSchema: z.strictObject({ invocation: z.uuid().optional() }),
      },
      ({ invocation }) => answer(() => queryIssues(root, invocation)),
    );
    return server;
  });
}
