import type { ResolvedLiminaConfig } from '#config/runner';
import { withRequestSignal } from '#utils/request-signal';
import {
  type CommandResult,
  type GovernanceCommand,
  withInvocation,
} from './invocation';
import { loadCliActions } from './load-actions';
import { observeCliPhase } from './profiling';

export function executeGovernance(
  command: GovernanceCommand,
  config: ResolvedLiminaConfig,
  signal: AbortSignal,
  isStructured = false,
): Promise<CommandResult> {
  const result: CommandResult = { passed: true, issueCount: 0, issues: [] };
  return withRequestSignal(signal, () =>
    withInvocation({ config, result, structured: isStructured }, async () => {
      signal.throwIfAborted();
      const actions =
        command.name === 'check'
          ? await observeCliPhase('cli.check-load', loadCliActions)
          : await loadCliActions();
      signal.throwIfAborted();
      switch (command.name) {
        case 'check': {
          await actions.runConfiguredCheck({
            flags: command.flags,
            pipeline: undefined,
          });
          break;
        }
        case 'graph': {
          await actions.runGraphAction(command.action, command.flags);
          break;
        }
        case 'source': {
          await actions.runSourceAction(command.action, command.flags);
          break;
        }
        case 'proof': {
          await actions.runProofAction(command.action, command.flags);
          break;
        }
      }
      signal.throwIfAborted();
      return result;
    }),
  );
}
