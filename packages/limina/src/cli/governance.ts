import type { ResolvedLiminaConfig } from '#config/runner';
import { withRequestSignal } from '#utils/request-signal';
import type { FlowRenderer } from '../flow/reporter/types';
import {
  type CommandResult,
  type GovernanceCommand,
  type PreinitializedCliFlow,
  withInvocation,
} from './invocation';
import { enableCliCompileCache } from './load-actions';
import { observeCliPhase } from './profiling';

// Standalone-only commands do not need to stay loaded for the session.
function loadGovernanceActions() {
  enableCliCompileCache();
  return import('./governance-actions');
}

export function executeGovernance(
  command: GovernanceCommand,
  config: ResolvedLiminaConfig,
  signal: AbortSignal,
  isStructured = false,
  flowRenderer?: FlowRenderer,
  preinitializedFlow?: PreinitializedCliFlow,
): Promise<CommandResult> {
  const result: CommandResult = { passed: true, issueCount: 0, issues: [] };
  const invocation = {
    config,
    result,
    structured: isStructured,
    flowRenderer,
    preinitializedFlow,
  };
  return withRequestSignal(signal, () =>
    withInvocation(invocation, async () => {
      signal.throwIfAborted();
      const actions =
        command.name === 'check'
          ? await observeCliPhase('cli.check-load', loadGovernanceActions)
          : await loadGovernanceActions();
      signal.throwIfAborted();
      switch (command.name) {
        case 'check': {
          await actions.runConfiguredCheck({
            config,
            flags: command.flags,
            pipeline: command.pipeline,
          });
          break;
        }
        case 'build': {
          await actions.runBuildAction(command.configPath, command.flags);
          break;
        }
        case 'checker': {
          await actions.runCheckerAction(
            command.action,
            command.configPath,
            command.flags,
          );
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
