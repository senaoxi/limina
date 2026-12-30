import type { CommandResult, GovernanceCommand } from '../cli/invocation';

export type McpWorkerRequest =
  | {
      kind: 'run';
      id: number;
      command: GovernanceCommand;
      root: string;
      configPath: string;
    }
  | {
      kind: 'cancel';
      id: number;
    };

export type McpWorkerResponse =
  | { kind: 'ready' }
  | { kind: 'result'; id: number; result: CommandResult; reusable: boolean }
  | { kind: 'error'; id: number; message: string };
