import { createRequire } from 'node:module';
import path from 'node:path';
import {
  ClientGovernanceCollector,
  createGovernanceObserver,
  type GovernanceObserver,
  runWithClientGovernanceCollector,
} from '../application/analysis/daemon-governance-profile';
import {
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import {
  AnalysisObserver,
  type AnalysisProfile,
  currentProfile,
  observeAsyncWork,
  runWithProfile,
} from '../application/analysis/observability';
import {
  createLiminaArtifactNamespace,
  type LiminaArtifactNamespace,
} from '../domain/artifacts/namespace';
import type { CliProfiling, CliProfilingStateOptions } from './profiling';

export { currentClientGovernanceCollector } from '../application/analysis/daemon-governance-profile';
export { currentIncrementalTrace } from '../application/analysis/incremental-trace';
export { currentProfile } from '../application/analysis/observability';

const RSS_SAMPLE_INTERVAL_MS = 50;

class CliAnalysisObserver extends AnalysisObserver {
  namespace?: LiminaArtifactNamespace;
  incremental?: IncrementalTrace;
  daemonGovernance?: GovernanceObserver<ClientGovernanceCollector>;
}

export interface CliProfileState {
  cwd: string;
  observer: CliAnalysisObserver;
  outputDirectory: string | undefined;
  stderr: 'silent' | 'summary' | 'verbose';
  finishRss: () => void;
}

function sampleRss(observer: AnalysisObserver): () => void {
  let peakRssBytes = 0;
  let finalRssBytes = 0;
  let rssSamples = 0;
  const sample = () => {
    try {
      finalRssBytes = process.memoryUsage.rss();
      peakRssBytes = Math.max(peakRssBytes, finalRssBytes);
      rssSamples += 1;
    } catch {
      // RSS can be unavailable in a constrained runtime.
    }
  };
  sample();
  const timer = setInterval(sample, RSS_SAMPLE_INTERVAL_MS).unref();
  return () => {
    clearInterval(timer);
    sample();
    if (rssSamples === 0) return;
    observer.runtime({
      finalRssBytes,
      peakRssBytes,
      rssSamples,
      rssSampleIntervalMs: RSS_SAMPLE_INTERVAL_MS,
    });
  };
}

function recordRuntime(
  observer: AnalysisObserver,
  entry: CliProfiling['entry'],
): void {
  const work = observer.start('profile.runtime-metadata');
  try {
    const { version } = createRequire(import.meta.url)(
      'limina/package.json',
    ) as {
      version: string;
    };
    observer.runtime({ entry, limina: version });
    observer.finish(work);
  } catch {
    observer.finish(work, 'failed', 'runtime-metadata-unavailable');
  }
}

export function createCliProfileState(
  options: CliProfilingStateOptions,
): CliProfileState | undefined {
  try {
    const cwd = process.cwd();
    const outputDirectory =
      options.directory === undefined
        ? undefined
        : path.resolve(cwd, options.directory);
    const observer = new CliAnalysisObserver(
      options.command,
      options.profiling.startedAt,
    );
    if (options.incremental)
      observer.incremental = new IncrementalTrace(observer.invocationId, cwd);
    if (options.stderr !== 'silent') {
      observer.daemonGovernance = createGovernanceObserver(
        () => new ClientGovernanceCollector(),
      );
      observer.daemonGovernance?.setRoot(cwd);
    }
    recordRuntime(observer, options.profiling.entry);
    return {
      cwd,
      finishRss: sampleRss(observer),
      observer,
      outputDirectory,
      stderr: options.stderr,
    };
  } catch {
    return undefined;
  }
}

export async function runWithCliProfileState(options: {
  active: CliProfileState;
  execute: () => Promise<void>;
  profiling: CliProfiling;
}): Promise<void> {
  const { active, execute, profiling } = options;
  profiling.active = active;
  let isEnteredCommand = false;
  try {
    return await runWithProfile(active.observer, () => {
      isEnteredCommand = true;
      return runWithClientGovernanceCollector(
        active.observer.daemonGovernance,
        () => runWithIncrementalTrace(active.observer.incremental, execute),
      );
    });
  } catch (error) {
    if (isEnteredCommand) throw error;
    profiling.active = undefined;
    active.finishRss();
    return execute();
  }
}

export async function finishActiveCliProfiling(
  active: CliProfileState,
  isPassed: boolean,
  error: unknown,
): Promise<void> {
  const { observer } = active;
  let profile: AnalysisProfile;
  try {
    try {
      observer.stop(isPassed, error);
    } finally {
      active.finishRss();
    }
    profile = observer.snapshot();
    if (observer.incremental)
      profile.incremental = observer.incremental.report();
  } catch {
    // A projection failure must preserve the command outcome.
    return;
  }
  const { namespace } = observer;
  if (namespace === undefined && observer.root !== undefined) return;
  try {
    const { emitAnalysisProfile } = await import('../profiling/report');
    await emitAnalysisProfile({
      cwd: active.cwd,
      namespace,
      outputDirectory: active.outputDirectory,
      profile,
      stderr: active.stderr,
      daemonGovernance: observer.daemonGovernance?.snapshot(
        profile.incremental,
      ),
      failureDetail: (work) => observer.failureDetail(work),
    });
  } catch {
    // An unavailable observer or its output must preserve the command outcome.
  }
}

export function bindActiveCliProfileRoot(rootDirectory: string): void {
  const observer = currentProfile();
  if (observer === undefined) return;
  try {
    observer.setRoot(rootDirectory);
    if (observer instanceof CliAnalysisObserver) {
      observer.incremental?.setRoot(rootDirectory);
      observer.daemonGovernance?.setRoot(rootDirectory);
      const work = observer.start('profile.namespace-binding');
      try {
        observer.namespace = createLiminaArtifactNamespace({
          generation: 0,
          rootDir: rootDirectory,
        });
        observer.finish(work);
      } catch {
        observer.finish(work, 'failed', 'profile-namespace-unavailable');
      }
    }
  } catch {
    // A profile cannot change configuration admission.
  }
}

export function observeActiveCliPhase<T>(
  operation: string,
  execute: () => Promise<T>,
): Promise<T> {
  return observeAsyncWork(currentProfile(), operation, execute);
}
