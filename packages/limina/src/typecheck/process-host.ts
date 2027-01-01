import { reserveProcessTree } from '#utils/process-budget';
import { requestSignal } from '#utils/request-signal';
import { type ChildProcess, spawn } from 'node:child_process';
import {
  type InternalProcessEntry,
  resolveInternalProcessEntry,
} from '../execution/internal-process-entry';
import {
  type CheckerHostSpawnMeasurement,
  type CheckerHostSpawnSpec,
  type CheckerOutput,
  createCancelledCheckerMeasurement,
  forwardCheckerOutput,
  spawnAndMeasure,
} from './host-protocol';
import {
  type CheckerHostDegradationListener,
  type CheckerHostOptions,
  CheckerProcessHost,
  notifyCheckerHostDegraded,
  resetCheckerHostDegradationNotice,
} from './process-host-core';

export type { CheckerHostDegradationListener } from './process-host-core';

function resolveCheckerHostEntry(
  moduleUrl: string = import.meta.url,
): InternalProcessEntry | undefined {
  return resolveInternalProcessEntry({
    bundleFileName: 'checker-host-process.js',
    moduleUrl,
    sourceFileName: 'host-process.ts',
    sourceLoader: 'direct',
  });
}

export const resolveCheckerHostEntryForTesting: typeof resolveCheckerHostEntry =
  resolveCheckerHostEntry;
const activeHosts = new Set<CheckerProcessHost>();

export interface PreparedCheckerHost {
  spawnMeasured(
    spec: CheckerHostSpawnSpec,
    onDegraded?: CheckerHostDegradationListener,
  ): Promise<CheckerHostSpawnMeasurement>;
  dispose(): Promise<void>;
}

interface SupervisorOptions extends CheckerHostOptions {
  entry: InternalProcessEntry;
  release?: () => void;
}

function startSupervisor(
  options: SupervisorOptions,
  stdio: CheckerHostSpawnSpec['stdio'],
): PreparedCheckerHost {
  let child: ChildProcess;
  try {
    child = spawn(options.entry.command, options.entry.args, {
      detached: true,
      env: process.env,
      stdio: options.onOutput
        ? ['ignore', 'pipe', 'pipe', 'ipc']
        : [stdio, 'inherit', 'inherit', 'ipc'],
    });
  } catch (error) {
    // Like asynchronous pre-dispatch failures, defer fallback until requested.
    let isClosed = false;
    return {
      async spawnMeasured(spec, onDegraded) {
        if (isClosed)
          throw new Error('Checker supervisor is no longer available.');
        isClosed = true;
        if (options.signal?.aborted)
          return {
            ...createCancelledCheckerMeasurement(options.signal),
            durationMs: performance.now() - options.startedAt,
          };
        notifyCheckerHostDegraded(
          `checker supervisor failed before dispatch: ${String(error)}`,
          onDegraded,
        );
        const result = await spawnAndMeasure(spec, options);
        return { ...result, durationMs: performance.now() - options.startedAt };
      },
      async dispose() {
        isClosed = true;
        options.release?.();
      },
    };
  }
  if (options.onOutput) forwardCheckerOutput(child, options.onOutput);
  const host = new CheckerProcessHost(child, options);
  activeHosts.add(host);
  return {
    spawnMeasured: (spec, onDegraded) => host.spawnMeasured(spec, onDegraded),
    async dispose() {
      try {
        await host.dispose();
      } finally {
        activeHosts.delete(host);
        options.release?.();
      }
    },
  };
}

async function runSupervisor(
  options: SupervisorOptions & {
    spec: CheckerHostSpawnSpec;
    onDegraded?: CheckerHostDegradationListener;
  },
): Promise<CheckerHostSpawnMeasurement> {
  const host = startSupervisor(options, options.spec.stdio);
  try {
    return await host.spawnMeasured(options.spec, options.onDegraded);
  } finally {
    await host.dispose();
  }
}

