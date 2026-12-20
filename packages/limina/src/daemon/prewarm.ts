import type { ResolvedLiminaConfig } from '#config/runner';
import {
  CallerEnvironmentRequired,
  missingCallerEnvironment,
} from '#utils/request-signal';
import { setImmediate } from 'node:timers/promises';
import { effectiveConfigVersion } from '../config/analysis-version';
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
}

interface ActivePrewarm {
  readonly controller: AbortController;
  readonly done: Promise<void>;
  preemptedAt?: number;
}

function debounceMs(): number {
  const raw = process.env.LIMINA_DAEMON_PREWARM_DEBOUNCE_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 150;
}

function isEnabled(): boolean {
  return process.env.LIMINA_DAEMON_PREWARM !== 'false';
}

// Only a successful foreground preparation can arm the next idle analysis.
// A failed speculative pass waits for a new edit instead of retrying on idle.
export class IdlePrewarm {
  readonly #session: WorkspaceSession;
  readonly #checkRuntime: (() => IncompatibleTrigger | undefined) | undefined;
  readonly #onIncompatible:
    | ((trigger: IncompatibleTrigger) => void)
    | undefined;
  readonly #root: string;
  readonly #run: (
    binding: PrewarmBinding,
    signal: AbortSignal,
  ) => Promise<void>;
  #binding: PrewarmBinding | undefined;
  #timer: NodeJS.Timeout | undefined;
  #active: ActivePrewarm | undefined;
  #clients = 0;
  #stopping = false;
  #attemptedThrough = 0;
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

  constructor(options: {
    session: WorkspaceSession;
    root: string;
    checkRuntime?: () => IncompatibleTrigger | undefined;
    onIncompatible?: (trigger: IncompatibleTrigger) => void;
    run: (binding: PrewarmBinding, signal: AbortSignal) => Promise<void>;
  }) {
    this.#session = options.session;
    this.#root = options.root;
    this.#checkRuntime = options.checkRuntime;
    this.#onIncompatible = options.onIncompatible;
    this.#run = options.run;
  }

  #cancel(isForeground: boolean): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const active = this.#active;
    if (!active || active.controller.signal.aborted) return;
    if (isForeground) {
      active.preemptedAt = performance.now();
      this.#stats.preemptions++;
    }
    active.controller.abort(new Error('Background prewarm superseded.'));
    this.#stats.aborts++;
  }

  get #pending(): boolean {
    return (
      this.#binding !== undefined &&
      this.#session.changes.version > this.#attemptedThrough
    );
  }

  #schedule(): void {
    if (!this.#pending || this.#clients || this.#active || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#binding) this.#start(this.#binding);
    }, debounceMs()).unref();
  }

  #discardBinding(): void {
    this.#binding = undefined;
    this.#stats.invalidated++;
  }

  async #start(binding: PrewarmBinding): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    const version = this.#session.changes.version;
    const generation = this.#session.cache.generation;
    const completion = Promise.withResolvers<void>();
    const active: ActivePrewarm = { controller, done: completion.promise };
    this.#active = active;
    this.#stats.attempts++;
    const started = performance.now();
    const usage = process.cpuUsage();
    try {
      await setImmediate(undefined, { signal });
      const runtimeMismatch = this.#checkRuntime?.();
      if (runtimeMismatch !== undefined) {
        this.#discardBinding();
        this.#onIncompatible?.(runtimeMismatch);
        return;
      }
      const caller = callerIdentity(this.#root);
      if (
        caller.resolution !== binding.caller.resolution ||
        caller.environment !== binding.caller.environment
      ) {
        this.#discardBinding();
        return;
      }
      await missingCallerEnvironment.run(
        binding.needsCallerEnvironment ? controller : undefined,
        () => this.#run(binding, signal),
      );
      if (!signal.aborted && generation === this.#session.cache.generation) {
        this.#stats.completed++;
        this.#stats.consumedThrough = version;
      }
    } catch {
      if (signal.aborted) return;
      this.#stats.failed++;
    } finally {
      const cpu = process.cpuUsage(usage);
      this.#stats.cpuMs += (cpu.user + cpu.system) / 1000;
      const finished = performance.now();
      this.#stats.lastRunMs = finished - started;
      if (active.preemptedAt !== undefined)
        this.#stats.lastPreemptionMs = finished - active.preemptedAt;
      if (signal.reason instanceof CallerEnvironmentRequired)
        this.#discardBinding();
      if (!signal.aborted) this.#attemptedThrough = version;
      this.#active = undefined;
      completion.resolve();
      this.#schedule();
    }
  }

  async preempt(): Promise<void> {
    this.#cancel(true);
    await this.#active?.done;
  }

  async begin(): Promise<number> {
    this.#binding = undefined;
    await this.preempt();
    return this.#session.changes.version;
  }

  bind(
    request: Pick<PrepareRequest, 'force'>,
    config: ResolvedLiminaConfig,
    configBuffer: Buffer,
    capabilities: readonly GovernanceCapabilityId[],
    version: number,
  ): void {
    this.#attemptedThrough = version;
    this.#stats.consumedThrough = version;
    if (
      this.#stopping ||
      !isEnabled() ||
      request.force ||
      config.cache === false ||
      effectiveConfigVersion(config) === undefined
    )
      return;
    const changes = this.#session.changes.since(version);
    if (changes.overflow) {
      this.#discardBinding();
      return;
    }
    this.#binding = {
      caller: callerIdentity(this.#root),
      needsCallerEnvironment: missingCallerEnvironment.getStore() !== undefined,
      capabilities,
      configBuffer,
    };
    this.#schedule();
  }

  async reset(): Promise<void> {
    if (this.#binding !== undefined) {
      this.#discardBinding();
    }
    this.#cancel(true);
    await this.#active?.done;
    this.#attemptedThrough = this.#session.changes.version;
    this.#stats.consumedThrough = this.#session.changes.version;
  }

  setActiveClients(count: number): void {
    this.#clients = count;
    if (count) this.#cancel(true);
    else this.#schedule();
  }

  invalidate(file: string | undefined): void {
    if (!this.#binding) return;
    this.#cancel(false);
    if (file === undefined) {
      this.#discardBinding();
      return;
    }
    this.#schedule();
  }

  close(): void {
    this.#stopping = true;
    this.#binding = undefined;
    this.#cancel(false);
  }

  status(): PrewarmStatus {
    return {
      ...this.#stats,
      active: this.#active !== undefined,
      bound: this.#binding !== undefined,
      enabled: isEnabled(),
      pending: this.#pending,
      scheduled: this.#timer !== undefined,
    };
  }
}
