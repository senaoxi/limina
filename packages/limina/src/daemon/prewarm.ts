import type { ResolvedLiminaConfig } from '#config/runner';
import {
  CallerEnvironmentRequired,
  missingCallerEnvironment,
} from '#utils/request-signal';
import {
  currentDaemonGovernanceCollector,
  MAX_PROFILE_CAPTURED_ITEMS,
} from '../application/analysis/daemon-governance-profile';
import {
  currentIncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import { effectiveConfigVersion } from '../config/analysis-version';
import type { ProjectBatchSummary } from '../core/analysis-cache/project-batch';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import { callerIdentity } from './endpoint';
import type { IncompatibleTrigger } from './exit';
import type { PrepareRequest } from './protocol';
import type { WorkspaceSession } from './session';

export interface PrewarmBinding {
  readonly needsCallerEnvironment: boolean;
  readonly caller: ReturnType<typeof callerIdentity>;
  readonly capabilities: readonly GovernanceCapabilityId[];
  readonly configBuffer: Buffer;
}

export interface PrewarmStatus {
  readonly aborts: number;
  readonly active: boolean;
  readonly attempts: number;
  readonly bound: boolean;
  readonly completed: number;
  readonly consumedThrough: number;
  readonly cpuMs: number;
  readonly enabled: boolean;
  readonly failed: number;
  readonly invalidated: number;
  readonly lastRunMs: number;
  readonly lastPreemptionMs: number;
  readonly pending: boolean;
  readonly preemptions: number;
  readonly scheduled: boolean;
  readonly lastBatch?: BatchSummary;
}

export interface BatchSummary extends Partial<ProjectBatchSummary> {
  readonly status: 'committed' | 'failed' | 'preempted';
  readonly version: number;
  readonly finishedAt: number;
  readonly files: number;
  readonly overflow: boolean;
  readonly durationMs: number;
  readonly preemptions: number;
}

export interface BatchActivateOutcome {
  readonly batchesRun: number;
  readonly changedFiles: number;
  readonly durationMs: number;
  readonly lastBatch?: BatchSummary;
  readonly wasBaseline: boolean;
}

export interface BatchAttempt {
  readonly changes: ReturnType<WorkspaceSession['batchChanges']>;
  commit(summary?: ProjectBatchSummary): void;
}

interface ActiveBatch {
  readonly controller: AbortController;
  readonly done: Promise<{ error?: unknown }>;
  committed: boolean;
  preemptedAt?: number;
}

interface SchedulerOptions {
  session: WorkspaceSession;
  root: string;
  checkRuntime?: () => IncompatibleTrigger | undefined;
  onIncompatible?: (trigger: IncompatibleTrigger) => void;
  run(
    binding: PrewarmBinding,
    signal: AbortSignal,
    attempt: BatchAttempt,
  ): Promise<void>;
}

function debounceMs(): number {
  const raw = process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS;
  const value = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(value) && value >= 0 ? value : 100;
}

function isEnabled(): boolean {
  return process.env.LIMINA_DAEMON_PREWARM !== 'false';
}

// The request owns only its wait. A disconnected client must not cancel
// another waiter or discard changes that still belong to the workspace.
async function waitForBatch(active: ActiveBatch, signal: AbortSignal) {
  signal.throwIfAborted();
  const cancellation = Promise.withResolvers<never>();
  const cancel = () => cancellation.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([active.done, cancellation.promise]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export class BatchScheduler {
  readonly #options: SchedulerOptions;
  readonly #session: WorkspaceSession;
  #binding?: PrewarmBinding;
  #active?: ActiveBatch;
  #timer?: NodeJS.Timeout;
  #first?: number;
  #last = 0;
  #baseline = false;
  #clients = 0;
  #commandActive = false;
  #waiters = 0;
  #stopping = false;
  #failedThrough?: number;
  #preemptions = 0;
  #lastBatch?: BatchSummary;
  #lastBackground?: BatchSummary;
  #background?: {
    stream: string;
    batches: number;
    durationUs: number;
    overflow: boolean;
    files: Set<string>;
    directories: Set<string>;
  };
  #producer?: { stream: string; attempt: number };
  // A narrower subscription controls future edits. Only a committed batch
  // can establish what is already prepared at the current revision.
  #prepared?: {
    binding: PrewarmBinding;
    generation: number;
    watches: symbol;
  };
  readonly #stats = {
    aborts: 0,
    attempts: 0,
    completed: 0,
    consumedThrough: 0,
    cpuMs: 0,
    failed: 0,
    invalidated: 0,
    lastRunMs: 0,
    lastPreemptionMs: 0,
    preemptions: 0,
  };

  constructor(options: SchedulerOptions) {
    this.#options = options;
    this.#session = options.session;
  }

  get #pending(): boolean {
    return (
      Boolean(this.#binding) &&
      (this.#baseline ||
        this.#session.changes.version > this.#stats.consumedThrough)
    );
  }

  #clearTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #schedule(): void {
    this.#clearTimer();
    if (
      this.#active ||
      this.#clients ||
      this.#commandActive ||
      this.#waiters ||
      this.#stopping ||
      !this.#pending ||
      !isEnabled() ||
      this.#failedThrough === this.#session.changes.version
    )
      return;
    const now = Date.now();
    const due = Math.min(this.#last + debounceMs(), (this.#first ?? now) + 500);
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        if (this.#binding && this.#pending) this.#start(this.#binding);
      },
      Math.max(0, due - now),
    ).unref();
  }

  #cancel(hasChanged: boolean): void {
    const active = this.#active;
    if (!active || active.committed || active.controller.signal.aborted) return;
    if (hasChanged) {
      active.preemptedAt = performance.now();
      this.#stats.preemptions++;
      this.#preemptions++;
    }
    this.#stats.aborts++;
    active.controller.abort(new Error('Analysis superseded.'));
  }

  #start(binding: PrewarmBinding): ActiveBatch {
    this.#clearTimer();
    this.#first = undefined;
    const completion = Promise.withResolvers<{ error?: unknown }>();
    const active: ActiveBatch = {
      committed: false,
      controller: new AbortController(),
      done: completion.promise,
    };
    this.#active = active;
    const trace = this.#session.changes.trace;
    completion.resolve(
      runWithIncrementalTrace(
        trace,
        () => this.#execute(binding, active),
        this.#stats.attempts + 1,
      ),
    );
    return active;
  }

  async #execute(
    binding: PrewarmBinding,
    active: ActiveBatch,
  ): Promise<{ error?: unknown }> {
    const { controller } = active;
    const { signal } = controller;
    const changes = this.#session.batchChanges(this.#stats.consumedThrough);
    const { version } = changes;
    const started = performance.now();
    const usage = process.cpuUsage();
    let summary: ProjectBatchSummary | undefined;
    let committedAt: number | undefined;
    const attempt = ++this.#stats.attempts;
    const trace = currentIncrementalTrace();
    const began = trace?.now();
    const isBackground = this.#waiters === 0;
    trace?.emit({
      kind: 'batch-start',
      from: this.#stats.consumedThrough,
      version,
      generation: this.#session.cache.generation,
      files: trace.paths(changes.files),
      directories: trace.paths(changes.directories ?? []),
      overflow: changes.overflow,
      contentOnly: changes.contentOnly,
      baseline: this.#baseline,
      capabilities: binding.capabilities,
      trigger: isBackground ? 'background' : 'foreground',
    });
    try {
      const mismatch = this.#options.checkRuntime?.();
      const caller = callerIdentity(this.#options.root);
      if (
        mismatch !== undefined ||
        caller.resolution !== binding.caller.resolution ||
        caller.environment !== binding.caller.environment
      ) {
        this.#binding = undefined;
        this.#stats.invalidated++;
        if (mismatch !== undefined) this.#options.onIncompatible?.(mismatch);
        return {};
      }
      await missingCallerEnvironment.run(
        binding.needsCallerEnvironment ? controller : undefined,
        () =>
          this.#options.run(binding, signal, {
            changes,
            commit: (counts) => {
              signal.throwIfAborted();
              if (
                version !== this.#session.changes.version ||
                this.#binding !== binding
              )
                throw new Error('Analysis changed before commit.');
              const changed = this.#options.checkRuntime?.();
              const current = callerIdentity(this.#options.root);
              if (
                changed !== undefined ||
                current.environment !== binding.caller.environment ||
                current.resolution !== binding.caller.resolution
              ) {
                this.#binding = undefined;
                this.#stats.invalidated++;
                if (changed !== undefined)
                  this.#options.onIncompatible?.(changed);
                throw new Error(
                  'Daemon runtime or configuration changed during analysis.',
                );
              }
              committedAt = Date.now();
              summary = counts;
              active.committed = true;
              this.#baseline = false;
              this.#failedThrough = undefined;
              this.#stats.completed++;
              this.#stats.consumedThrough = version;
              this.#producer = trace && { stream: trace.id, attempt };
              this.#prepared =
                binding.capabilities.length > 1 &&
                binding.capabilities.includes('source:check')
                  ? {
                      binding,
                      generation: this.#session.cache.generation,
                      watches: this.#session.watchGeneration,
                    }
                  : undefined;
            },
          }),
      );
      if (!active.committed && !signal.aborted)
        throw new Error('Analysis finished without committing its batch.');
      return {};
    } catch (error) {
      if (signal.reason instanceof CallerEnvironmentRequired) {
        this.#binding = undefined;
        this.#stats.invalidated++;
        return { error: signal.reason };
      }
      if (signal.aborted || this.#session.changes.version !== version)
        return {};
      this.#failedThrough = version;
      this.#stats.failed++;
      return { error };
    } finally {
      const cpu = process.cpuUsage(usage);
      this.#stats.cpuMs += (cpu.user + cpu.system) / 1000;
      const finished = performance.now();
      this.#stats.lastRunMs = finished - started;
      if (active.preemptedAt !== undefined)
        this.#stats.lastPreemptionMs = finished - active.preemptedAt;
      this.#lastBatch = {
        ...summary,
        version,
        finishedAt: committedAt ?? Date.now(),
        files: changes.files.length,
        overflow: changes.overflow,
        status: active.committed
          ? 'committed'
          : signal.aborted
            ? 'preempted'
            : 'failed',
        durationMs: this.#stats.lastRunMs,
        preemptions: this.#preemptions,
      };
      const durationUs = trace?.elapsed(began) ?? 0;
      trace?.emit({
        kind: 'batch-end',
        version,
        generation: this.#session.cache.generation,
        consumedThrough: this.#stats.consumedThrough,
        preemptions: this.#preemptions,
        status: this.#lastBatch.status,
        summary,
        durationUs,
      });
      if (active.committed) {
        if (isBackground && !this.#stopping)
          this.#recordBackground(this.#lastBatch, changes, durationUs);
        this.#preemptions = 0;
      }
      this.#active = undefined;
      if (
        active.preemptedAt !== undefined &&
        this.#pending &&
        !this.#clients &&
        !this.#commandActive &&
        !this.#waiters &&
        !this.#stopping &&
        isEnabled()
      )
        this.#start(binding);
      else this.#schedule();
    }
  }

  #recordBackground(
    batch: BatchSummary,
    changes: BatchAttempt['changes'],
    durationUs: number,
  ): void {
    const previous = this.#lastBackground;
    this.#lastBackground = batch;
    const trace = currentIncrementalTrace();
    if (
      !trace ||
      trace.truncated ||
      (previous && this.#background?.stream !== trace.id)
    ) {
      this.#background = undefined;
      return;
    }
    this.#background ??= {
      stream: trace.id,
      batches: 0,
      durationUs: 0,
      overflow: false,
      files: new Set<string>(),
      directories: new Set<string>(),
    };
    const history = this.#background;
    history.batches++;
    history.durationUs += durationUs;
    history.overflow ||= changes.overflow;
    for (const file of changes.files) history.files.add(file);
    const directories = changes.directories ?? [];
    for (const directory of directories) history.directories.add(directory);
    if (
      history.files.size > MAX_PROFILE_CAPTURED_ITEMS ||
      history.directories.size > MAX_PROFILE_CAPTURED_ITEMS
    )
      this.#background = undefined;
  }

  #canRestore(binding: PrewarmBinding): boolean {
    const prepared = this.#prepared;
    if (
      !prepared ||
      this.#active ||
      this.#baseline ||
      this.#lastBatch?.status !== 'committed' ||
      this.#session.changes.version !== this.#stats.consumedThrough ||
      !this.#session.hasCurrentRegions ||
      this.#session.cache.generation !== prepared.generation ||
      this.#session.watchGeneration !== prepared.watches
    )
      return false;
    const previous = prepared.binding;
    return (
      previous.needsCallerEnvironment === binding.needsCallerEnvironment &&
      previous.caller.environment === binding.caller.environment &&
      previous.caller.resolution === binding.caller.resolution &&
      previous.configBuffer.equals(binding.configBuffer) &&
      binding.capabilities.every((capability) =>
        previous.capabilities.includes(capability),
      )
    );
  }

  reportBackground(action: 'retain' | 'consume'): void {
    const last = this.#lastBackground;
    if (!last) return;
    const trace = currentIncrementalTrace();
    if (!trace || trace.truncated || this.#background?.stream !== trace.id)
      this.#background = undefined;
    currentDaemonGovernanceCollector()?.recordPriorBackground(
      this.#background,
      last,
    );
    if (action === 'retain') return;
    this.#lastBackground = undefined;
    this.#background = undefined;
  }

  async activate(
    binding: PrewarmBinding,
    signal: AbortSignal,
  ): Promise<BatchActivateOutcome> {
    signal.throwIfAborted();
    const trace = currentIncrementalTrace();
    const started = trace?.now();
    const previous = this.#binding;
    const narrowsToSource =
      binding.capabilities.length === 1 &&
      binding.capabilities[0] === 'source:check' &&
      previous &&
      previous.configBuffer.equals(binding.configBuffer) &&
      previous.needsCallerEnvironment === binding.needsCallerEnvironment &&
      previous.capabilities.length > 1 &&
      previous.capabilities.includes('source:check');
    let wasBaseline = this.#baseline;
    if (
      narrowsToSource ||
      !previous ||
      !previous.configBuffer.equals(binding.configBuffer) ||
      previous.needsCallerEnvironment !== binding.needsCallerEnvironment ||
      binding.capabilities.some(
        (capability) => !previous.capabilities.includes(capability),
      )
    ) {
      const canRestore =
        previous !== undefined && !narrowsToSource && this.#canRestore(binding);
      if (previous && !canRestore) {
        this.#binding = undefined;
        this.#cancel(false);
        await this.#active?.done;
        signal.throwIfAborted();
      }
      this.#binding = binding;
      // A current complete batch already contains Source. Restrict future
      // work, including a pending edit, to the incoming subscription.
      if (!narrowsToSource && !canRestore) {
        this.#baseline = true;
        wasBaseline = true;
      }
    }
    const flushed = await this.flush(signal);
    if (this.#binding)
      trace?.emit({
        kind: 'batch-consumed',
        version: this.#session.changes.version,
        generation: this.#session.cache.generation,
        producer:
          this.#producer?.stream === trace.id
            ? this.#producer.attempt
            : undefined,
        consumedThrough: this.#stats.consumedThrough,
        baseline: wasBaseline,
        batchesRun: flushed.batchesRun,
        capabilities: binding.capabilities,
        durationUs: trace.elapsed(started),
      });
    return {
      ...flushed,
      lastBatch: this.#lastBatch,
      wasBaseline,
    };
  }

  async flush(
    signal: AbortSignal,
  ): Promise<{ batchesRun: number; changedFiles: number; durationMs: number }> {
    signal.throwIfAborted();
    this.#waiters++;
    this.#clearTimer();
    let batchesRun = 0;
    let changedFiles = 0;
    let durationMs = 0;
    try {
      while (this.#binding && (this.#active || this.#pending)) {
        const active = this.#active ?? this.#start(this.#binding);
        const result = await waitForBatch(active, signal);
        signal.throwIfAborted();
        if ('error' in result) throw result.error;
        if (this.#lastBatch?.status !== 'committed') continue;
        batchesRun += 1;
        changedFiles += this.#lastBatch.files;
        durationMs += this.#lastBatch.durationMs;
      }
      return { batchesRun, changedFiles, durationMs };
    } finally {
      this.#waiters--;
      this.#schedule();
    }
  }

  forgetPreparedCoverage(): void {
    this.#prepared = undefined;
  }

  refreshConfig(previous: Buffer, current: Buffer): void {
    if (!this.#binding?.configBuffer.equals(previous)) return;
    this.#prepared = undefined;
    this.#binding = { ...this.#binding, configBuffer: current };
  }

  // A standalone preparation can establish the initial subscription too.
  bind(
    request: Pick<PrepareRequest, 'force'>,
    config: ResolvedLiminaConfig,
    configBuffer: Buffer,
    capabilities: readonly GovernanceCapabilityId[],
    version: number,
  ): void {
    if (
      this.#stopping ||
      request.force ||
      config.cache === false ||
      effectiveConfigVersion(config) === undefined
    )
      return;
    if (
      this.#binding?.configBuffer.equals(configBuffer) &&
      capabilities.every((capability) =>
        this.#binding!.capabilities.includes(capability),
      )
    )
      return;
    this.#stats.consumedThrough = version;
    this.#producer = undefined;
    this.#prepared = undefined;
    this.#baseline = false;
    this.#binding = {
      caller: callerIdentity(this.#options.root),
      needsCallerEnvironment: missingCallerEnvironment.getStore() !== undefined,
      capabilities,
      configBuffer,
    };
    this.#schedule();
  }

  async reset(shouldKeepChanges = false): Promise<void> {
    if (this.#binding) this.#stats.invalidated++;
    this.#binding = undefined;
    this.#clearTimer();
    this.#cancel(false);
    await this.#active?.done;
    this.#baseline = false;
    this.#first = undefined;
    this.#failedThrough = undefined;
    this.#producer = undefined;
    this.#prepared = undefined;
    this.#lastBackground = undefined;
    this.#background = undefined;
    if (!shouldKeepChanges)
      this.#stats.consumedThrough = this.#session.changes.version;
  }

  setActiveClients(count: number): void {
    this.#clients = count;
    this.#schedule();
  }

  setCommandActive(isActive: boolean): void {
    this.#commandActive = isActive;
    if (isActive) this.#clearTimer();
    else this.#schedule();
  }

  async suspend(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#clearTimer();
    if (!this.#active) return;
    this.#cancel(false);
    const active = this.#active;
    if (signal) await waitForBatch(active, signal);
    else await active.done;
  }

  invalidate(): void {
    if (!this.#binding) return;
    this.#last = Date.now();
    this.#first ??= this.#last;
    this.#cancel(true);
    this.#schedule();
  }

  close(): void {
    this.#stopping = true;
    this.#prepared = undefined;
    this.#lastBackground = undefined;
    this.#background = undefined;
    this.#binding = undefined;
    this.#clearTimer();
    this.#cancel(false);
  }

  get binding(): PrewarmBinding | undefined {
    return this.#binding;
  }

  status(): PrewarmStatus {
    return {
      ...this.#stats,
      active: this.#active !== undefined,
      bound: this.#binding !== undefined,
      enabled: isEnabled(),
      pending: this.#pending,
      scheduled: this.#timer !== undefined,
      lastBatch: this.#lastBatch,
    };
  }
}
