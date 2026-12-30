import { compareCodeUnits } from '#utils/collections';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import {
  withTemporaryDirectory,
  writeFiles,
  writeText,
} from '../../src/__tests__/helpers/fixture-files';
import {
  createFixturePathResolver,
  toPortablePath,
} from '../../src/__tests__/helpers/path';
import { readStandaloneIssueInvocation } from '../../src/check-reporting/invocation-snapshot';
import { readCheckIssueSnapshot } from '../../src/check-reporting/snapshot/check-io';
import { endpoint } from '../../src/daemon/endpoint';
import { lastExit } from '../../src/daemon/exit';
import { runLimina, type RunLiminaResult } from '../helpers/run-limina';
import {
  lanes,
  normalizedTscFailure,
  type Recording,
  type ReplayMode,
  type StepRecord,
  traceProfile,
  type Verdict,
} from './record';
import {
  type Lane,
  type Scenario,
  type Workload,
  workloads,
} from './scenarios';

export interface Suite {
  id: string;
  workload: Workload;
  lane: Lane;
}

export const suites: Suite[] = Object.entries(workloads).flatMap(
  ([name, workload]) =>
    workload.steps.every((step) => step.lane !== undefined)
      ? [{ id: name, workload, lane: 'check' as const }]
      : lanes.map((lane) => ({ id: `${name}-${lane}`, workload, lane })),
);

function diagnosticReason(reason: string) {
  const text = stripVTControlCharacters(reason);
  const chains = text.match(/error TS18000:[^\r\n]+/gu);
  if (!chains || chains.length < 2) return text;
  chains.sort(compareCodeUnits);
  return text.replaceAll(/error TS18000:[^\r\n]+/gu, () => chains.shift()!);
}

const localDistribution = fileURLToPath(
  new URL('../../dist/', import.meta.url),
);
const driver = createRequire(import.meta.url);

async function prepare(
  root: string,
  files: Workload['initial'],
  { links, checker }: Workload,
  distribution: string,
) {
  await writeFiles(root, files);
  const file = createFixturePathResolver(root);
  const targets = new Map(
    Object.entries(links).map(([link, target]) => [link, file(target)]),
  );
  targets.set('node_modules/limina', distribution);
  // Vue's selected compiler and the CLI must share a module instance
  // on both sides of a pair. The driver can live in either checkout.
  const resolve = checker
    ? createRequire(path.join(distribution, 'package.json'))
    : driver;
  const names = checker ? ['typescript', 'vue', checker] : ['typescript'];
  for (const name of names) {
    const manifest = `${name}/package.json`;
    const location = resolve.resolve(manifest);
    if (checker)
      assert.equal(
        (resolve(manifest) as { version: string }).version,
        (driver(manifest) as { version: string }).version,
        `Different ${name} versions in replay and CLI`,
      );
    targets.set(`node_modules/${name}`, path.dirname(location));
  }
  for (const [link, target] of targets) {
    const destination = file(link);
    await mkdir(path.dirname(destination), { recursive: true });
    await symlink(realpathSync.native(target), destination, 'junction');
  }
}

function invoke(
  distribution: string,
  cwd: string,
  arguments_: string[],
  shouldUseDaemon: boolean,
  onOutput?: (chunk: string) => void,
  isPrewarmEnabled = false,
) {
  return runLimina({
    entry: {
      executable: process.execPath,
      args: [path.join(distribution, 'bin', 'limina.js')],
    },
    onOutput,
    cwd,
    args: arguments_,
    fixtureName: 'incremental',
    env: {
      LIMINA_DAEMON: String(shouldUseDaemon),
      LIMINA_DAEMON_PREWARM: String(isPrewarmEnabled),
      LIMINA_DAEMON_PREWARM_DEBOUNCE_MS: '100',
      // Invalid and missing config steps must not race the independent idle
      // compatibility poll. daemon.spec.ts exercises process retirement.
      LIMINA_DAEMON_IDLE_CHECK_MS: '3600000',
      LIMINA_DAEMON_IDLE_TIMEOUT_MS: '3600000',
      LIMINA_PROFILE: '0',
      NODE_OPTIONS: '',
    },
  });
}

