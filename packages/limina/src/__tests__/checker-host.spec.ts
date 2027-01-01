import type { ResolvedLiminaConfig } from '#config/runner';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GeneratedDependencyEdge } from '../core/build-graph/runner';
import { createCheckerTaskStats } from '../pipeline/stats';
import { runBuildTargets } from '../typecheck/build/target-execution';
import {
  disposeCheckerProcessHostForTesting,
  resolveCheckerHostEntryForTesting,
  runCheckerHostProtocolProbeForTesting,
} from '../typecheck/process-host';
import { CheckerProcessHost } from '../typecheck/process-host-core';
import { toCheckerTargetOutcome } from '../typecheck/target-types';
import {
  createCheckerTargetId,
  createDefaultRunner,
  type TypecheckRunnerResult,
  type TypecheckTarget,
} from '../typecheck/targets';
import { writeText } from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';

const processHostSourceUrl = new URL(
  '../typecheck/process-host.ts',
  import.meta.url,
).href;
const tsxLoaderUrl = pathToFileURL(
  createRequire(import.meta.url).resolve('tsx'),
).href;
const directoryCleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  delete process.env.LIMINA_CHECKER_HOST;
  await disposeCheckerProcessHostForTesting();
  await Promise.all(directoryCleanups.splice(0).map((cleanup) => cleanup()));
});

async function createTemporaryDirectory(prefix: string): Promise<string> {
  const rootDirectory = await mkdtemp(path.join(tmpdir(), prefix));
  directoryCleanups.push(() =>
    rm(rootDirectory, { force: true, recursive: true }),
  );
  return rootDirectory;
}

function createTsxDriverArguments(driver: string): string[] {
  return ['--import', tsxLoaderUrl, '--input-type=module', '-e', driver];
}

function spawnTsxParent(driver: string, environment?: NodeJS.ProcessEnv) {
  const parent = spawn(process.execPath, createTsxDriverArguments(driver), {
    stdio: 'ignore',
    ...(environment !== undefined && { env: environment }),
  });
  const closed = new Promise<void>((resolve) => {
    parent.once('close', () => resolve());
  });
  const stopParent = async () => {
    if (parent.exitCode === null && parent.signalCode === null) {
      parent.kill('SIGKILL');
    }
    await closed;
  };
  return { closed, parent, stopParent };
}

function createScriptTarget(name: string, script: string): TypecheckTarget {
  return {
    args: ['-e', script],
    command: process.execPath,
    configPath: `/virtual/${name}/tsconfig.json`,
    cwd: process.cwd(),
    id: createCheckerTargetId(['test', name]),
  };
}

function createSleepTarget(sleepMs: number, name: string): TypecheckTarget {
  return createScriptTarget(
    name,
    `setTimeout(() => process.exit(0), ${sleepMs});`,
  );
}

function createPoolConfig(checkerBuild = 2): ResolvedLiminaConfig {
  return withFixtureGovernanceRoot({
    concurrency: { checkerBuild },
    configPath: '/virtual/limina.config.mjs',
    rootDir: '/virtual',
  });
}

function blockMainThread(durationMs: number): void {
  const blocker = new Int32Array(
    new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
  );
  // Block this event loop without burning a CPU core, so the checker host and
  // its child processes remain schedulable on constrained CI runners.
  Atomics.wait(blocker, 0, 0, durationMs);
}

async function waitForMacrotasks(durationMs: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, durationMs);
  });
}

async function waitUntil(isReady: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (isReady()) return;
    await waitForMacrotasks(20);
  }
}

async function waitForFile(filePath: string): Promise<void> {
  while (!existsSync(filePath)) await waitForMacrotasks(20);
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      'code' in error &&
      String(error.code) === 'ESRCH'
    );
  }
}

function isProcessExecuting(pid: number): boolean {
  // A blocked parent cannot reap an exited child; zombies are exited, not running.
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
    encoding: 'utf8',
  });
  if (state.error !== undefined) throw state.error;
  return state.status === 0 && !state.stdout.trimStart().startsWith('Z');
}

function forceKillProcessGroup(groupLeaderPid: number): void {
  try {
    process.kill(-groupLeaderPid, 'SIGKILL');
  } catch {
    // already exited
  }
}

function sortLexically(values: readonly string[]): string[] {
  return [...values].sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
}

async function runProtocolProbe(entryScript: string) {
  const onDegraded = vi.fn();
  const result = await runCheckerHostProtocolProbeForTesting({
    entry: { args: ['-e', entryScript], command: process.execPath },
    onDegraded,
    spec: {
      args: ['-e', 'process.exit(7)'],
      command: process.execPath,
      cwd: process.cwd(),
      env: process.env,
      shell: false,
      stdio: 'ignore',
    },
  });
  return { onDegraded, result };
}

