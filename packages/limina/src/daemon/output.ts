import { AsyncLocalStorage } from 'node:async_hooks';
import type { Socket } from 'node:net';
import type { FlowRendererProcessMessage } from '../flow/render-model';
import type { FlowRenderer } from '../flow/reporter/types';
import { send } from './protocol';

export function createClientRenderer(
  socket: Socket,
  signal: AbortSignal,
): FlowRenderer {
  let isClosed = false;
  function forward(message: FlowRendererProcessMessage): void {
    if (isClosed || signal.aborted || !socket.writable) return;
    send(socket, { kind: 'flow', message });
  }
  return {
    get active() {
      return !isClosed;
    },
    ready: Promise.resolve(true),
    sendSnapshot: (snapshot) => forward({ type: 'snapshot', snapshot }),
    writeOutput: (output) => forward({ type: 'output', output }),
    resume: (snapshot) => forward({ type: 'resume', snapshot }),
    suspend() {
      forward({ type: 'suspend' });
      return Promise.resolve(true);
    },
    close(snapshot) {
      forward({ type: 'close', snapshot });
      isClosed = true;
      return Promise.resolve(true);
    },
  };
}

const channels = new AsyncLocalStorage<Socket>();
// Installed once only in the private server. Keep late async writes attached
// to the originating connection, including after the next request starts.
export function installOutputChannels(): void {
  for (const target of ['stdout', 'stderr'] as const) {
    const stream = process[target];
    stream.write = function (
      chunk: string | Uint8Array,
      encoding?: BufferEncoding | (() => void),
      done?: () => void,
    ) {
      const socket = channels.getStore();
      if (socket?.writable) {
        const bytes =
          typeof chunk === 'string'
            ? Buffer.from(
                chunk,
                typeof encoding === 'string' ? encoding : 'utf8',
              )
            : Buffer.from(chunk);
        for (let index = 0; index < bytes.length; index += 65_536)
          send(socket, {
            kind: 'stream',
            target,
            data: bytes.subarray(index, index + 65_536).toString('base64'),
          });
      }
      const callback = typeof encoding === 'function' ? encoding : done;
      if (callback) queueMicrotask(callback);
      return true;
    } as typeof stream.write;
  }
}

export function withOutput<T>(socket: Socket, run: () => T): T {
  return channels.run(socket, run);
}