async function result(
  root: string,
  lane: Lane,
  run: RunLiminaResult,
): Promise<Verdict> {
  const output = run.stdout + run.stderr;
  assert.equal(run.signal, null, output);
  assert.ok(run.code !== null && !run.cancelled, output);
  const id = /Standalone issue invocation: ([a-f0-9-]+)/u.exec(output)?.[1];
  // A rejected config does not replace the previous command's last-run file.
  const snapshot = id
    ? await readStandaloneIssueInvocation(root, id)
    : lane === 'check' && output.includes('[start] limina check')
      ? await readCheckIssueSnapshot(root)
      : undefined;
  const checkerExits: number[] = [];
  const issues = (snapshot?.issues ?? [])
    .map((issue) => {
      const {
        code,
        task,
        checkerName,
        severity,
        domain,
        reason,
        title,
        filePath,
        locations,
        detailLines,
        packageName,
        packageManifestPath,
        detector,
        evidence,
        external,
        fix,
        fixSteps,
        scope,
        summary,
        tool,
        verifyCommands,
      } = issue;
      // tsc can emit a different subset of outputs on incremental failure.
      // Keep its process status separately from the Limina issue and exit.
      const message =
        code === 'LIMINA_CHECKER_BUILD_FAILED' && checkerName === 'tsc'
          ? reason.replace(/Exit code: ([12])\.$/u, (_, status: string) => {
              checkerExits.push(Number(status));
              return normalizedTscFailure;
            })
          : reason;
      const details = detailLines
        ?.flatMap((line) => stripVTControlCharacters(line).split(/\r?\n/u))
        .filter(Boolean);
      // TS18000 reports one chain per referencing project, in discovery order.
      if (details?.every((line) => line.includes('TS18000:')))
        details.sort(compareCodeUnits);
      return JSON.stringify({
        code,
        task,
        checkerName,
        severity,
        domain,
        reason: diagnosticReason(message),
        title,
        filePath,
        locations,
        detailLines: details,
        packageName,
        packageManifestPath,
        detector,
        // Some Checkers repeat the status from the reason as evidence.
        evidence: evidence?.map((item) =>
          message !== reason &&
          item.label === 'exit code' &&
          item.value === String(checkerExits.at(-1))
            ? { ...item, value: normalizedTscFailure }
            : item,
        ),
        external,
        fix,
        fixSteps,
        scope,
        summary,
        tool,
        verifyCommands,
      })
        .replaceAll('\\\\', '/')
        .replaceAll(`${toPortablePath(root)}/`, '');
    })
    .sort(compareCodeUnits);
  const codes = [
    ...new Set(
      (issues.length > 0 ? issues.join('\n') : output).match(
        /\b(?:TS\d{4,5}|LIMINA_[A-Z0-9_]+)\b/gu,
      ),
    ),
  ].sort(compareCodeUnits);
  const rejection = output.includes('Unable to find limina config')
    ? 'missing-config'
    : output.includes('Failed to load the Limina config file') &&
        output.includes('Unexpected token')
      ? 'config-syntax'
      : undefined;
  assert.ok(
    run.code === 0 || issues.length > 0 || codes.length > 0 || rejection,
    output,
  );
  return {
    exit: run.code,
    issues,
    codes,
    rejection,
    checkerExits: checkerExits.sort((a, b) => a - b),
  };
}

function arguments_(lane: Lane, step: Scenario) {
  const flags = lane === 'check' ? ['check'] : [lane, 'check'];
  if (step.force) flags.push('--force');
  return [...flags, '--verbose'];
}