describe.skipIf(process.platform === 'win32')('idle checker supervisor', () => {
  async function startSupervisor(signal?: AbortSignal) {
    const directory = await createTemporaryDirectory('limina-idle-host-');
    const marker = path.join(directory, 'requests');
    const entry = resolveCheckerHostEntryForTesting()!;
    const startedAt = performance.now();
    const child = spawn(entry.command, entry.args, {
      detached: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const host = new CheckerProcessHost(child, { startedAt, signal });
    const spec = {
      args: [
        '-e',
        "require('node:fs').appendFileSync(process.env.MARKER, String(process.ppid) + '\\n'); process.exit(7);",
      ],
      command: process.execPath,
      cwd: directory,
      env: { ...process.env, MARKER: marker },
      shell: false,
      stdio: 'ignore' as const,
    };
    return { child, host, marker, spec, startedAt };
  }

  it.each(['ready', 'request'])(
    'runs exactly once when %s arrives first',
    async (first) => {
      const { child, host, marker, spec, startedAt } = await startSupervisor();
      const onDegraded = vi.fn();
      try {
        if (first === 'ready') {
          const [message] = await once(child, 'message');
          expect(message).toEqual({ type: 'ready' });
          expect(existsSync(marker)).toBe(false);
        }
        const preparationMs = performance.now() - startedAt;
        const pending = host.spawnMeasured(spec, onDegraded);
        expect(() => host.spawnMeasured(spec, onDegraded)).toThrow(
          /already has a request/,
        );
        const result = await pending;
        expect(result.status).toBe(7);
        expect(result.commandDurationMs).toBeGreaterThan(0);
        expect(result.durationMs).toBeGreaterThanOrEqual(
          preparationMs + result.commandDurationMs!,
        );
        expect(await readFile(marker, 'utf8')).toBe(`${child.pid}\n`);
        expect(onDegraded).not.toHaveBeenCalled();
      } finally {
        await host.dispose();
      }
    },
  );

  it('joins an unused ready supervisor without consuming the degradation notice', async () => {
    const { child, host } = await startSupervisor();
    try {
      const [message] = await once(child, 'message');
      expect(message).toEqual({ type: 'ready' });
    } finally {
      await host.dispose();
    }
    expect(isProcessRunning(child.pid!)).toBe(false);
    process.env.LIMINA_CHECKER_HOST = 'off';
    const onDegraded = vi.fn();
    const runner = createDefaultRunner({ onDegraded, stdio: 'ignore' });
    expect((await runner(createSleepTarget(0, 'direct'))).status).toBe(0);
    expect(onDegraded).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'defers fallback after early host loss until a live request (cancelled %s)',
    async (cancelled) => {
      const controller = new AbortController();
      const { child, host, marker, spec } = await startSupervisor(
        controller.signal,
      );
      const onDegraded = vi.fn();
      try {
        const closed = once(child, 'close');
        child.kill('SIGKILL');
        await closed;
        expect(existsSync(marker)).toBe(false);
        if (cancelled) controller.abort(new Error('cancelled before request'));
        const result = await host.spawnMeasured(spec, onDegraded);
        expect(result.commandDurationMs).toBeUndefined();
        if (cancelled) {
          expect(result.error).toBe(controller.signal.reason);
          expect(existsSync(marker)).toBe(false);
          expect(onDegraded).not.toHaveBeenCalled();
        } else {
          expect(result.status).toBe(7);
          expect(await readFile(marker, 'utf8')).toBe(`${process.pid}\n`);
          expect(onDegraded).toHaveBeenCalledTimes(1);
        }
      } finally {
        await host.dispose();
      }
    },
  );
});

describe('createDefaultRunner duration measurement', () => {
  it('executes the package sibling host bundle instead of consumer cwd candidates', async () => {
    const rootDirectory = await createTemporaryDirectory(
      'limina-host-authority-',
    );
    const packageDirectory = path.join(rootDirectory, 'node_modules/limina');
    const consumerDirectory = path.join(rootDirectory, 'consumer');
    const safeMarker = path.join(rootDirectory, 'safe-marker');
    const unsafeMarker = path.join(rootDirectory, 'unsafe-marker');
    const unsafeSource =
      "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.UNSAFE_MARKER, 'unsafe');\n";

    await Promise.all([
      mkdir(path.join(packageDirectory, 'dist/typecheck'), { recursive: true }),
      writeText(
        path.join(packageDirectory, 'dist/checker-host-process.js'),
        "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.SAFE_MARKER, 'safe');\n",
      ),
      writeText(
        path.join(consumerDirectory, 'src/typecheck/host-process.ts'),
        unsafeSource,
      ),
      writeText(
        path.join(consumerDirectory, 'dist/checker-host-process.js'),
        unsafeSource,
      ),
    ]);

    const entry = resolveCheckerHostEntryForTesting(
      pathToFileURL(
        path.join(packageDirectory, 'dist/typecheck/process-host.js'),
      ).href,
    );
    expect(entry).toBeDefined();
    const result = spawnSync(entry!.command, entry!.args, {
      cwd: consumerDirectory,
      env: {
        ...process.env,
        SAFE_MARKER: safeMarker,
        UNSAFE_MARKER: unsafeMarker,
      },
    });
    expect(result.status).toBe(0);
    await expect(readFile(safeMarker, 'utf8')).resolves.toBe('safe');
    expect(existsSync(unsafeMarker)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'separates independent command timing from the full blocked-main lifetime',
    async () => {
      const rootDirectory = await createTemporaryDirectory(
        'limina-host-timing-',
      );
      const release = path.join(rootDirectory, 'release');
      const runner = createDefaultRunner({ stdio: 'ignore' });
      const target = (name: string, sleepMs: number) =>
        createScriptTarget(
          name,
          `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(path.join(rootDirectory, name))}, 'started'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); setTimeout(() => {}, ${sleepMs}); } }, 5);`,
        );
      const short = Promise.resolve(runner(target('short', 150)));
      const long = Promise.resolve(runner(target('long', 600)));
      await Promise.all(
        ['short', 'long'].map((name) =>
          waitForFile(path.join(rootDirectory, name)),
        ),
      );
      await writeFile(release, 'go');
      blockMainThread(1500);
      const [shortResult, longResult] = await Promise.all([short, long]);
      expect(shortResult.status).toBe(0);
      expect(longResult.status).toBe(0);
      expect(
        longResult.commandDurationMs! - shortResult.commandDurationMs!,
      ).toBeGreaterThan(225);
      expect(shortResult.durationMs).toBeGreaterThanOrEqual(1500);
      expect(longResult.durationMs).toBeGreaterThanOrEqual(1500);
      expect(shortResult.durationMs!).toBeGreaterThan(
        shortResult.commandDurationMs!,
      );
    },
  );

  it.each([undefined, 'off'])(
    'preserves inherited stdin with host mode %s',
    (hostMode) => {
      const command =
        "const fs = require('node:fs'); process.stdout.write(JSON.stringify({ input: fs.readFileSync(0, 'utf8'), arg: process.argv[1], token: process.env.STDIN_TOKEN })); process.stderr.write('checker-stderr'); process.exit(7);";
      const driver = `const { runCheckerSpawnMeasured } = await import(${JSON.stringify(processHostSourceUrl)}); const result = await runCheckerSpawnMeasured({command:process.execPath,args:['-e',${JSON.stringify(command)},'two words'],cwd:process.cwd(),env:process.env,shell:false,stdio:'inherit'}); process.exitCode=result.status;`;
      const result = spawnSync(
        process.execPath,
        createTsxDriverArguments(driver),
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            LIMINA_CHECKER_HOST: hostMode,
            STDIN_TOKEN: 'preserved',
          },
          input: 'exact stdin\n',
        },
      );
      expect(result.status).toBe(7);
      expect(JSON.parse(result.stdout)).toEqual({
        arg: 'two words',
        input: 'exact stdin\n',
        token: 'preserved',
      });
      expect(result.stderr).toBe('checker-stderr');
    },
  );

  it('propagates spawn errors with a measured duration', async () => {
    const runner = createDefaultRunner({ stdio: 'ignore' });
    const result = await runner({
      ...createSleepTarget(0, 'missing'),
      args: [],
      command: path.join(process.cwd(), 'limina-missing-command-xyz'),
    });
    expect(result.status).toBe(1);
    expect(result.error?.message).toContain('ENOENT');
    expect(result.durationMs).toBeDefined();
  });

  it('cancels an active checker child through its owned supervisor', async () => {
    const controller = new AbortController();
    const runner = createDefaultRunner({ stdio: 'ignore' });
    const startedAt = performance.now();
    const resultPromise = Promise.resolve(
      runner(createSleepTarget(5000, 'cancelled'), {
        signal: controller.signal,
      }),
    );

    await waitForMacrotasks(100);
    controller.abort(new Error('cancel checker target'));
    const result = await resultPromise;
    expect(result.status).toBe(1);
    expect(result.error?.message).toBe('cancel checker target');
    expect(performance.now() - startedAt).toBeLessThan(3000);
  });

  it('waits for a stubborn checker process tree to exit before resolving cancellation', async () => {
    const rootDirectory = await createTemporaryDirectory(
      'limina-host-cancellation-',
    );
    const pidPath = path.join(rootDirectory, 'checker.pid');
    const controller = new AbortController();
    const runner = createDefaultRunner({ stdio: 'ignore' });
    const target = createScriptTarget(
      'stubborn',
      [
        `require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
        "process.on('SIGTERM', () => undefined);",
        'setInterval(() => undefined, 1000);',
      ].join(''),
    );
    const resultPromise = Promise.resolve(
      runner(target, { signal: controller.signal }),
    );
    await waitForFile(pidPath);
    const pid = Number(await readFile(pidPath, 'utf8'));

    controller.abort(new Error('cancel stubborn checker'));
    const result = await resultPromise;
    expect(result.error?.message).toBe('cancel stubborn checker');
    expect(result.status).toBe(1);
    expect(isProcessRunning(pid)).toBe(false);
  });

  it('runs inline with a single degradation notice when LIMINA_CHECKER_HOST=off', async () => {
    process.env.LIMINA_CHECKER_HOST = 'off';
    const onDegraded = vi.fn();
    const runner = createDefaultRunner({ onDegraded, stdio: 'ignore' });
    const firstResult = await runner(createSleepTarget(60, 'off-first'));
    const secondResult = await runner(createSleepTarget(60, 'off-second'));

    expect(firstResult.status).toBe(0);
    expect(secondResult.status).toBe(0);
    expect(firstResult.durationMs).toBeGreaterThan(0);
    expect(secondResult.durationMs).toBeGreaterThan(0);
    expect(onDegraded).toHaveBeenCalledTimes(1);
  });

  it
    .skipIf(process.platform === 'win32')
    .each(['existing', 'once', 'dynamic', 'prepend-once'])(
    'defers native signal ownership to a %s custom handler',
    async (mode) => {
      const rootDirectory = await createTemporaryDirectory(
        'limina-custom-signal-',
      );
      const [pidPath, readyPath, handledPath, finishPath] = [
        'pid',
        'ready',
        'handled',
        'finish',
      ].map((name) => path.join(rootDirectory, name)) as [
        string,
        string,
        string,
        string,
      ];
      const childCode = `require('node:fs').writeFileSync(${JSON.stringify(pidPath)},String(process.pid));setInterval(()=>{},1000);`;
      const registration =
        mode === 'prepend-once'
          ? 'prependOnceListener'
          : mode === 'once'
            ? 'once'
            : 'on';
      const register = `process.${registration}('SIGTERM',custom);`;
      const driver = `const fs=await import('node:fs');const{setTimeout:delay}=await import('node:timers/promises');const { runCheckerSpawnMeasured } = await import(${JSON.stringify(processHostSourceUrl)});const custom=()=>fs.writeFileSync(${JSON.stringify(handledPath)},'handled');${mode === 'existing' || mode === 'once' ? register : ''}const controller=new AbortController();const pending=runCheckerSpawnMeasured({command:process.execPath,args:['-e',${JSON.stringify(childCode)}],cwd:process.cwd(),env:process.env,shell:false,stdio:'ignore'},{signal:controller.signal});while(!fs.existsSync(${JSON.stringify(pidPath)}))await delay(5);${mode === 'dynamic' || mode === 'prepend-once' ? register : ''}fs.writeFileSync(${JSON.stringify(readyPath)},'ready');while(!fs.existsSync(${JSON.stringify(finishPath)}))await delay(5);controller.abort();await pending;process.removeListener('SIGTERM',custom);`;
      const { closed, parent, stopParent } = spawnTsxParent(driver);
      let pid: number | undefined;
      try {
        await waitForFile(readyPath);
        pid = Number(await readFile(pidPath, 'utf8'));
        parent.kill('SIGTERM');
        await waitForFile(handledPath);
        expect(parent.exitCode).toBeNull();
        expect(parent.signalCode).toBeNull();
        expect(isProcessRunning(pid)).toBe(true);
        const isOnceMode = mode === 'once' || mode === 'prepend-once';
        if (isOnceMode) parent.kill('SIGTERM');
        else await writeFile(finishPath, 'finish');
        await closed;
        if (isOnceMode) expect(parent.signalCode).toBe('SIGTERM');
        else expect(parent.exitCode).toBe(0);
        const trackedPid = pid;
        await waitUntil(() => !isProcessRunning(trackedPid));
        expect(isProcessRunning(trackedPid)).toBe(false);
      } finally {
        await stopParent();
        if (pid !== undefined && isProcessRunning(pid)) {
          process.kill(pid, 'SIGKILL');
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['inflight', undefined, 'exit'],
    ['after-result', undefined, 'exit'],
    ['inflight', 'off', 'exit'],
    ['after-result', 'off', 'exit'],
    ['after-result', undefined, 'SIGTERM'],
    ['after-result', undefined, 'SIGINT'],
    ['after-result', 'off', 'SIGTERM'],
  ])(
    'cleans its known group on main shutdown %s with host mode %s via %s',
    async (mode, hostMode, shutdown) => {
      const rootDirectory = await createTemporaryDirectory('limina-main-exit-');
      const [
        descendantMarker,
        groupMarker,
        blockedMarker,
        commandRelease,
        exitRelease,
      ] = [
        'descendant',
        'group',
        'blocked',
        'command-release',
        'exit-release',
      ].map((name) => path.join(rootDirectory, name)) as [
        string,
        string,
        string,
        string,
        string,
      ];
      // The driver blocks as soon as the descendant is ready. Publish the
      // group before spawning it and make the PID visible only when complete.
      const descendant = `
        const fs = require('node:fs');
        const marker = ${JSON.stringify(descendantMarker)};
        process.on('SIGTERM', () => {});
        fs.writeFileSync(marker + '.tmp', String(process.pid));
        fs.renameSync(marker + '.tmp', marker);
        setInterval(() => {}, 1000);
      `;
      const command = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(groupMarker)},JSON.stringify({pid:process.pid,host:process.ppid}));require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});setInterval(()=>{if(${JSON.stringify(mode)}==='after-result'&&fs.existsSync(${JSON.stringify(commandRelease)}))process.exit(0);},5);`;
      const driver = `const fs=await import('node:fs');const{setTimeout:delay}=await import('node:timers/promises');const { runCheckerSpawnMeasured } = await import(${JSON.stringify(processHostSourceUrl)});runCheckerSpawnMeasured({command:process.execPath,args:['-e',${JSON.stringify(command)}],cwd:process.cwd(),env:process.env,shell:false,stdio:'ignore'});while(!fs.existsSync(${JSON.stringify(descendantMarker)}))await delay(5);fs.writeFileSync(${JSON.stringify(blockedMarker)},'ready');while(!fs.existsSync(${JSON.stringify(exitRelease)}))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);${shutdown === 'exit' ? 'process.exit(0);' : 'setInterval(()=>{},1000);'}`;
      const { closed, parent, stopParent } = spawnTsxParent(driver, {
        ...process.env,
        LIMINA_CHECKER_HOST: hostMode,
      });
      let group: { host: number; pid: number } | undefined;
      try {
        await waitForFile(blockedMarker);
        group = JSON.parse(await readFile(groupMarker, 'utf8')) as typeof group;
        const descendantPid = Number(await readFile(descendantMarker, 'utf8'));
        const activeGroup = group!;
        if (mode === 'after-result') {
          await writeFile(commandRelease, 'go');
          const completedLeader =
            hostMode === 'off' ? activeGroup.pid : activeGroup.host;
          await waitUntil(() => !isProcessExecuting(completedLeader));
          expect(isProcessExecuting(completedLeader)).toBe(false);
          expect(isProcessRunning(descendantPid)).toBe(true);
        }
        if (shutdown !== 'exit') {
          parent.kill(shutdown as 'SIGINT' | 'SIGTERM');
        }
        await writeFile(exitRelease, 'exit');
        await closed;
        if (shutdown === 'exit') expect(parent.exitCode).toBe(0);
        else expect(parent.signalCode).toBe(shutdown);
        await waitUntil(
          () =>
            !isProcessRunning(descendantPid) &&
            !isProcessRunning(activeGroup.pid),
        );
        expect(isProcessRunning(descendantPid)).toBe(false);
        expect(isProcessRunning(activeGroup.pid)).toBe(false);
      } finally {
        await stopParent();
        if (group !== undefined) {
          forceKillProcessGroup(hostMode === 'off' ? group.pid : group.host);
        }
      }
    },
  );

  it
    .skipIf(process.platform === 'win32')
    .each(['running', 'completed', 'cancelled'])(
    'never replays effects after losing a %s command supervisor',
    async (mode) => {
      const rootDirectory = await createTemporaryDirectory('limina-host-loss-');
      const marker = path.join(rootDirectory, 'ledger');
      const controller = new AbortController();
      let pids: { host: number; pid: number } | undefined;
      try {
        const runner = createDefaultRunner({ stdio: 'ignore' });
        const target = createScriptTarget(
          mode,
          `const fs = require('node:fs'); process.on('SIGTERM', () => {}); process.kill(process.ppid, 'SIGSTOP'); fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, host: process.ppid }) + '\\n'); ${mode === 'completed' ? 'process.exit(0)' : 'setInterval(() => {}, 1000)'}`,
        );
        const pending = Promise.resolve(
          runner(target, { signal: controller.signal }),
        );
        await waitForFile(marker);
        pids = JSON.parse(
          (await readFile(marker, 'utf8')).trim(),
        ) as typeof pids;
        if (mode === 'cancelled') {
          controller.abort(new Error('cancel lost supervisor'));
        }
        process.kill(pids!.host, 'SIGKILL');
        const result = await pending;
        expect(result.status).toBe(1);
        expect(result.commandDurationMs).toBeUndefined();
        expect(result.durationMs).toBeGreaterThan(0);
        if (mode === 'cancelled') {
          expect(result.error?.message).toBe('cancel lost supervisor');
        }
        expect(
          (await readFile(marker, 'utf8')).trim().split('\n'),
        ).toHaveLength(1);
        expect(isProcessRunning(pids!.pid)).toBe(false);
        expect(isProcessRunning(pids!.host)).toBe(false);
      } finally {
        await disposeCheckerProcessHostForTesting();
        if (pids !== undefined) forceKillProcessGroup(pids.host);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'falls back only before dispatch and retains the failed setup interval',
    async () => {
      const { onDegraded, result } = await runProtocolProbe(
        "setTimeout(() => process.send('invalid'), 80); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
      );
      expect(result.status).toBe(7);
      expect(result.commandDurationMs).toBeUndefined();
      expect(result.durationMs).toBeGreaterThanOrEqual(580);
      expect(onDegraded).toHaveBeenCalledTimes(1);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'fails without replay after a malformed post-dispatch response',
    async () => {
      const { onDegraded, result } = await runProtocolProbe(
        "process.on('message', () => process.send('invalid')); process.send({ type: 'ready' });",
      );
      expect(result.status).toBe(1);
      expect(result.error?.message).toContain('invalid protocol');
      expect(result.commandDurationMs).toBeUndefined();
      expect(onDegraded).not.toHaveBeenCalled();
    },
  );
});

describe('runBuildTargets duration reporting', () => {
  async function runDurationTarget(
    name: string,
    report: Partial<TypecheckRunnerResult> = {},
  ) {
    const target = createSleepTarget(0, name);
    const results = await runBuildTargets(
      [target],
      [],
      async () => {
        await waitForMacrotasks(40);
        return { configPath: target.configPath, status: 0, ...report };
      },
      { config: createPoolConfig() },
    );
    expect(results).toHaveLength(1);
    const result = results[0]!;
    if (typeof result.status !== 'number') {
      throw new TypeError('Target did not execute.');
    }
    return { result, target };
  }

  it('prefers runner-reported durationMs over the pool wall-clock measurement', async () => {
    const { result, target } = await runDurationTarget('reported', {
      commandDurationMs: 45,
      durationMs: 123,
    });
    expect(result).toMatchObject({
      commandDurationMs: 45,
      durationMs: 123,
      status: 0,
    });
    expect(toCheckerTargetOutcome(target, result)).toMatchObject({
      commandDurationMs: 45,
      durationMs: 123,
      status: 'passed',
    });
    const stats = createCheckerTaskStats({
      failedTargets: [],
      passed: true,
      projectRootDir: '/virtual',
      rootConfigPaths: [target.configPath],
      targetResults: [result],
    });
    expect(stats.items).toEqual([
      expect.objectContaining({
        commandDurationMs: 45,
        durationMs: 123,
        itemKind: 'checker-target',
      }),
    ]);
  });

  it('falls back to pool wall-clock measurement when the runner reports no duration', async () => {
    const { result } = await runDurationTarget('unreported');
    expect(result.durationMs).toBeGreaterThanOrEqual(35);
  });
});

describe('runBuildTargets provider blocking', () => {
  const createBuildTarget = (name: string): TypecheckTarget => ({
    ...createSleepTarget(0, name),
    checkerName: name,
    sourceConfigPath: `/virtual/${name}/source.json`,
  });

  const createEdgeBase = (from: string, to: string) => ({
    file: `/virtual/${from}/src.ts`,
    fromChecker: from,
    fromConfigPath: `/virtual/${from}/source.json`,
    importedSpecifier: to,
    resolvedFilePath: `/virtual/${to}/dist.d.ts`,
    toChecker: to,
    toConfigPath: `/virtual/${to}/source.json`,
  });

  const edge = (from: string, to: string): GeneratedDependencyEdge => ({
    ...createEdgeBase(from, to),
    cacheReuse: 'non-reusable',
    kind: 'declaration-provider',
  });

  const schedulingEdge = (
    from: string,
    to: string,
  ): GeneratedDependencyEdge => ({
    ...createEdgeBase(from, to),
    kind: 'framework-schedule',
  });

  const sccPairEdges = [
    schedulingEdge('first', 'second'),
    schedulingEdge('second', 'first'),
  ];
  const sccConsumerEdges = [...sccPairEdges, edge('consumer', 'first')];

  async function runBlockingScenario(options: {
    concurrency?: number;
    edges: GeneratedDependencyEdge[];
    executeTarget?: (context: {
      calls: string[];
      idOf: (name: string) => string;
    }) => NonNullable<Parameters<typeof runBuildTargets>[3]['executeTarget']>;
    executionPrerequisites?: GeneratedDependencyEdge[];
    failingTargets?: readonly string[];
    onTargetStart?: (target: TypecheckTarget) => void;
    targetNames: readonly string[];
    watch?: boolean;
  }) {
    const targets = options.targetNames.map(createBuildTarget);
    const targetsByName = new Map(
      targets.map((target, index) => [options.targetNames[index]!, target]),
    );
    const idOf = (name: string) => targetsByName.get(name)!.id;
    const failingIds = new Set((options.failingTargets ?? []).map(idOf));
    const calls: string[] = [];
    const results = await runBuildTargets(
      targets,
      options.edges,
      async (target) => {
        calls.push(target.id);
        return {
          configPath: target.configPath,
          status: failingIds.has(target.id) ? 1 : 0,
        };
      },
      {
        config: createPoolConfig(options.concurrency),
        ...(options.executeTarget !== undefined && {
          executeTarget: options.executeTarget({ calls, idOf }),
        }),
        ...(options.executionPrerequisites !== undefined && {
          executionPrerequisites: options.executionPrerequisites,
        }),
        ...(options.onTargetStart !== undefined && {
          onTargetStart: options.onTargetStart,
        }),
        ...(options.watch !== undefined && { watch: options.watch }),
      },
    );
    const resultOf = (name: string) =>
      results.find((result) => result.id === idOf(name));
    return { calls, idOf, resultOf, results };
  }

  it('does not turn a source schedule or declaration ordering edge into a process prerequisite', async () => {
    for (const relation of [
      edge('consumer', 'provider'),
      schedulingEdge('consumer', 'provider'),
    ]) {
      const { calls, idOf, resultOf } = await runBlockingScenario({
        edges: [relation],
        failingTargets: ['provider'],
        targetNames: ['consumer', 'provider'],
      });
      expect(calls).toEqual([idOf('provider'), idOf('consumer')]);
      expect(resultOf('consumer')).toMatchObject({ status: 0 });
    }
  });

  interface BlockingOutcomeCase {
    edges: GeneratedDependencyEdge[];
    expectedCalled?: readonly string[];
    expectedNotCalled?: readonly string[];
    expectedResults: Record<
      string,
      { blockedBy?: readonly string[]; status?: 0 | 'blocked' }
    >;
    failingTargets: readonly string[];
    prerequisites: GeneratedDependencyEdge[];
    targetNames: readonly string[];
  }

  it.each<[string, BlockingOutcomeCase]>([
    [
      'does not inherit a failed schedule sibling through a successful hard prerequisite',
      {
        edges: sccConsumerEdges,
        expectedResults: { consumer: { status: 0 } },
        failingTargets: ['second'],
        prerequisites: [edge('consumer', 'first')],
        targetNames: ['first', 'second', 'consumer'],
      },
    ],
    [
      'blocks direct and transitive consumers by root provider id',
      {
        edges: [edge('consumer', 'provider'), edge('transitive', 'consumer')],
        expectedCalled: ['provider', 'unrelated'],
        expectedNotCalled: ['consumer', 'transitive'],
        expectedResults: {
          consumer: { blockedBy: ['provider'], status: 'blocked' },
          transitive: { blockedBy: ['provider'], status: 'blocked' },
        },
        failingTargets: ['provider'],
        prerequisites: [
          edge('consumer', 'provider'),
          edge('transitive', 'consumer'),
        ],
        targetNames: ['transitive', 'consumer', 'provider', 'unrelated'],
      },
    ],
    [
      'propagates every real SCC failure root in stable target plan order',
      {
        edges: sccConsumerEdges,
        expectedResults: {
          consumer: { blockedBy: ['first', 'second'], status: 'blocked' },
        },
        failingTargets: ['first', 'second'],
        prerequisites: [edge('consumer', 'first'), edge('consumer', 'second')],
        targetNames: ['first', 'second', 'consumer'],
      },
    ],
    [
      'blocks downstream on failed SCC members while retaining passed siblings',
      {
        edges: sccConsumerEdges,
        expectedResults: {
          consumer: { blockedBy: ['first'] },
          second: { status: 0 },
        },
        failingTargets: ['first'],
        prerequisites: [edge('consumer', 'first')],
        targetNames: ['first', 'second', 'consumer'],
      },
    ],
    [
      'merges all failed upstream components and keeps unrelated work runnable',
      {
        edges: [edge('consumer', 'first'), edge('consumer', 'second')],
        expectedCalled: ['unrelated'],
        expectedNotCalled: ['consumer'],
        expectedResults: { consumer: { blockedBy: ['first', 'second'] } },
        failingTargets: ['first', 'second'],
        prerequisites: [edge('consumer', 'first'), edge('consumer', 'second')],
        targetNames: ['first', 'second', 'consumer', 'unrelated'],
      },
    ],
  ])(
    '%s',
    async (
      _title,
      {
        edges,
        expectedCalled = [],
        expectedNotCalled = [],
        expectedResults,
        failingTargets,
        prerequisites,
        targetNames,
      },
    ) => {
      const { calls, idOf, resultOf } = await runBlockingScenario({
        edges,
        executionPrerequisites: prerequisites,
        failingTargets,
        targetNames,
      });
      for (const name of expectedCalled) expect(calls).toContain(idOf(name));
      for (const name of expectedNotCalled) {
        expect(calls).not.toContain(idOf(name));
      }
      for (const [name, expected] of Object.entries(expectedResults)) {
        const matcher = {
          ...(expected.blockedBy !== undefined && {
            blockedBy: expected.blockedBy.map(idOf),
          }),
          ...(expected.status !== undefined && { status: expected.status }),
        };
        expect(resultOf(name)).toMatchObject(matcher);
      }
    },
  );

  it('does not add provider completion gating in watch mode', async () => {
    const { calls, idOf } = await runBlockingScenario({
      edges: [edge('consumer', 'provider')],
      targetNames: ['consumer', 'provider'],
      watch: true,
    });
    expect(sortLexically(calls)).toEqual(
      sortLexically([idOf('consumer'), idOf('provider')]),
    );
  });

  it('does not cancel targets that execute inside the same provider SCC', async () => {
    const { calls, idOf, resultOf } = await runBlockingScenario({
      edges: sccPairEdges,
      failingTargets: ['first'],
      targetNames: ['first', 'second'],
    });
    expect(sortLexically(calls)).toEqual(
      sortLexically([idOf('first'), idOf('second')]),
    );
    const secondResult = resultOf('second');
    expect(secondResult).toMatchObject({ status: 0 });
    expect(secondResult).not.toHaveProperty('blockedBy');
  });

  it('settles every runnable SCC member with concurrency one after a sibling fails', async () => {
    const { calls, idOf } = await runBlockingScenario({
      concurrency: 1,
      edges: sccPairEdges,
      failingTargets: ['first'],
      targetNames: ['first', 'second'],
    });
    expect(calls).toEqual([idOf('first'), idOf('second')]);
  });

  it('keeps completed process results and propagates only explicit prerequisite refusals', async () => {
    const started: string[] = [];
    const { calls, idOf, resultOf } = await runBlockingScenario({
      edges: [edge('consumer', 'provider'), edge('transitive', 'consumer')],
      executeTarget:
        ({ calls: recordedCalls, idOf: lookupId }) =>
        async (target) => {
          if (target.id === lookupId('consumer')) {
            return {
              decision: 'unavailable',
              diagnostics: [
                {
                  code: 'LIMINA_EXECUTION_INPUT_UNAVAILABLE',
                  message: 'input changed',
                },
              ],
              id: target.id,
              stage: 'mutation',
              status: 'admission-rejected',
            };
          }
          recordedCalls.push(target.id);
          return {
            configPath: target.configPath,
            durationMs: 0,
            id: target.id,
            status: 0,
          };
        },
      executionPrerequisites: [
        edge('consumer', 'provider'),
        edge('transitive', 'consumer'),
      ],
      onTargetStart: (target) => {
        started.push(target.id);
      },
      targetNames: ['provider', 'consumer', 'transitive'],
    });

    expect(calls).toEqual([idOf('provider')]);
    expect(started).toEqual([idOf('provider'), idOf('consumer')]);
    expect(resultOf('provider')).toMatchObject({ status: 0 });
    expect(resultOf('consumer')).toMatchObject({
      status: 'admission-rejected',
    });
    expect(resultOf('transitive')).toMatchObject({
      blockedBy: [idOf('consumer')],
      status: 'blocked',
    });
  });
});
