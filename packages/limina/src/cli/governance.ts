import type { ResolvedLiminaConfig } from '#config/runner';
import { withRequestSignal } from '#utils/request-signal';
import type { FlowRenderer } from '../flow/reporter/types';
import {
  loadConfiguredCheck,
  runBuildAction,
  runCheckerAction,
  runGraphAction,
  runProofAction,
  runSourceAction,
} from './governance-actions';
import {
  type CommandResult,
  type GovernanceCommand,
  type PreinitializedCliFlow,
  withInvocation,
} from './invocation';
import { observeCliPhase } from './profiling';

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
      switch (command.name) {
        case 'check': {
          const runConfiguredCheck = await observeCliPhase(
            'cli.check-load',
            loadConfiguredCheck,
          );
          signal.throwIfAborted();
          await runConfiguredCheck({
            config,
            flags: command.flags,
            pipeline: command.pipeline,
          });
          break;
        }
        case 'build': {
          await runBuildAction(command.configPath, command.flags);
          break;
        }
        case 'checker': {
          await runCheckerAction(
            command.action,
            command.configPath,
            command.flags,
          );
          break;
        }
        case 'graph': {
          await runGraphAction(command.action, command.flags);
          break;
        }
        case 'source': {
          await runSourceAction(command.action, command.flags);
          break;
        }
        case 'proof': {
          await runProofAction(command.action, command.flags);
          break;
        }
      }
      signal.throwIfAborted();
      return result;
    }),
  );
}
