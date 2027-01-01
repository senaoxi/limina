import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { GovernanceCommand } from '../cli/invocation';
import { McpWorkerPool } from '../mcp/worker-pool';
import { removeTemporaryDirectory } from './helpers/fixture-files';

function createPool(shouldPauseStartup = false) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-mcp-pool-'));
  const root = realpathSync.native(temporary);
  onTestFinished(() => removeTemporaryDirectory(root));
  const scriptPath = path.join(root, 'worker.mjs');
  const events = new BroadcastChannel(randomUUID());
  onTestFinished(() => events.close());
  writeFileSync(
    scriptPath,
    `
      import { parentPort, threadId } from 'node:worker_threads';
      import { writeFileSync } from 'node:fs';
      const events = new BroadcastChannel('${events.name}');
      if (${shouldPauseStartup}) {
        await new Promise(resolve => {
          events.onmessage = resolve;
          events.postMessage('starting');
        });
        writeFileSync(new URL('./initialized', import.meta.url), '');
      }
      parentPort.on('message', (message) => {
        if (message.kind === 'cancel') {
          parentPort.postMessage({ kind: 'error', message: 'cancelled inside worker' });
          return;
        }
        const mode = message.command.flags.mode;
        if (mode === 'crash') process.exit(17);
        if (mode === 'error') {
          parentPort.postMessage({ kind: 'error', message: 'intentional failure' });
          return;
        }
        if (mode === 'hang') {
          events.postMessage('running');
          return;
        }
        parentPort.postMessage({
          kind: 'result',
          result: { passed: true, issueCount: 0, issues: [], summary: threadId },
        });
      });
      parentPort.postMessage({ kind: 'ready' });
      events.postMessage(threadId);
    `,
  );
  const connection = new AbortController();
  const pool = new McpWorkerPool(
    { command: process.execPath, args: [scriptPath] },
    connection.signal,
  );
  onTestFinished(() => pool.dispose());
  const binding = { root, configPath: path.join(root, 'limina.config.ts') };
  function run(mode?: string, signal = new AbortController().signal) {
    const command: GovernanceCommand = {
      name: 'graph',
      action: 'check',
      flags: { mode },
    };
    return pool.run(binding, command, signal);
  }
  return { pool, connection, events, run, root };
}

describe('McpWorkerPool', () => {
  it('lets a starting standby finish module evaluation on disconnect', async () => {
    const { pool, connection, events, root } = createPool(true);
    const starting = once(events, 'message');
    pool.warmStandby();
    await starting;
    connection.abort();
    events.postMessage('continue');
    await pool.dispose();
    expect(existsSync(path.join(root, 'initialized'))).toBe(true);
  });

  it('uses the prewarmed worker once and isolates sequential and concurrent calls', async () => {
    const { pool, events, run } = createPool();
    const ready = once(events, 'message');
    pool.warmStandby();
    const [standby] = await ready;
    const first = await run();
    expect(first.summary).toBe(standby.data);
    const [second, third] = await Promise.all([run(), run()]);
    expect(new Set([first.summary, second.summary, third.summary]).size).toBe(
      3,
    );
  });

  it('recovers after worker errors and crashes', async () => {
    const { run } = createPool();
    await expect(run('error')).rejects.toThrow('intentional failure');
    await expect(run('crash')).rejects.toThrow(
      'MCP configuration worker exited: 17',
    );
    await expect(run()).resolves.toMatchObject({ passed: true });
  });

  it('can cancel a request while its worker is starting', async () => {
    const { run } = createPool();
    const request = new AbortController();
    const active = run('crash', request.signal);
    request.abort(new Error('cancelled before startup'));
    await expect(active).rejects.toThrow('cancelled before startup');
    await expect(run()).resolves.toMatchObject({ passed: true });
  });

  it.each(['request', 'connection', 'dispose'])(
    'cancels an active job on %s abort',
    async (cause) => {
      const { pool, connection, events, run } = createPool();
      const request = new AbortController();
      const running = new Promise<void>((resolve) => {
        events.addEventListener('message', ({ data }) => {
          if (data === 'running') resolve();
        });
      });
      const active = run('hang', request.signal);
      await Promise.race([running, active]);
      const cancelled = expect(active).rejects.toThrow(
        'cancelled inside worker',
      );
      if (cause === 'request') request.abort();
      else if (cause === 'connection')
        connection.abort(new Error('stdin closed'));
      else await pool.dispose();
      await cancelled;
      if (cause === 'request') {
        await expect(run()).resolves.toMatchObject({ passed: true });
      } else {
        await expect(run()).rejects.toThrow(
          cause === 'connection' ? 'stdin closed' : 'MCP worker pool disposed',
        );
      }
    },
  );
});
