import type { CommandResult, GovernanceCommand } from '../cli/invocation';

export interface McpWorkerBinding {
  root: string;
  configPath: string;
}

export type McpWorkerRequest =
  | ({ kind: 'run'; command: GovernanceCommand } & McpWorkerBinding)
  | { kind: 'cancel' };

export type McpWorkerResponse =
  | { kind: 'ready' }
  | { kind: 'result'; result: CommandResult }
  | { kind: 'error'; message: string };
