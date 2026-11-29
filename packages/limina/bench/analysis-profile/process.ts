import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import quotePosix from 'shell-quote/quote.js';

const hyperfineVersion = '2.0.0';

export function checkCollector() {
  if (process.platform === 'win32') return 'node:child_process';
  const expected = `hyperfine ${hyperfineVersion}`;
  const check = spawnSync('hyperfine', ['--version'], { encoding: 'utf8' });
  assert.ok(
    check.status === 0 && check.stdout.trim() === expected,
    `Expected ${expected} on PATH; found ${check.error?.message ?? check.stdout.trim()}`,
  );
  return expected;
}

interface Quantity {
  unit: string;
  value: number;
}

function quantity(metric: Quantity, unit: string) {
  assert.ok(
    metric?.unit === unit && Number.isFinite(metric.value) && metric.value >= 0,
    `invalid Hyperfine quantity (expected ${unit})`,
  );
  return metric.value;
}

function readMeasurement(file: string) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(report.schema_version, 2, 'unsupported Hyperfine JSON schema');
  assert.equal(report.metadata.hyperfine_version, hyperfineVersion);
  assert.equal(report.results.length, 1, 'expected one benchmark command');
  const { measurements } = report.results[0];
  assert.equal(measurements.length, 1, 'expected one CLI measurement');
  const sample = measurements[0];
  const exit: number = sample.exit_code;
  assert.ok(
    Number.isSafeInteger(exit) && exit >= 0 && exit <= 255,
    'invalid exit code',
  );
  return {
    exit,
    elapsedMs: quantity(sample.time_wall_clock, 'second') * 1000,
    // wait4 reports whole microseconds. Recover that precision from JSON seconds.
    cpuMs: Math.round(quantity(sample.time_cpu, 'second') * 1e6) / 1000,
    maxRssBytes:
      process.platform === 'darwin' || process.platform === 'linux'
        ? quantity(sample.memory_peak_resident, 'byte')
        : null,
  };
}

export async function runProcess(
  arguments_: string[],
  cwd: string,
  log: string,
  timeoutMs = 120_000,
) {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith('LIMINA_PROFILE') && key !== 'FORCE_COLOR',
    ),
  );
  const report =
    process.platform === 'win32'
      ? undefined
      : path.resolve(`${log}.hyperfine.json`);
  const fd = openSync(log, 'w');
  try {
    const start = process.hrtime.bigint();
    const child = spawn(
      report ? 'hyperfine' : process.execPath,
      report
        ? [
            '--shell=none',
            '--runs',
            '1',
            '--style',
            'none',
            '--output=inherit',
            '--ignore-failure',
            '--export-json',
            report,
            '--',
            quotePosix([process.execPath, ...arguments_]),
          ]
        : arguments_,
      {
        cwd,
        env: { ...environment, NODE_OPTIONS: '', NO_COLOR: '1' },
        detached: Boolean(report),
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      },
    );
    const timer = setTimeout(() => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        const killer = spawn(
          'taskkill',
          ['/F', '/T', '/PID', String(child.pid)],
          { stdio: 'ignore', windowsHide: true },
        );
        killer.once('error', () => child.kill());
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    }, timeoutMs);
    try {
      const [code, signal] = await once(child, 'close');
      const end = process.hrtime.bigint();
      if (!report)
        return {
          exit: Number(code ?? 1),
          elapsedMs: Number(end - start) / 1e6,
          cpuMs: null,
          maxRssBytes: null,
        };
      assert.ok(
        code === 0 && !signal,
        `Hyperfine failed (${signal ?? code}); see ${log}`,
      );
      return readMeasurement(report);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    closeSync(fd);
    if (report) rmSync(report, { force: true });
  }
}
