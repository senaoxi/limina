import type { ResolvedLiminaConfig } from '#config/runner';
import { requestSignal } from '#utils/request-signal';
import { withPreflight } from '../preflight/resolve';
import type { RunProofCheckOptions } from '../proof/runner';
import {
  createProofCommandContext,
  handleProofCommandError,
  isExecuteProofCommand,
} from './proof-command';

export type { RunProofCheckOptions } from '../proof/runner';

export async function isRunProofCheck(
  config: ResolvedLiminaConfig,
  options: RunProofCheckOptions = {},
): Promise<boolean> {
  return withPreflight(config, options, undefined, async (preflight) => {
    const context = createProofCommandContext(config, {
      ...options,
      preflight,
    });
    try {
      return await isExecuteProofCommand(context);
    } catch (error) {
      requestSignal()?.throwIfAborted();
      return handleProofCommandError(context, error);
    }
  });
}
