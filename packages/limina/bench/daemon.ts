// Give each side its own already installed, disposable copy of the same fixture.
// Both copies must start with identical source and no generated outputs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createBenchmarkChildEnvironment } from './cli-benchmark';
import { replay } from './daemon-replay';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    standalone: { type: 'string' },
    baseline: { type: 'string' },
    'baseline-cli': { type: 'string' },
    replay: { type: 'string' },
    resident: { type: 'string' },
    pairs: { type: 'string', default: '30' },
    cli: { type: 'string' },
  },
});
assert.ok(values.resident && positionals.length > 0);
const cli = path.resolve(
  values.cli ?? path.join(import.meta.dirname, '../dist/bin/limina.js'),
);
const count = Number(values.pairs);
assert.ok(Number.isSafeInteger(count) && count > 0);

if (values.replay) {
  assert.ok(values.baseline && values['baseline-cli'] && !values.standalone);
  await replay({
    baseline: values.baseline,
    baselineCli: values['baseline-cli'],
    resident: values.resident,
    cli,
    count,
    file: values.replay,
    args: positionals,
  });
} else {
  assert.ok(values.standalone && !values.baseline && !values['baseline-cli']);
  const roots = [
    realpathSync(values.standalone),
    realpathSync(values.resident),
  ];
  assert.notEqual(roots[0], roots[1]);

  function invoke(isResident: boolean, arguments_: string[]) {
    const start = performance.now();
    const result = spawnSync(process.execPath, [cli, ...arguments_], {
      cwd: roots[Number(isResident)],
      env: {
        ...createBenchmarkChildEnvironment(),
        LIMINA_DAEMON: String(isResident),
      },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    const ms = performance.now() - start;
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return { ms, stdout: result.stdout };
  }

  const times = { standalone: [] as number[], resident: [] as number[] };
  function percentile(samples: number[], fraction: number): number {
    const ordered = samples.toSorted((a, b) => a - b);
    const index = (ordered.length - 1) * fraction;
    const lower = ordered[Math.floor(index)]!;
    return lower + (ordered[Math.ceil(index)]! - lower) * (index % 1);
  }

  try {
    for (let pair = 0; pair <= count; pair++) {
      const order = pair % 2 ? [true, false] : [false, true];
      for (const isResident of order) {
        const { ms } = invoke(isResident, positionals);
        const side = isResident ? 'resident' : 'standalone';
        if (pair > 0) times[side].push(ms);
        console.log(JSON.stringify({ pair, warmup: pair === 0, side, ms }));
      }
    }
    const status = JSON.parse(
      invoke(true, ['daemon', 'status', '--json']).stdout,
    );
    assert.ok(
      status.requests >= count + 1,
      'A daemon invocation fell back or the service restarted',
    );
    for (const [side, samples] of Object.entries(times)) {
      console.log(
        JSON.stringify({
          side,
          p50: percentile(samples, 0.5),
          p95: percentile(samples, 0.95),
        }),
      );
    }
    console.log(JSON.stringify({ status }));
  } finally {
    invoke(true, ['daemon', 'stop']);
  }
}
