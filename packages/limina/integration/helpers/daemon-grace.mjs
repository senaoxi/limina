// Drive just the startup deadline. Real sockets, the workspace lease, ordinary
// idle timeout and per-socket handshake timeouts still belong to the server.
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';

const graceMs = Number(process.argv[6]);
const ownerFile = process.argv[7];
const schedule = globalThis.setTimeout;
const cancel = globalThis.clearTimeout;
const clock = { arms: 0, connections: 0, pending: undefined };
const sockets = new globalThis.EventTarget();
const create = net.createServer;
net.createServer = (...parameters) => {
  const server = create(...parameters);
  server.on('connection', (socket) => {
    clock.connections++;
    sockets.dispatchEvent(new globalThis.Event('open'));
    socket.once('close', () => {
      clock.connections--;
      if (!clock.connections)
        sockets.dispatchEvent(new globalThis.Event('empty'));
    });
  });
  return server;
};
syncBuiltinESMExports();

mock.method(globalThis, 'setTimeout', (callback, delay, ...parameters) => {
  if (delay !== graceMs) return schedule(callback, delay, ...parameters);
  clock.arms++;
  clock.ownerPublished = existsSync(ownerFile);
  const timer = schedule(callback, 2_147_483_647, ...parameters);
  clock.pending = { timer, callback };
  return timer;
});
mock.method(globalThis, 'clearTimeout', (timer) => {
  if (timer === clock.pending?.timer) clock.pending = undefined;
  return cancel(timer);
});

const control = createInterface({ input: process.stdin });
control.on('line', async (action) => {
  if (action === 'open' && !clock.connections) await once(sockets, 'open');
  if (action === 'empty' && clock.connections) await once(sockets, 'empty');
  const { arms, connections, pending } = clock;
  if (action === 'expire' && pending) {
    globalThis.clearTimeout(pending.timer);
    pending.callback();
  }
  process.stdout.write(
    `${JSON.stringify({ arms, connections, armed: Boolean(pending), ownerPublished: clock.ownerPublished })}\n`,
  );
});

await import(pathToFileURL(process.argv[5]).href);
process.stdin.unref();