function isSupervisorDisabled(): boolean {
  return (
    process.env.LIMINA_CHECKER_HOST === 'off' || process.platform === 'win32'
  );
}

export function prepareCheckerHost(
  stdio: CheckerHostSpawnSpec['stdio'],
  onOutput?: CheckerOutput,
): PreparedCheckerHost | undefined {
  // Only run the bundled supervisor ahead of authorization. A source loader
  // or a Node preload could execute additional code during startup.
  if (
    isSupervisorDisabled() ||
    process.env.NODE_OPTIONS ||
    process.execArgv.some((argument) =>
      /^-r|^--(?:import|require|(?:experimental-)?loader)(?:=|$)/u.test(
        argument,
      ),
    )
  )
    return undefined;
  const startedAt = performance.now();
  const entry = resolveCheckerHostEntry();
  if (entry === undefined || entry.args.length !== 1) return undefined;
  let budget: ReturnType<typeof reserveProcessTree>;
  try {
    budget = reserveProcessTree(requestSignal());
  } catch {
    // Leave resource admission to the regular request if it cannot start early.
    return undefined;
  }
  return startSupervisor({ entry, startedAt, ...budget, onOutput }, stdio);
}

export async function runCheckerSpawnMeasured(
  spec: CheckerHostSpawnSpec,
  options: {
    onDegraded?: CheckerHostDegradationListener;
    onWatchReady?: () => void;
    onOutput?: CheckerOutput;
    prepared?: PreparedCheckerHost;
    signal?: AbortSignal;
  } = {},
): Promise<CheckerHostSpawnMeasurement> {
  if (options.signal?.aborted)
    return createCancelledCheckerMeasurement(options.signal);
  // The prepared build owns its budget signal from startup. Requests with
  // their own cancellation lifetime need a supervisor bound to that signal.
  if (options.prepared !== undefined && options.signal === undefined)
    return options.prepared.spawnMeasured(spec, options.onDegraded);
  const startedAt = performance.now();
  const isDisabled = isSupervisorDisabled();
  const entry = isDisabled ? undefined : resolveCheckerHostEntry();
  const owner = requestSignal();
  const signal =
    owner && options.signal
      ? AbortSignal.any([owner, options.signal])
      : (owner ?? options.signal);
  const budget = reserveProcessTree(signal);
  try {
    const launch = {
      signal: budget?.signal ?? signal,
      onChild: budget?.onChild,
      onOutput: options.onOutput,
    };
    if (options.onWatchReady)
      return await spawnAndMeasure(spec, {
        ...launch,
        onWatchReady: options.onWatchReady,
      });
    if (entry !== undefined)
      return await runSupervisor({
        ...options,
        ...launch,
        entry,
        spec,
        startedAt,
      });
    notifyCheckerHostDegraded(
      isDisabled
        ? 'checker supervisor disabled or unavailable on this platform — executing directly'
        : 'checker supervisor entry could not be resolved — executing directly',
      options.onDegraded,
    );
    const result = await spawnAndMeasure(spec, launch);
    return { ...result, durationMs: performance.now() - startedAt };
  } finally {
    budget?.release();
  }
}

export async function runCheckerHostProtocolProbeForTesting(options: {
  entry: { args: readonly string[]; command: string };
  onDegraded?: CheckerHostDegradationListener;
  onProtocolMessage?: (message: unknown) => void;
  signal?: AbortSignal;
  spec: CheckerHostSpawnSpec;
}): Promise<CheckerHostSpawnMeasurement> {
  if (options.signal?.aborted)
    return createCancelledCheckerMeasurement(options.signal);
  return runSupervisor({
    ...options,
    entry: { ...options.entry, args: [...options.entry.args] },
    startedAt: performance.now(),
  });
}

export async function disposeCheckerProcessHostForTesting(): Promise<void> {
  await Promise.all([...activeHosts].map((host) => host.dispose()));
  resetCheckerHostDegradationNotice();
}