// The fixed replay workspaces use the default artifact namespace. Inspect
// the cache after exit, outside the timed interval and before the cold run.
// Do not count profile files, checker outputs or symlink targets as cache.
async function cacheFootprint(root: string) {
  const cache = path.join(root, '.limina', 'cache');
  let cacheFiles = 0;
  let cacheBytes = 0;
  const directory = statSync(cache, { throwIfNoEntry: false });
  if (directory) {
    assert.ok(directory.isDirectory(), 'Expected a cache directory');
    const files = await readdir(cache, {
      recursive: true,
      withFileTypes: true,
    });
    for (const file of files) {
      if (!file.isFile()) continue;
      cacheBytes += (await stat(path.join(file.parentPath, file.name))).size;
      cacheFiles++;
    }
  }
  return { cacheFiles, cacheBytes };
}

async function coldControl(
  distribution: string,
  workload: Workload,
  files: Workload['initial'],
  lane: Lane,
  step: Scenario,
) {
  return withTemporaryDirectory('limina-cold-', async (temporary) => {
    // Match the live workspace depth. Diagnostics for external files contain
    // relative paths, including each parent directory on the way out.
    const root = path.join(realpathSync.native(temporary), 'live');
    await prepare(root, files, workload, distribution);
    return result(
      root,
      lane,
      await invoke(distribution, root, arguments_(lane, step), false),
    );
  });
}

// Include edits that were overwritten before the command, as well as the
// initial files, symlinks and the exact command history up to this point.
export function replayPlan({ workload, lane: defaultLane }: Suite) {
  const files = new Set(Object.keys(workload.initial));
  const history = createHash('sha256').update(
    JSON.stringify([workload.initial, workload.links]),
  );
  if (workload.checker) {
    const versions = ['typescript', 'vue', workload.checker].map((name) => [
      name,
      (driver(`${name}/package.json`) as { version: string }).version,
    ]);
    history.update(JSON.stringify(versions));
  }
  return workload.steps.map((step) => {
    const lane = step.lane ?? defaultLane;
    const command = arguments_(lane, step);
    const edits = [
      ...Object.entries(step.intermediate ?? {}),
      ...Object.entries(step.edits),
    ];
    const changes: StepRecord['changes'] = [];
    for (const [file, content] of edits) {
      if (content === null) {
        assert.ok(files.delete(file), `Cannot delete missing fixture: ${file}`);
        changes.push({ file, action: 'delete' });
      } else {
        changes.push({ file, action: files.has(file) ? 'edit' : 'add' });
        files.add(file);
      }
    }
    history.update(JSON.stringify([step, command]));
    return {
      step,
      edits,
      command,
      input: {
        id: step.id,
        lane,
        force: step.force === true,
        history: history.copy().digest('hex'),
        changes,
      },
    };
  });
}

export function assertReplayInputs(suite: Suite, record: Recording): void {
  assert.equal(record.suite, suite.id);
  const expected = replayPlan(suite);
  assert.equal(
    record.steps.length,
    expected.length,
    `Incomplete suite ${suite.id}`,
  );
  for (const [index, { input }] of expected.entries()) {
    const { id, lane, force, history, changes } = record.steps[index]!;
    assert.deepEqual(
      { id, lane, force, history, changes },
      input,
      `Different scenario inputs in ${suite.id}/${input.id}`,
    );
  }
}

