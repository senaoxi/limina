import type { Socket } from 'node:net';
import type { CommandResult, GovernanceCommand } from '../cli/invocation';
import type { FlowRendererProcessMessage } from '../flow/render-model';

export interface Request {
  id: string;
  command: GovernanceCommand;
  config: string;
  structured: boolean;
  interactive?: true;
  profile?: {
    configUs: number;
    connectionUs: number;
    startupUs: number;
    directory?: string;
    stderr: 'silent' | 'summary' | 'verbose';
  };
}
export type Control = 'status' | 'stop' | 'run';
export type Message =
  | {
      kind: 'hello';
      operation: Control;
      protocol: number;
      identity: string;
      root: string;
    }
  | { kind: 'ready' | 'incompatible' | 'stopped' }
  | { kind: 'execute'; request: Request }
  | { kind: 'flow'; message: FlowRendererProcessMessage }
  | { kind: 'stream'; target: 'stdout' | 'stderr'; data: string }
  | { kind: 'done'; id: string; result: CommandResult }
  | { kind: 'failed'; message: string }
  | { kind: 'status'; status: Record<string, unknown> };

export function send(socket: Socket, message: Message): void {
  socket.write(`${JSON.stringify(message)}\n`);
}

export async function* messages(socket: Socket): AsyncGenerator<Message> {
  socket.setEncoding('utf8');
  let pending = '';
  for await (const data of socket) {
    pending += data;
    let end = pending.indexOf('\n');
    while (end >= 0) {
      if (end > 64 * 1024 * 1024) throw new Error('Daemon message too large.');
      yield JSON.parse(pending.slice(0, end)) as Message;
      pending = pending.slice(end + 1);
      end = pending.indexOf('\n');
    }
    if (pending.length > 64 * 1024 * 1024)
      throw new Error('Daemon message too large.');
  }
}
