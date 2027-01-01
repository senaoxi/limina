import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import {
  callerIdentity,
  clientRuntimeHello,
  endpoint,
  handshakeTimeoutMs,
  newToken,
  protocol,
  readOwner,
} from '../../src/daemon/endpoint';
import { lastExit } from '../../src/daemon/exit';
import {
  type Control,
  type Message,
  messages,
  send,
} from '../../src/daemon/protocol';
import { fixture } from '../helpers/daemon-workspace';

const helper = fileURLToPath(
  new URL('../helpers/daemon-grace.mjs', import.meta.url),
);
const entry = realpathSync.native(
  fileURLToPath(new URL('../../dist/daemon-process.js', import.meta.url)),
);

async function startOwner(idleMs?: number) {
  const { root } = fixture();
  const location = endpoint(root);
  const graceMs = Math.min(idleMs ?? Infinity, 2 * handshakeTimeoutMs);
  const child = spawn(
    process.execPath,
    [helper, root, '', '', entry, String(graceMs), location.file],
    {
      stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
      env: {
        ...process.env,
        LIMINA_DAEMON_IDLE_TIMEOUT_MS: idleMs?.toString(),
      },
    },
  );
  const exit = once(child, 'exit');
  const sockets = new Set<Socket>();
  onTestFinished(async () => {
    for (const socket of sockets) socket.destroy();
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exit;
  });
  const lines = createInterface({ input: child.stdout! })[
    Symbol.asyncIterator
  ]();
  const control = async (action: 'open' | 'empty' | 'expire' | 'inspect') => {
    child.stdin!.write(`${action}\n`);
    const line = await lines.next();
    if (line.done) throw new Error('Daemon exited before the control barrier.');
    return JSON.parse(line.value);
  };
  expect((await Promise.race([once(child, 'message'), exit]))[0]).toBe('ready');
  const owner = readOwner(location)!;
  expect(owner.pid).toBe(child.pid);
  expect(await control('inspect')).toMatchObject({
    arms: 1,
    armed: true,
    ownerPublished: true,
  });
  const open = () => {
    const socket = createConnection(location.address(owner.token));
    sockets.add(socket);
    return socket;
  };
  const hello = async (operation: Control) => {
    const socket = open();
    const input = messages(socket);
    send(socket, {
      kind: 'hello',
      root,
      protocol,
      operation,
      caller: callerIdentity(root),
      runtime: { ...clientRuntimeHello(), liminaEntry: entry, execArgv: [] },
    });
    const reply = (await input.next()).value as Message;
    return { socket, input, reply };
  };
  const stopped = async () => {
    expect(await exit).toEqual([0, null]);
    expect(readOwner(location)).toBeUndefined();
    expect(lastExit(location)).toMatchObject({
      pid: owner.pid,
      reason: 'idle',
    });
  };
  return { location, owner, control, open, hello, stopped, exit };
}

it('arms a short idle timeout only after publishing the owner', async () => {
  const { control, stopped } = await startOwner(200);
  expect(await control('expire')).toMatchObject({ armed: true });
  await stopped();
});

it('does not refresh the startup deadline for status or remove a replacement owner', async () => {
  const { hello, control, location, exit } = await startOwner();
  for (let index = 0; index < 2; index++) {
    const { socket, reply } = await hello('status');
    expect(reply).toMatchObject({ kind: 'status', status: { requests: 0 } });
    socket.destroy();
  }
  expect(await control('empty')).toMatchObject({ armed: true, arms: 1 });
  const replacement = { pid: process.pid, token: newToken() };
  writeFileSync(location.file, JSON.stringify(replacement), { mode: 0o600 });
  try {
    expect(await control('expire')).toMatchObject({ armed: true });
    expect(await exit).toEqual([0, null]);
    expect(readOwner(location)).toMatchObject(replacement);
    expect(lastExit(location)).toBeUndefined();
  } finally {
    if (readOwner(location)?.token === replacement.token)
      rmSync(location.file, { force: true });
  }
});

it.each(['raw', 'half frame', 'waiting for acquire'])(
  'defers expiry while a %s connection is open and rechecks on close',
  async (stage) => {
    const { control, open, hello, owner, location, stopped } =
      await startOwner();
    const socket =
      stage === 'waiting for acquire'
        ? (await hello('compute')).socket
        : open();
    if (stage === 'half frame') socket.write(Buffer.from([0, 0]));
    expect(await control('open')).toMatchObject({ connections: 1 });
    expect(await control('expire')).toMatchObject({ armed: true });
    expect((await hello('status')).reply).toMatchObject({
      kind: 'status',
      status: { requests: 0, pid: owner.pid, draining: false },
    });
    expect(readOwner(location)).toEqual(owner);
    socket.destroy();
    await stopped();
  },
);

it('retires an expired startup deadline permanently on admission before the first client disconnects', async () => {
  const { control, hello, owner, location, exit } = await startOwner();
  const first = await hello('compute');
  expect(first.reply.kind).toBe('ready');
  expect(await control('expire')).toMatchObject({
    armed: true,
    connections: 1,
  });
  send(first.socket, { kind: 'acquire', id: 'first' });
  expect((await first.input.next()).value).toEqual({
    kind: 'admitted',
    id: 'first',
  });
  const second = await hello('compute');
  expect(second.reply.kind).toBe('ready');
  send(second.socket, { kind: 'acquire', id: 'second' });
  for (const operation of ['stop', 'restart'] as const) {
    const { socket, reply } = await hello(operation);
    expect(reply.kind).toBe('busy');
    socket.destroy();
  }
  first.socket.destroy();
  expect((await second.input.next()).value).toEqual({
    kind: 'admitted',
    id: 'second',
  });
  second.socket.destroy();
  expect(await control('empty')).toMatchObject({ armed: false, arms: 1 });
  expect(readOwner(location)).toEqual(owner);
  expect((await hello('stop')).reply.kind).toBe('stopped');
  expect(await exit).toEqual([0, null]);
});

it('cancels the pending timer at admission, even before binding', async () => {
  const { control, hello, owner, location, exit } = await startOwner();
  const first = await hello('compute');
  expect(first.reply.kind).toBe('ready');
  send(first.socket, { kind: 'acquire', id: 'first' });
  expect((await first.input.next()).value).toEqual({
    kind: 'admitted',
    id: 'first',
  });
  expect(await control('expire')).toMatchObject({ armed: false });
  first.socket.destroy();
  await control('empty');
  expect(readOwner(location)).toEqual(owner);
  expect((await hello('stop')).reply.kind).toBe('stopped');
  expect(await exit).toEqual([0, null]);
});