// A suite owns one serial Daemon history. Cold controls start with the same
// final inputs and no .limina artifacts, previous memory or Daemon.
export async function replay(
  suite: Suite,
  options: {
    cold: boolean;
    mode?: ReplayMode;
    distribution?: string;
    prewarmMs?: number;
    onStep?: (step: StepRecord, root: string) => void;
  },
): Promise<Recording> {
  const { workload } = suite;
  const distribution = options.distribution ?? localDistribution;
  const mode = options.mode ?? 'daemon';
  const isUseDaemon = mode === 'daemon';
  const { prewarmMs } = options;
  assert.ok(
    isUseDaemon || prewarmMs === undefined,
    'Prewarm requires a Daemon',
  );
  return withTemporaryDirectory('limina-incremental-', async (temporary) => {
    const directory = realpathSync.native(temporary);
    const root = path.join(directory, 'live');
    const file = createFixturePathResolver(root);
    const files = { ...workload.initial };
    const steps: StepRecord[] = [];
    let lastExitAt = 0;
    await prepare(root, files, workload, distribution);
    try {
      for (const { step, command, edits, input } of replayPlan(suite)) {
        const { lane } = input;
        for (const [name, content] of edits) {
          if (content === null) {
            await rm(file(name));
            delete files[name];
          } else {
            await writeText(file(name), content);
            files[name] = content;
          }
        }
        // Only an edit has a save boundary. Let real background work race or
        // finish during this optional gap. Never infer a hit from the delay.
        const savedAt = edits.length > 0 ? performance.now() : undefined;
        if (savedAt !== undefined && prewarmMs) await wait(prewarmMs);
        const output = path.join(directory, step.id);
        let firstOutputUs: number | undefined;
        let firstResultUs: number | undefined;
        let tail = '';
        const started = performance.now();
        const elapsed = () => Math.round((performance.now() - started) * 1000);
        const run = await invoke(
          distribution,
          root,
          [...command, '--trace-incremental', '--profile-output', output],
          isUseDaemon,
          (chunk) => {
            if (firstResultUs !== undefined) return;
            const text = tail + stripVTControlCharacters(chunk);
            if (text.trim()) firstOutputUs ??= elapsed();
            // A startup banner is feedback, but not a task result. Keep
            // results optional for early exits and silent commands.
            if (/^\s*\[(?:pass|fail|skip|error)\]/mu.test(text))
              firstResultUs = elapsed();
            tail = text.slice(text.lastIndexOf('\n') + 1).slice(0, 32);
          },
          prewarmMs !== undefined,
        );
        const wallUs = elapsed();
        const exit =
          isUseDaemon && prewarmMs !== undefined
            ? lastExit(endpoint(root))
            : undefined;
        const retirement =
          exit && exit.at > lastExitAt
            ? exit.trigger
              ? (`incompatible.${exit.trigger}` as const)
              : exit.reason
            : undefined;
        if (exit) lastExitAt = exit.at;
        const capture = {
          prewarmMs,
          firstOutputUs,
          ...(savedAt !== undefined && {
            saveToLaunchUs: Math.round((started - savedAt) * 1000),
          }),
          ...(retirement && { retirement }),
          firstResultUs,
          ...(await cacheFootprint(root)),
        };
        const verdict = await result(root, lane, run);
        const names = await readdir(output);
        assert.equal(names.length, 1, `${suite.id}/${step.id}: ${run.stderr}`);
        const raw = await readFile(path.join(output, names[0]!), 'utf8');
        const profile = traceProfile.parse(JSON.parse(raw));
        assert.equal(names[0], `${profile.invocation.id}.json`);
        const cold = options.cold
          ? await coldControl(distribution, workload, files, lane, step)
          : undefined;
        const record: StepRecord = {
          ...input,
          mode,
          wallUs,
          capture,
          verdict,
          cold,
          profile,
        };
        steps.push(record);
        options.onStep?.(record, root);
      }
      return { version: 1, suite: suite.id, steps };
    } finally {
      if (isUseDaemon) {
        if (
          files['limina.config.mjs'] !== workload.initial['limina.config.mjs']
        )
          await writeText(
            file('limina.config.mjs'),
            workload.initial['limina.config.mjs']!,
          );
        const stop = await invoke(
          distribution,
          root,
          ['daemon', 'stop', '--json'],
          true,
          undefined,
          prewarmMs !== undefined,
        );
        assert.equal(stop.code, 0, stop.stderr);
        await rm(`${endpoint(root).file}.exit`, { force: true });
      }
    }
  });
}
