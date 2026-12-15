import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serialize } from 'node:v8';
import { expect, it, vi } from 'vitest';
import {
  daemonEntry,
  endpoint,
  protocol,
  readOwner,
  runtimeIdentity,
} from '../daemon/endpoint';
import {
  frameMeasurement,
  maxFrameBytes,
  type Message,
  messages,
  send,
} from '../daemon/protocol';

function frame(message: Message): Buffer {
  const bytes = serialize(message);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

async function* split(bytes: Buffer, sizes: number[]) {
  let offset = 0;
  for (const size of sizes) {
    yield bytes.subarray(offset, offset + size);
    offset += size;
  }
  yield bytes.subarray(offset);
}

it('decodes split headers, partial bodies and coalesced frames in order', async () => {
  const rows: Message[] = [
    { kind: 'ready' },
    { id: 'a', kind: 'admitted' },
    { kind: 'status', status: { data: 'x'.repeat(512 * 1024) } },
    { kind: 'stopped' },
  ];
  const wire = Buffer.concat(rows.map(frame));
  const fragments = split(wire, [
    1,
    2,
    1,
    3,
    19,
    ...Array.from({ length: 256 }, () => 1024),
  ]);
  const concat = vi.spyOn(Buffer, 'concat');
  try {
    const input = messages(fragments);
    const decoded: Message[] = [];
    for (const _row of rows) {
      const frame = await input.next();
      if (!frame.done) decoded.push(frame.value);
    }
    const end = await input.next();
    const prefixCopies = concat.mock.calls.length;
    expect(decoded).toEqual(rows);
    expect(decoded.map((row) => frameMeasurement(row)?.bytes)).toEqual(
      rows.map((row) => frame(row).length),
    );
    expect(end.done).toBe(true);
    expect(prefixCopies).toBe(0);
  } finally {
    concat.mockRestore();
  }
});

it.each([0, maxFrameBytes + 1])(
  'rejects invalid length %d before decoding a payload',
  async (length) => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(length);
    const input = messages(split(header, [1]));
    await expect(input.next()).rejects.toThrow('Invalid daemon frame length');
  },
);

it.each([2, 5])('rejects a truncated frame after %d bytes', async (length) => {
  const partial = frame({ kind: 'ready' }).subarray(0, length);
  const input = messages(split(partial, [1]));
  await expect(input.next()).rejects.toThrow('Truncated daemon frame');
});

it('holds command admission until disconnect and skips a cancelled waiter', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'limina-admit-'));
  const location = endpoint(root);
  const entry = daemonEntry()!;
  const identity = runtimeIdentity(location.root);
  const server = spawn(entry.command, [...entry.args, location.root], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const closed = once(server, 'close');
  const sockets = new Set<Socket>();
  const open = async (operation: 'compute' | 'status') => {
    const socket = createConnection(
      location.address(readOwner(location)!.token),
    );
    sockets.add(socket);
    const input = messages(socket);
    send(socket, {
      kind: 'hello',
      operation,
      identity,
      root: location.root,
      protocol,
    });
    const response = await input.next();
    return { socket, input, message: response.value as Message };
  };
  const request = async (id: string) => {
    const channel = await open('compute');
    expect(channel.message).toEqual({ kind: 'ready' });
    send(channel.socket, { kind: 'acquire', id });
    return channel;
  };
  const status = async () => {
    const channel = await open('status');
    channel.socket.destroy();
    if (channel.message.kind !== 'status')
      throw new Error('Missing queue status.');
    return channel.message.status;
  };
  try {
    const started = await Promise.race([once(server, 'message'), closed]);
    expect(started[0]).toBe('ready');
    const first = await request('first');
    expect((await first.input.next()).value).toEqual({
      kind: 'admitted',
      id: 'first',
    });
    const cancelled = await request('cancelled');
    const last = await request('last');
    await vi.waitFor(async () => {
      expect(await status()).toMatchObject({
        active: true,
        queued: 2,
        requests: 1,
      });
    });
    cancelled.socket.destroy();
    await vi.waitFor(async () => {
      expect(await status()).toMatchObject({
        active: true,
        queued: 1,
        requests: 1,
      });
    });
    first.socket.end();
    expect((await last.input.next()).value).toEqual({
      kind: 'admitted',
      id: 'last',
    });
    expect(await status()).toMatchObject({
      active: true,
      queued: 0,
      requests: 2,
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    server.kill();
    await closed;
    const owner = readOwner(location);
    if (owner !== undefined && owner.pid === server.pid) {
      if (process.platform !== 'win32')
        rmSync(location.address(owner.token), { force: true });
      rmSync(location.file, { force: true });
    }
    rmSync(location.root, { recursive: true, force: true });
  }
});
