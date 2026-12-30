import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { GovernanceCommand } from '../cli/invocation';
import type { InternalProcessEntry } from '../execution/internal-process-entry';
import { type McpWorkerBinding, McpWorkerPool } from '../mcp/worker-pool';
import { removeTemporaryDirectory } from './helpers/fixture-files';

function createStubWorkerEntry(source: string): InternalProcessEntry {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-mcp-pool-'));
  const root = realpathSync.native(temporary);
  onTestFinished(() => removeTemporaryDirectory(root));
  const scriptPath = path.join(root, 'worker.mjs');
  writeFileSync(scriptPath, source);
  return { command: process.execPath, args: [scriptPath] };
}

function binding(root = '/workspace'): McpWorkerBinding {
  return {
    root,
    configPath: `${root}/limina.config.ts`,
    flags: {},
  };
}

function command(mode?: string): GovernanceCommand {
  return {
    name: 'graph',
    action: 'check',
    flags: mode === undefined ? {} : { mode },
  };
}

describe('McpWorkerPool', () => {
  it('reuses a pre-warmed worker for clean sequential calls and rotates at maxReuseCalls', async () => {
    const entry = createStubWorkerEntry(`
      import { parentPort, threadId } from 'node:worker_threads';
      let count = 0;
      parentPort.on('message', (message) => {
        if (message.kind !== 'run') return;
        count += 1;
        const reusable = message.command.flags.mode !== 'retire';
        parentPort.postMessage({
          kind: 'result',
          id: message.id,
          reusable,
          result: {
            passed: true,
            issueCount: 0,
            issues: [],
            summary: { threadId, count },
          },
        });
      });
      parentPort.postMessage({ kind: 'ready' });
    `);
    const connection = new AbortController();
    const pool = new McpWorkerPool(entry, connection.signal, {
      maxIdle: 2,
      maxReuseCalls: 2,
    });
    onTestFinished(() => pool.dispose());

    pool.warmStandby();
    const first = await pool.run(binding(), command(), connection.signal);
    const second = await pool.run(binding(), command(), connection.signal);
    const third = await pool.run(
      binding(),
      command('retire'),
      connection.signal,
    );
    const fourth = await pool.run(binding(), command(), connection.signal);

    const s1 = first.summary as { threadId: number; count: number };
    const s2 = second.summary as { threadId: number; count: number };
    const s3 = third.summary as { threadId: number; count: number };
    const s4 = fourth.summary as { threadId: number; count: number };

    expect(s1.threadId).toBe(s2.threadId);
    expect([s1.count, s2.count]).toEqual([1, 2]);
    // Third call rotated to a fresh worker after hitting maxReuseCalls=2.
    expect(s3.threadId).not.toBe(s2.threadId);
    expect(s3.count).toBe(1);
    // Third call reported reusable=false, so fourth call got another fresh worker.
    expect(s4.threadId).not.toBe(s3.threadId);
    expect(s4.count).toBe(1);
  });

  it('runs concurrent calls on isolated workers and reuses both afterward', async () => {
    const entry = createStubWorkerEntry(`
      import { parentPort, threadId } from 'node:worker_threads';
      parentPort.on('message', (message) => {
        if (message.kind !== 'run') return;
        const delay = message.command.flags.mode === 'slow' ? 80 : 0;
        setTimeout(() => {
          parentPort.postMessage({
            kind: 'result',
            id: message.id,
            reusable: true,
            result: {
              passed: true,
              issueCount: 0,
              issues: [],
              summary: { threadId },
            },
          });
        }, delay);
      });
      parentPort.postMessage({ kind: 'ready' });
    `);
    const connection = new AbortController();
    const pool = new McpWorkerPool(entry, connection.signal, { maxIdle: 2 });
    onTestFinished(() => pool.dispose());

    const [a, b] = await Promise.all([
      pool.run(binding(), command('slow'), connection.signal),
      pool.run(binding(), command('slow'), connection.signal),
    ]);
    const idA = (a.summary as { threadId: number }).threadId;
    const idB = (b.summary as { threadId: number }).threadId;
    expect(idA).not.toBe(idB);

    const [c, d] = await Promise.all([
      pool.run(binding(), command('slow'), connection.signal),
      pool.run(binding(), command('slow'), connection.signal),
    ]);
    const secondPair = new Set([
      (c.summary as { threadId: number }).threadId,
      (d.summary as { threadId: number }).threadId,
    ]);
    expect(secondPair).toEqual(new Set([idA, idB]));
  });

  it('retires a worker after cancellation, error, or crash and recovers cleanly', async () => {
    const entry = createStubWorkerEntry(`
      import { parentPort, threadId } from 'node:worker_threads';
      const timers = new Map();
      parentPort.on('message', (message) => {
        if (message.kind === 'cancel') {
          const timer = timers.get(message.id);
          if (timer) {
            clearTimeout(timer);
            timers.delete(message.id);
            parentPort.postMessage({
              kind: 'error',
              id: message.id,
              message: 'cancelled inside worker',
            });
          }
          return;
        }
        if (message.kind !== 'run') return;
        const mode = message.command.flags.mode;
        if (mode === 'error') {
          parentPort.postMessage({
            kind: 'error',
            id: message.id,
            message: 'intentional failure',
          });
          return;
        }
        if (mode === 'crash') {
          process.exit(17);
        }
        if (mode === 'hang') {
          const timer = setTimeout(() => {
            timers.delete(message.id);
            parentPort.postMessage({
              kind: 'result',
              id: message.id,
              reusable: true,
              result: { passed: true, issueCount: 0, issues: [] },
            });
          }, 5000);
          timers.set(message.id, timer);
          return;
        }
        parentPort.postMessage({
          kind: 'result',
          id: message.id,
          reusable: true,
          result: {
            passed: true,
            issueCount: 0,
            issues: [],
            summary: { threadId },
          },
        });
      });
      parentPort.postMessage({ kind: 'ready' });
    `);
    const connection = new AbortController();
    const pool = new McpWorkerPool(entry, connection.signal, {
      graceTimeoutMs: 500,
    });
    onTestFinished(() => pool.dispose());

    const initial = await pool.run(binding(), command(), connection.signal);
    const initialThreadId = (initial.summary as { threadId: number }).threadId;

    // 1. Cancel in-flight request -> retires initial worker
    const cancelController = new AbortController();
    const cancelledCall = pool.run(
      binding(),
      command('hang'),
      cancelController.signal,
    );
    setTimeout(() => cancelController.abort(), 30);
    await expect(cancelledCall).rejects.toThrow('cancelled inside worker');

    const afterCancel = await pool.run(binding(), command(), connection.signal);
    const afterCancelThreadId = (afterCancel.summary as { threadId: number })
      .threadId;
    expect(afterCancelThreadId).not.toBe(initialThreadId);

    // 2. Job error -> retires worker and recovers
    await expect(
      pool.run(binding(), command('error'), connection.signal),
    ).rejects.toThrow('intentional failure');
    const afterError = await pool.run(binding(), command(), connection.signal);
    const afterErrorThreadId = (afterError.summary as { threadId: number })
      .threadId;
    expect(afterErrorThreadId).not.toBe(afterCancelThreadId);

    // 3. Hard process.exit(17) crash -> surfaces exit code and recovers
    await expect(
      pool.run(binding(), command('crash'), connection.signal),
    ).rejects.toThrow('MCP configuration worker exited: 17');
    const afterCrash = await pool.run(binding(), command(), connection.signal);
    expect(afterCrash.passed).toBe(true);
    expect((afterCrash.summary as { threadId: number }).threadId).not.toBe(
      afterErrorThreadId,
    );
  });

  it('aborts active work and terminates standby workers on pool disposal', async () => {
    const entry = createStubWorkerEntry(`
      import { parentPort } from 'node:worker_threads';
      parentPort.on('message', (message) => {
        if (message.kind === 'cancel') {
          parentPort.postMessage({
            kind: 'error',
            id: message.id,
            message: 'aborted by pool',
          });
        }
      });
      parentPort.postMessage({ kind: 'ready' });
    `);
    const connection = new AbortController();
    const pool = new McpWorkerPool(entry, connection.signal, {
      graceTimeoutMs: 500,
    });
    pool.warmStandby();

    const active = pool.run(binding(), command(), new AbortController().signal);
    setTimeout(() => connection.abort(new Error('stdin closed')), 30);
    await expect(active).rejects.toThrow();
    await pool.dispose();
    await expect(
      pool.run(binding(), command(), new AbortController().signal),
    ).rejects.toThrow('stdin closed');
  });
});
