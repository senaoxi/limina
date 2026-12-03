import type { ResolvedLiminaConfig } from '#config/runner';
import { withPreflight } from '../preflight/resolve';
import type { RunProofCheckOptions } from '../proof/runner';
import {
  createProofCommandContext,
  isExecuteProofCommand,
} from './proof-command';
import { handleProofCommandError } from './proof-command-error';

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
      return handleProofCommandError(context, error);
    }
  });
}
