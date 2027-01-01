import type { ResolvedLiminaConfig } from '#config/runner';
import { requestSignal } from '#utils/request-signal';
import { withPreflight } from '../preflight/resolve';
import type { RunSourceCheckOptions } from '../source-check/runner';
import {
  createSourceCommandContext,
  isExecuteSourceCommand,
  isHandleSourceCommandError,
} from './source-command';

export type { RunSourceCheckOptions } from '../source-check/runner';

export async function isRunSourceCheck(
  config: ResolvedLiminaConfig,
  options: RunSourceCheckOptions = {},
): Promise<boolean> {
  return withPreflight(config, options, 'source:check', async (preflight) => {
    const context = await createSourceCommandContext(config, {
      ...options,
      preflight,
    });
    try {
      return await isExecuteSourceCommand(context);
    } catch (error) {
      requestSignal()?.throwIfAborted();
      return isHandleSourceCommandError(context, error);
    }
  });
}
