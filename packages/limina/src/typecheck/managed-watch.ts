import { formatErrorMessage, TypecheckLogger } from '../logger';
import { type LiminaPreflightManager, resolvePreflight } from '../preflight';
import { hasTscWatchHandoff } from './managed/tsc-watch';
import { ManagedWatchInputs } from './managed/watch-inputs';
import { resolveTypecheckRunner } from './runner-shared';
import type {
  RunBuildOptions,
  RunBuildResult,
  RunCheckerBuildResult,
} from './runner-types';
import type { TypecheckRunner } from './targets';

interface ActiveWatch {
  controller: AbortController;
  finished: Promise<void>;
  revision: string;
}

function reportWatchFailure(reason: string): void {
  TypecheckLogger.error(
    `Managed watch paused. ${reason}\nWaiting for input changes.`,
  );
}

export async function runBuildWithWatch<
  Options extends RunBuildOptions,
  Result extends RunBuildResult | RunCheckerBuildResult,
>(
  options: Options & { preflight: LiminaPreflightManager },
  build: (options: Options) => Promise<Result>,
): Promise<Result> {
  if (
    !options.watch ||
    options.raw ||
    options.runner ||
    options.providers ||
    options.tscCommand ||
    options.generatedGraphProvider ||
    options.configPath === undefined
  ) {
    return build(options);
  }

  const inputs = new ManagedWatchInputs();
  const done = Promise.withResolvers<Result>();
  const runner = resolveTypecheckRunner(options);
  let active: ActiveWatch | undefined;
  let timer: NodeJS.Timeout | undefined;
  let isClosed = false;
  let requiresRecovery = false;
  let inputVersion = 0;
  let changed = Promise.withResolvers<void>();

  function hasQueuedNewerInputs(version: number): boolean {
    if (version === inputVersion) return false;
    inputs.invalidate();
    clearTimeout(timer);
    changed.resolve();
    return true;
  }

  async function stop(): Promise<void> {
    const previous = active;
    active = undefined;
    if (previous === undefined) return;
    previous.controller.abort();
    await previous.finished;
  }

  function launch(
    signal: AbortSignal,
    isWatchRecovery: boolean,
  ): TypecheckRunner {
    return async (target, runOptions) => {
      if (signal.aborted) return runner(target, { ...runOptions, signal });
      if (!hasTscWatchHandoff(target)) {
        if (isWatchRecovery) requiresRecovery = false;
        return runner(target, { ...runOptions, signal });
      }
      const hasStartupDrift = inputs.captureStartup();
      function onWatchReady(): void {
        if (isClosed) return;
        if (!hasStartupDrift()) {
          if (isWatchRecovery && !signal.aborted) requiresRecovery = false;
          return;
        }
        requiresRecovery = true;
        if (signal.aborted) return;
        inputs.invalidate();
        changed.resolve();
      }
      try {
        return await runner(target, { ...runOptions, signal, onWatchReady });
      } finally {
        if (signal.aborted) onWatchReady();
      }
    };
  }

  async function execute(
    preflight: LiminaPreflightManager,
    signal: AbortSignal,
    version: number,
  ): Promise<void> {
    const isInitial = preflight === options.preflight;
    let result: Result;
    try {
      const isWatchRecovery = requiresRecovery;
      result = await build({
        ...options,
        preflight,
        isWatchRecovery,
        flow: undefined,
        report: { ...options.report, defer: true },
        runner: launch(signal, isWatchRecovery),
      });
    } catch (error) {
      if (signal.aborted || hasQueuedNewerInputs(version)) return;
      if (isInitial) done.reject(error);
      else reportWatchFailure(formatErrorMessage(error));
      return;
    } finally {
      if (!isInitial) preflight.dispose();
      if (active?.controller.signal === signal) active = undefined;
    }
    if (signal.aborted) {
      const failure = result.targetResults?.find(
        ({ error }) => error !== undefined && error !== signal.reason,
      );
      if (failure) done.reject(failure.error);
      return;
    }
    if (
      result.failureKind === 'execution-admission' &&
      hasQueuedNewerInputs(version)
    )
      return;
    if (isInitial || result.passed || result.failureKind === 'process') {
      done.resolve(result);
    } else {
      reportWatchFailure(
        result.problems?.join('\n') ||
          result.failedTargets.map(({ message }) => message).join('\n') ||
          'Checker build failed.',
      );
    }
  }

  async function update(isInitial: boolean): Promise<void> {
    const version = inputVersion;
    let preflight: LiminaPreflightManager | undefined;
    try {
      preflight = isInitial
        ? options.preflight
        : resolvePreflight(options.config, {}, 'checker:build');
      const graph = await preflight.ensureGeneratedGraph();
      const workspace = await preflight.ensureWorkspaceValidated();
      if (hasQueuedNewerInputs(version)) return;
      const revision = graph.artifactPlan.desiredRevision;
      inputs.capture(preflight, graph, workspace.outputRoots);
      if (!requiresRecovery && active?.revision === revision && !graph.changed)
        return;
      await stop();
      if (isClosed) return;
      const controller = new AbortController();
      active = {
        controller,
        finished: execute(preflight, controller.signal, version),
        revision,
      };
      preflight = undefined;
    } catch (error) {
      if (hasQueuedNewerInputs(version)) return;
      if (isInitial) throw error;
      await stop();
      reportWatchFailure(formatErrorMessage(error));
    } finally {
      if (!isInitial) preflight?.dispose();
    }
  }

  async function supervise(): Promise<void> {
    try {
      await update(true);
      for (;;) {
        await changed.promise;
        if (isClosed) return;
        changed = Promise.withResolvers<void>();
        const change = inputs.takeChange();
        // An imported declaration can change without changing the generated
        // plan. The solution builder may otherwise reuse its previous result.
        if (change === 'declaration') requiresRecovery = true;
        else if (change === 'removed') await stop();
        if (active === undefined || change !== 'incremental')
          await update(false);
      }
    } catch (error) {
      done.reject(error);
    }
  }

  const watcher = inputs.observe(options.config.rootDir, () => {
    inputVersion++;
    clearTimeout(timer);
    timer = setTimeout(() => changed.resolve(), 100);
  });
  watcher.once('error', done.reject);
  const pending = supervise();
  try {
    return await done.promise;
  } finally {
    isClosed = true;
    watcher.close();
    clearTimeout(timer);
    changed.resolve();
    await pending;
    await stop();
  }
}
