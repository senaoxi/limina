import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { DaemonComputeClient } from '../daemon/compute-client';
import { ready } from '../daemon/connection';
import { endpoint, newToken, readOwner } from '../daemon/endpoint';
import { messages, send } from '../daemon/protocol';

const spawnChild = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (load) => ({
  ...(await load<typeof import('node:child_process')>()),
  spawn: spawnChild,
}));

afterEach(() => {
  spawnChild.mockReset();
  vi.useRealTimers();
});

function createAttempt() {
  const root = mkdtempSync(path.join(tmpdir(), 'limina-connection-'));
  const location = endpoint(root);
  const signal = new AbortController();
  const child = Object.assign(new ChildProcess(), {
    connected: true,
    disconnect: vi.fn(),
    kill: vi.fn(),
    unref: vi.fn(),
  });
  spawnChild.mockReturnValue(child);
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
  });
  const token = newToken();
  const listen = async () => {
    server.listen(location.address(token));
    await once(server, 'listening');
  };
  const publish = () => {
    writeFileSync(location.file, JSON.stringify({ pid: process.pid, token }), {
      flag: 'wx',
      mode: 0o600,
    });
    return readOwner(location);
  };
  const receive = async () => {
    const [socket] = (await once(server, 'connection')) as [Socket];
    const input = messages(socket);
    expect((await input.next()).value).toMatchObject({
      kind: 'hello',
      root: location.root,
      operation: 'compute',
    });
    return { input, socket };
  };
  onTestFinished(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(location.file, { force: true });
    rmSync(root, { recursive: true, force: true });
  });
  // Hold the clock while real socket I/O reaches each protocol boundary.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const attempt = {
    deadline: Date.now() + 1000,
    enforceDeadline: true,
    signal: signal.signal,
  };
  return {
    location,
    listen,
    publish,
    receive,
    child,
    attempt,
    controller: signal,
  };
}

it.each(['ready', 'contended'])(
  'charges %s, owner rediscovery and an incompatible retry to a single deadline',
  async (message) => {
    const { location, listen, publish, receive, child, attempt } =
      createAttempt();
    await listen();
    const first = receive();
    const pending = ready(location, attempt);
    const rejected = expect(pending).rejects.toMatchObject({
      stage: 'handshake',
      code: 'timeout',
    });
    expect(spawnChild).toHaveBeenCalledOnce();
    expect(spawnChild.mock.calls[0]![1].at(-1)).toBe(String(attempt.deadline));
    vi.advanceTimersByTime(400);
    const owner = publish();
    child.emit('message', message);
    const peer = await first;
    vi.advanceTimersByTime(350);
    const second = receive();
    send(peer.socket, { kind: 'incompatible' });
    const retry = await second;
    vi.advanceTimersByTime(249);
    expect(retry.socket.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    await rejected;
    expect((await retry.input.next()).done).toBe(true);
    expect(readOwner(location)).toEqual(owner);
    expect(child.disconnect).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    expect(spawnChild).toHaveBeenCalledOnce();
  },
);

it('does not spawn after a synchronous owner lookup used the remaining budget', async () => {
  const { location, attempt } = createAttempt();
  const delayed = {
    ...location,
    get file() {
      vi.setSystemTime(attempt.deadline + 1);
      return location.file;
    },
  };
  await expect(ready(delayed, attempt)).rejects.toMatchObject({
    stage: 'startup',
    code: 'timeout',
  });
  expect(spawnChild).not.toHaveBeenCalled();
});

it('rejects a late workspace reply even if the clock advanced before the timer ran', async () => {
  const { location, listen, publish, receive, attempt } = createAttempt();
  await listen();
  const owner = publish();
  const first = receive();
  const pending = ready(location, attempt);
  const peer = await first;
  vi.setSystemTime(attempt.deadline);
  send(peer.socket, { kind: 'ready' });
  await expect(pending).rejects.toMatchObject({
    stage: 'handshake',
    code: 'timeout',
  });
  expect((await peer.input.next()).done).toBe(true);
  expect(readOwner(location)).toEqual(owner);
});

it('ends the connection budget before acquire even when admission takes longer', async () => {
  const { location, listen, publish, receive, attempt } = createAttempt();
  await listen();
  publish();
  const first = receive();
  const pending = ready(location, attempt);
  const peer = await first;
  vi.advanceTimersByTime(999);
  send(peer.socket, { kind: 'ready' });
  const connection = await pending;
  const client = new DaemonComputeClient(
    connection.socket,
    connection.input,
    attempt.signal,
  );
  try {
    const acquired = client.acquire();
    const request = (await peer.input.next()).value;
    if (request?.kind !== 'acquire') throw new Error('Expected acquire.');
    vi.advanceTimersByTime(15_000);
    send(peer.socket, { kind: 'admitted', id: request.id });
    await acquired;
    expect(client.isClosed).toBe(false);
    expect(spawnChild).not.toHaveBeenCalled();
  } finally {
    client.close();
  }
});

it('cancels just the waiting socket without modifying a live owner', async () => {
  const { location, listen, publish, receive, attempt, controller } =
    createAttempt();
  await listen();
  const owner = publish();
  const first = receive();
  const pending = ready(location, attempt);
  const peer = await first;
  controller.abort();
  await expect(pending).rejects.toBe(controller.signal.reason);
  expect((await peer.input.next()).done).toBe(true);
  expect(readOwner(location)).toEqual(owner);
  expect(spawnChild).not.toHaveBeenCalled();
});

it.each(['cancel', 'timeout', 'exit', 'error', 'malformed'])(
  'settles startup once after %s and ignores later IPC, exit and error',
  async (event) => {
    const { location, child, attempt, controller } = createAttempt();
    const pending = ready(location, attempt);
    switch (event) {
      case 'cancel': {
        controller.abort();
        break;
      }
      case 'timeout': {
        vi.advanceTimersByTime(1000);
        break;
      }
      case 'exit': {
        child.emit('exit', 1);
        break;
      }
      case 'error': {
        child.emit(
          'error',
          Object.assign(new Error('spawn denied'), { code: 'EPERM' }),
        );
        break;
      }
      case 'malformed': {
        child.emit('message', { kind: 'ready' });
        break;
      }
    }
    child.emit('message', 'ready');
    child.emit('exit', 0);
    if (event !== 'error') child.emit('error', new Error('late IPC error'));
    vi.advanceTimersByTime(1000);
    if (event === 'cancel')
      await expect(pending).rejects.toBe(controller.signal.reason);
    else
      await expect(pending).rejects.toMatchObject({
        stage: 'startup',
        code:
          event === 'timeout'
            ? 'timeout'
            : event === 'error'
              ? 'permission-denied'
              : 'unavailable',
      });
    expect(child.disconnect).toHaveBeenCalledOnce();
    expect(child.unref).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    expect(readOwner(location)).toBeUndefined();
  },
);
