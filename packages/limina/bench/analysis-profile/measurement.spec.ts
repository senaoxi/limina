import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkCollector, runProcess } from './process';
import { compare } from './statistics';

test('reports the exiting CLI’s CPU milliseconds and peak resident bytes', async (t) => {
  const work = mkdtempSync(path.join(tmpdir(), 'limina-bench-resources-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const log = path.join(work, 'child.log');
  checkCollector();
  const workload = `
    const { writeSync } = require('node:fs');
    let allocation = Buffer.alloc(64 * 1024 * 1024, 42);
    allocation = null;
    global.gc();
    const start = process.cpuUsage();
    while (process.cpuUsage(start).user < 80_000) {}
    const {userCPUTime,systemCPUTime,maxRSS} = process.resourceUsage();
    writeSync(1, JSON.stringify({cpuMs:(userCPUTime + systemCPUTime)/1000, peakBytes:maxRSS*1024}));
  `;
  const result = await runProcess(['--expose-gc', '-e', workload], work, log);
  assert.equal(result.exit, 0);
  assert.ok(result.elapsedMs > 0);
  assert.ok(!('startNs' in result) && !('endNs' in result));
  if (process.platform === 'win32') {
    assert.equal(result.cpuMs, null);
    assert.equal(result.maxRssBytes, null);
    return;
  }
  const child = JSON.parse(readFileSync(log, 'utf8')) as {
    cpuMs: number;
    peakBytes: number;
  };
  assert.ok(result.cpuMs !== null && result.cpuMs >= child.cpuMs - 0.001);
  assert.ok(result.cpuMs < child.cpuMs * 2);
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  assert.ok(
    result.maxRssBytes !== null && result.maxRssBytes >= child.peakBytes,
  );
  // Allows for shutdown allocations while catching a second KiB-to-bytes conversion.
  assert.ok(result.maxRssBytes < child.peakBytes * 2);
});

test(
  'preserves argv and distinguishes command failure from collector failure',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const work = mkdtempSync(path.join(tmpdir(), "limina bench's "));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const log = path.join(work, 'child.log');
    const arguments_ = [
      '',
      "it's a path!",
      'two words',
      '$HOME',
      'a\\b',
      'a\nb',
    ];
    const child = await runProcess(
      [
        '-e',
        "console.log(JSON.stringify(process.argv.slice(1))); console.error('stderr'); process.exitCode = 143",
        '--',
        ...arguments_,
      ],
      work,
      log,
    );
    assert.equal(child.exit, 143);
    const [stdout, stderr] = readFileSync(log, 'utf8').split('\n', 2);
    assert.deepEqual(JSON.parse(stdout), arguments_);
    assert.equal(stderr, 'stderr');
    const signaled = await runProcess(
      ['-e', "process.kill(process.pid, 'SIGTERM')"],
      work,
      log,
    );
    assert.equal(signaled.exit, 143);
  },
);

test('resamples matched processes together and withholds a verdict before ten pairs', () => {
  const pairs = Array.from({ length: 10 }, (_, index) => {
    const elapsedMs = 2 ** index;
    return {
      'old-off': { elapsedMs },
      'new-off': { elapsedMs: 2 * elapsedMs },
      'new-on': { elapsedMs },
    };
  });
  const short = compare(pairs.slice(1), 'new-off', 'old-off', 1);
  assert.equal(short.verdict, 'inconclusive');
  assert.deepEqual(short.ratioOfMediansPairedBootstrap95, [null, null]);
  const full = compare(pairs, 'new-off', 'old-off', 1);
  assert.equal(full.verdict, 'over-budget');
  assert.deepEqual(full.ratioOfMediansPairedBootstrap95, [100, 100]);
  assert.equal(compare(pairs, 'new-on', 'new-off', 5).verdict, 'within-budget');
});
