import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BatchSummary, PrewarmStatus } from '../src/daemon/prewarm';
import {
  createBenchmarkChildEnvironment,
  describe,
  hashFiles,
} from './cli-benchmark';

interface Edit {
  path: string;
  contents: string | null;
  afterMs?: number;
}

interface Step {
  name: string;
  wait: 'settled' | 'immediate';
  edits: Edit[];
}

interface Status {
  running: boolean;
  pid: number;
  requests: number;
  journal: { version: number };
  prewarm: PrewarmStatus;
  lastBatch?: BatchSummary;
  memory: { heapUsed: number };
  rss: number;
}

interface Arm {
  root: string;
  cli: string;
  side: 'baseline' | 'resident';
}

function invoke(arm: Arm, arguments_: string[]) {
  const environment = {
    ...createBenchmarkChildEnvironment(),
    LIMINA_DAEMON: 'true',
  };
  const start = performance.now();
  const result = spawnSync(process.execPath, [arm.cli, ...arguments_], {
    cwd: arm.root,
    env: environment,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const ms = performance.now() - start;
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return { ms, stdout: result.stdout };
}

function status(arm: Arm): Status {
  return JSON.parse(invoke(arm, ['daemon', 'status', '--json']).stdout);
}

const ignored = new Set(['.git', '.limina', '.tsbuild', 'node_modules']);

function inputs(root: string): string {
  const files: string[] = [];
  function visit(directory: string) {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (ignored.has(entry.name)) continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else {
        assert.ok(
          entry.isFile(),
          'Replay fixtures require regular source files',
        );
        files.push(path.relative(root, file));
      }
    }
  }
  visit(root);
  for (const tool of [
    'typescript',
    'vue-tsc',
    '@astrojs/check',
    'svelte-check',
  ]) {
    const manifest = path.join('node_modules', tool, 'package.json');
    if (existsSync(path.join(root, manifest))) files.push(manifest);
  }
  return hashFiles(
    root,
    files.toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
  );
}

// Only edit ordinary files in these disposable copies. Never follow links
// into a checkout, shared installation or package manager content store.
export function replayFile(root: string, name: string): string {
  assert.ok(typeof name === 'string' && !/[\\:\0]/u.test(name));
  let file = root;
  const parts = name.split('/');
  for (const [index, part] of parts.entries()) {
    assert.ok(
      part && part !== '.' && part !== '..' && !ignored.has(part.toLowerCase()),
      name,
    );
    file = path.join(file, part);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) continue;
    assert.ok(
      !info.isSymbolicLink() &&
        (index === parts.length - 1
          ? info.isFile() && info.nlink === 1
          : info.isDirectory()),
      name,
    );
  }
  return file;
}

function validateSteps(steps: Step[], arms: Arm[]): void {
  assert.ok(Array.isArray(steps) && steps.length > 0);
  const names = new Set(['cold', 'repeat', 'hot']);
  for (const step of steps) {
    assert.ok(
      typeof step.name === 'string' && step.name && !names.has(step.name),
    );
    names.add(step.name);
    assert.ok(step.wait === 'immediate' || step.wait === 'settled');
    assert.ok(Array.isArray(step.edits) && step.edits.length > 0);
    for (const edit of step.edits) {
      assert.ok(typeof edit.contents === 'string' || edit.contents === null);
      assert.ok(
        Number.isSafeInteger(edit.afterMs ?? 0) && (edit.afterMs ?? 0) >= 0,
      );
      for (const arm of arms) replayFile(arm.root, edit.path);
    }
  }
}

async function save(arm: Arm, edits: Edit[]) {
  let savedAt = 0;
  for (const edit of edits) {
    if (edit.afterMs) await delay(edit.afterMs);
    const file = replayFile(arm.root, edit.path);
    if (edit.contents === null) unlinkSync(file);
    else {
      mkdirSync(path.dirname(file), { recursive: true });
      if (existsSync(file))
        assert.notEqual(
          readFileSync(file, 'utf8'),
          edit.contents,
          'Edit did not change content',
        );
      writeFileSync(file, edit.contents);
    }
    savedAt = Date.now();
  }
  return savedAt;
}

