import { compareCodeUnits } from '#utils/collections';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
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
    name === 'switch'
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

const packageRoot = fileURLToPath(new URL('../../dist/', import.meta.url));
const typescript = path.dirname(
  createRequire(import.meta.url).resolve('typescript/package.json'),
);

async function prepare(
  root: string,
  files: Workload['initial'],
  links: Workload['links'],
) {
  await writeFiles(root, files);
  const file = createFixturePathResolver(root);
  const targets = new Map(
    Object.entries(links).map(([link, target]) => [link, file(target)]),
  );
  targets.set('node_modules/limina', packageRoot);
  targets.set('node_modules/typescript', typescript);
  for (const [link, target] of targets) {
    const destination = file(link);
    await mkdir(path.dirname(destination), { recursive: true });
    await symlink(realpathSync.native(target), destination, 'junction');
  }
}

function invoke(cwd: string, arguments_: string[], shouldUseDaemon: boolean) {
  return runLimina({
    cwd,
    args: arguments_,
    fixtureName: 'incremental',
    env: {
      LIMINA_DAEMON: String(shouldUseDaemon),
      LIMINA_DAEMON_PREWARM: 'false',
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

async function coldControl(
  workload: Workload,
  files: Workload['initial'],
  lane: Lane,
  step: Scenario,
) {
  return withTemporaryDirectory('limina-cold-', async (temporary) => {
    // Match the live workspace depth. Diagnostics for external files contain
    // relative paths, including each parent directory on the way out.
    const root = path.join(realpathSync.native(temporary), 'live');
    await prepare(root, files, workload.links);
    return result(
      root,
      lane,
      await invoke(root, arguments_(lane, step), false),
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
    onStep?: (step: StepRecord) => void;
  },
): Promise<Recording> {
  const { workload } = suite;
  const mode = options.mode ?? 'daemon';
  const isUseDaemon = mode === 'daemon';
  return withTemporaryDirectory('limina-incremental-', async (temporary) => {
    const directory = realpathSync.native(temporary);
    const root = path.join(directory, 'live');
    const file = createFixturePathResolver(root);
    const files = { ...workload.initial };
    const steps: StepRecord[] = [];
    await prepare(root, files, workload.links);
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
        const output = path.join(directory, step.id);
        const started = performance.now();
        const run = await invoke(
          root,
          [...command, '--trace-incremental', '--profile-output', output],
          isUseDaemon,
        );
        const wallUs = Math.round((performance.now() - started) * 1000);
        const verdict = await result(root, lane, run);
        const names = await readdir(output);
        assert.equal(names.length, 1, `${suite.id}/${step.id}: ${run.stderr}`);
        const raw = await readFile(path.join(output, names[0]!), 'utf8');
        const profile = traceProfile.parse(JSON.parse(raw));
        assert.equal(names[0], `${profile.invocation.id}.json`);
        const cold = options.cold
          ? await coldControl(workload, files, lane, step)
          : undefined;
        const record: StepRecord = {
          ...input,
          mode,
          wallUs,
          verdict,
          cold,
          profile,
        };
        steps.push(record);
        options.onStep?.(record);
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
        const stop = await invoke(root, ['daemon', 'stop', '--json'], true);
        assert.equal(stop.code, 0, stop.stderr);
        await rm(`${endpoint(root).file}.exit`, { force: true });
      }
    }
  });
}
