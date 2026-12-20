import type { ResolvedLiminaConfig } from '#config/runner';
import { requestSignal } from '#utils/request-signal';
import type { DependencyGraphDocument } from '../dependency-graph/runner';
import {
  type RunGraphCheckOptions,
  runGraphExportImpl,
  type RunGraphExportOptions,
  type RunGraphPrepareOptions,
} from '../graph-check/runner';
import { withPreflight } from '../preflight/resolve';
import {
  createGraphCheckCommandContext,
  isExecuteGraphCheckCommand,
  isHandleGraphCheckCommandError,
} from './graph-check-command';
import {
  createGraphPrepareCommandContext,
  handleGraphPrepareCommandError,
  isExecuteGraphPrepareCommand,
} from './graph-prepare-command';

export type {
  RunGraphCheckOptions,
  RunGraphExportOptions,
  RunGraphPrepareOptions,
} from '../graph-check/runner';

export async function isRunGraphPrepare(
  config: ResolvedLiminaConfig,
  options: RunGraphPrepareOptions = {},
): Promise<boolean> {
  return withPreflight(config, options, undefined, async (preflight) => {
    const context = createGraphPrepareCommandContext(config, {
      ...options,
      preflight,
    });
    try {
      return await isExecuteGraphPrepareCommand(context);
    } catch (error) {
      requestSignal()?.throwIfAborted();
      return handleGraphPrepareCommandError(context, error);
    }
  });
}

export async function isRunGraphCheck(
  config: ResolvedLiminaConfig,
  options: RunGraphCheckOptions = {},
): Promise<boolean> {
  return withPreflight(config, options, 'graph:check', async (preflight) => {
    const context = createGraphCheckCommandContext(config, {
      ...options,
      preflight,
    });
    try {
      return await isExecuteGraphCheckCommand(context);
    } catch (error) {
      requestSignal()?.throwIfAborted();
      return isHandleGraphCheckCommandError(context, error);
    }
  });
}

export async function runGraphExport(
  config: ResolvedLiminaConfig,
  options: RunGraphExportOptions = {},
): Promise<DependencyGraphDocument> {
  return runGraphExportImpl(config, options);
}