async function measure(
  arm: Arm,
  arguments_: string[],
  steps: Step[],
  pair: number,
) {
  let pid: number | undefined;
  let requests = 0;
  const samples: {
    side: string;
    pair: number;
    name: string;
    foregroundMs: number;
    heapSampleMax: number;
    rssSampleMax: number;
    observedReadyMs?: number;
    saveToCommitMs?: number;
    preemptions: number;
    attempts: number;
    schedulerCpuMs: number;
    batch?: BatchSummary;
  }[] = [];
  let heap = 0;
  let rss = 0;
  function sample() {
    const state = status(arm);
    assert.ok(
      state.running && state.prewarm.bound && state.prewarm.enabled,
      'No active resident analysis',
    );
    pid ??= state.pid;
    assert.equal(state.pid, pid, 'Daemon restarted');
    assert.equal(
      state.requests,
      requests,
      'Unexpected request count or standalone fallback',
    );
    assert.equal(state.prewarm.failed, 0, 'Analysis failed');
    heap = Math.max(heap, state.memory.heapUsed);
    rss = Math.max(rss, state.rss);
    return state;
  }
  function command() {
    requests++;
    return invoke(arm, arguments_).ms;
  }
  try {
    let prior: Status | undefined;
    for (const step of [
      { name: 'cold' },
      { name: 'repeat' },
      { name: 'hot' },
      ...steps,
    ]) {
      heap = 0;
      rss = 0;
      const edit = 'edits' in step ? step : undefined;
      const savedAt = edit ? await save(arm, edit.edits) : undefined;
      const isSettled = edit?.wait === 'settled';
      let elapsed = isSettled ? undefined : command();
      let state = sample();
      const until = performance.now() + 120_000;
      const previousVersion = edit ? prior!.journal.version : -1;
      while (
        state.prewarm.pending ||
        state.prewarm.active ||
        state.prewarm.scheduled ||
        state.journal.version <= previousVersion
      ) {
        assert.ok(performance.now() < until, 'Watcher did not cover the edit');
        await delay(20);
        state = sample();
      }
      const readyAt = Date.now();
      if (isSettled) {
        assert.ok(
          state.prewarm.completed > prior!.prewarm.completed &&
            state.prewarm.consumedThrough >= state.journal.version,
          'No completed analysis covered the edit',
        );
        elapsed = command();
        const after = sample();
        assert.equal(
          after.journal.version,
          state.journal.version,
          'Inputs changed during the foreground command',
        );
        state = after;
      }
      const batch = state.lastBatch;
      if (edit && batch) {
        assert.equal(batch.status, 'committed');
        assert.ok(
          batch.version >= state.journal.version &&
            batch.finishedAt >= savedAt!,
          'Stale batch',
        );
      }
      samples.push({
        side: arm.side,
        pair,
        name: step.name,
        foregroundMs: elapsed!,
        heapSampleMax: heap,
        rssSampleMax: rss,
        // Legacy builds expose completion only through status. Report the
        // same polling bound for both, without inventing an old commit time.
        observedReadyMs: isSettled ? readyAt - savedAt! : undefined,
        saveToCommitMs: batch && edit ? batch.finishedAt - savedAt! : undefined,
        preemptions:
          state.prewarm.preemptions - (prior?.prewarm.preemptions ?? 0),
        attempts: state.prewarm.attempts - (prior?.prewarm.attempts ?? 0),
        schedulerCpuMs: state.prewarm.cpuMs - (prior?.prewarm.cpuMs ?? 0),
        batch:
          batch && state.prewarm.completed !== prior?.prewarm.completed
            ? batch
            : undefined,
      });
      prior = state;
    }
    return samples;
  } finally {
    invoke(arm, ['daemon', 'stop']);
  }
}

export async function replay(options: {
  baseline: string;
  baselineCli: string;
  resident: string;
  cli: string;
  file: string;
  count: number;
  args: string[];
}) {
  const steps: Step[] = JSON.parse(readFileSync(options.file, 'utf8'));
  const seen = new Set<string>();
  const results = [];
  let reference: string | undefined;
  for (let pair = 0; pair < options.count; pair++) {
    const root = (value: string) =>
      realpathSync(value.replaceAll('{pair}', () => String(pair)));
    const arms: Arm[] = [
      {
        root: root(options.baseline),
        cli: path.resolve(options.baselineCli),
        side: 'baseline',
      },
      { root: root(options.resident), cli: options.cli, side: 'resident' },
    ];
    validateSteps(steps, arms);
    for (const arm of arms) {
      assert.ok(
        !seen
          .values()
          .some(
            (other) =>
              arm.root === other ||
              arm.root.startsWith(other + path.sep) ||
              other.startsWith(arm.root + path.sep),
          ),
        'Use separate, non-overlapping disposable roots for each pair',
      );
      seen.add(arm.root);
      assert.ok(
        !existsSync(path.join(arm.root, '.limina')),
        'Expected a clean fixture',
      );
      assert.ok(!status(arm).running, 'Expected a stopped fixture');
      const digest = inputs(arm.root);
      reference ??= digest;
      assert.equal(digest, reference, 'Mismatched fixture inputs');
    }
    if (pair % 2) arms.reverse();
    const groups = [];
    for (const arm of arms)
      groups.push(await measure(arm, options.args, steps, pair));
    assert.equal(
      inputs(arms[0].root),
      inputs(arms[1].root),
      'Divergent final inputs',
    );
    for (const sample of groups.flat()) {
      results.push(sample);
      console.log(JSON.stringify(sample));
    }
  }
  const groups = Map.groupBy(results, (s) => JSON.stringify([s.side, s.name]));
  for (const [key, group] of groups) {
    const summary = {};
    for (const field of [
      'foregroundMs',
      'observedReadyMs',
      'saveToCommitMs',
      'heapSampleMax',
      'rssSampleMax',
      'preemptions',
      'attempts',
      'schedulerCpuMs',
    ] as const) {
      const values = group.flatMap((s) =>
        s[field] === undefined ? [] : [s[field]],
      );
      if (values.length === 0) continue;
      const { median, p95, max } = describe(values);
      Object.assign(summary, {
        [field]: { p50: median, p95, max, count: values.length },
      });
    }
    console.log(
      JSON.stringify({ summary, group: JSON.parse(key), inputHash: reference }),
    );
  }
}
