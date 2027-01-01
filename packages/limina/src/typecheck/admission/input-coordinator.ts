import { AsyncLocalStorage } from 'node:async_hooks';
import { currentIncrementalTrace } from '../../application/analysis/incremental-trace';
import { EpochInputs } from '../../core/analysis-cache/epoch-inputs';
import {
  type ExecutionInputScope,
  graphExecutionInputScope,
  isExecutionScopeStable,
} from '../../core/analysis-cache/execution-inputs';
import type { PreparedTsconfigGraph } from '../../core/build-graph/types';
import type { LiminaPreflightManager } from '../../preflight';
import { isDeclarationInputFile } from '../output/plan';
import type { TypecheckTarget } from '../targets';
import { ExecutionInputValidation } from './input-validation';
import {
  captureOutputReadAliases,
  includeStableReadAliases,
} from './output-read-aliases';
import {
  collectExecutionReferenceClosure,
  type ExecutionReferenceClosure,
} from './reference-closure';

interface Reservation {
  reads: ExecutionInputScope;
  writes: ReadonlySet<string>;
}

async function resolveOutputs(
  outputs: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
): Promise<ReadonlySet<string>> {
  return typeof outputs === 'function' ? await outputs() : outputs;
}

function hasConflict(active: Reservation, pending: Reservation): boolean {
  return (
    pending.reads.hasAffectedOutput(active.writes) ||
    active.reads.hasAffectedOutput(pending.writes) ||
    !pending.writes.isDisjointFrom(active.writes)
  );
}

function protectedInputPaths(graph: PreparedTsconfigGraph): Set<string> {
  const roots = graph.governedSources
    .values()
    .flatMap((units) => units.values())
    .flatMap((unit) => [
      unit.configPath,
      ...unit.ownedFileNames.filter((file) => !isDeclarationInputFile(file)),
    ]);
  const contexts = graph.outputDeclarationCopies
    .values()
    .flatMap((sources) => sources.values());
  const copies = contexts.flatMap((items) =>
    items.flatMap((context) =>
      context.fileNames.filter(isDeclarationInputFile),
    ),
  );
  return new Set([...roots, ...copies]);
}

/**
Invocation-local reservations coordinate existing input proofs and managed output producers.
*/
export class ExecutionInputCoordinator {
  #graph: PreparedTsconfigGraph;
  readonly #original: PreparedTsconfigGraph;
  readonly #preflight: LiminaPreflightManager;
  #snapshot: string;
  readonly #baselines = new Map<string, ExecutionInputScope>();
  readonly #scopes = new Map<
    string,
    { closure: ExecutionReferenceClosure; inputs: ExecutionInputScope }
  >();
  readonly #writes = new Set<string>();
  readonly #outputObservations = new Map<string, EpochInputs>();
  readonly #active = new Map<string, Reservation>();
  #change = Promise.withResolvers<void>();
  #writeBatch = 0;
  #refreshedBatch = 0;
  #refresh: Promise<void> | undefined;
  readonly #reservation = new AsyncLocalStorage<Reservation>();
  readonly #validation = new ExecutionInputValidation();
  constructor(preflight: LiminaPreflightManager, graph: PreparedTsconfigGraph) {
    this.#preflight = preflight;
    this.#graph = graph;
    this.#original = graph;
    this.#snapshot = preflight.run.snapshotToken;
  }
  #scope(target: TypecheckTarget, graph = this.#graph) {
    if (graph === this.#graph) {
      const cached = this.#scopes.get(target.id);
      if (cached !== undefined) return cached;
    }
    const closure = collectExecutionReferenceClosure(
      graph,
      target,
      this.#preflight.config,
    );
    const entry = {
      closure,
      inputs: graphExecutionInputScope(graph, closure.configs, {
        paths: closure.inputs,
        observations: closure.observations,
        executedConfigs: closure.executedConfigs,
      }),
    };
    if (graph === this.#graph) this.#scopes.set(target.id, entry);
    return entry;
  }
  #baseline(target: TypecheckTarget): ExecutionInputScope {
    const scope =
      this.#baselines.get(target.id) ??
      this.#scope(target, this.#original).inputs;
    this.#baselines.set(target.id, scope);
    return scope;
  }
  #notify(): void {
    const previous = this.#change;
    this.#change = Promise.withResolvers<void>();
    previous.resolve();
  }
  #hasConflict(reservation: Reservation, except?: string): boolean {
    return this.#active
      .entries()
      .some(
        ([id, active]) => id !== except && hasConflict(active, reservation),
      );
  }
  async #refreshOutputs(): Promise<void> {
    while (this.#active.size > 0) await this.#change.promise;
    if (this.#refreshedBatch === this.#writeBatch)
      throw new Error(
        'Managed output handoff could not establish fresh evidence.',
      );
    this.#refreshedBatch = this.#writeBatch;
    this.#graph = (
      await this.#preflight.refreshAfterManagedOutputs(this.#graph.purpose)
    ).graph;
    this.#scopes.clear();
    this.#snapshot = this.#preflight.run.snapshotToken;
    this.#validation.invalidate();
  }
  async #refreshOnce(): Promise<void> {
    try {
      await this.#refreshOutputs();
    } finally {
      this.#refresh = undefined;
      this.#notify();
    }
  }
  async #refreshInputs(target: TypecheckTarget): Promise<void> {
    const baseline = this.#baseline(target);
    const replay = this.#validation.read();
    if (this.#graph === this.#original) {
      // Strict success proves both checks only while they refer to the same
      // scope. A managed change must still pass the original baseline guard.
      if (this.#writes.size === 0) {
        await baseline.assertStable(undefined, replay);
        return;
      }
      if (await isExecutionScopeStable(baseline, replay)) return;
      await baseline.assertStable(this.#writes, replay);
    } else {
      await baseline.assertStable(this.#writes, replay);
      if (await isExecutionScopeStable(this.#scope(target).inputs, replay))
        return;
    }
    await this.#handoff(target, baseline);
  }
  async #handoff(
    target: TypecheckTarget,
    baseline: ExecutionInputScope,
  ): Promise<void> {
    const affected = baseline.affectedOutputs(this.#writes);
    if (affected.size === 0)
      throw new Error(
        'Necessary execution inputs changed outside managed outputs.',
      );
    await this.#assertOutputObservations(affected);
    this.#refresh ??= this.#refreshOnce();
    await this.#refresh;
    await this.#scope(target).inputs.assertStable();
  }
  async #assertOutputObservations(
    affected: ReadonlySet<string>,
  ): Promise<void> {
    for (const file of affected) {
      const input = this.#outputObservations.get(file);
      if (input === undefined)
        throw new Error(`Missing managed output receipt: ${file}`);
      await input.assertStable();
    }
  }
  async #waitForReservation(
    target: TypecheckTarget,
    outputs: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
  ): Promise<boolean> {
    const change = this.#change.promise;
    const isReserved = await this.#tryReserve(target, outputs);
    await (isReserved ? undefined : change);
    return isReserved;
  }
  async #tryReserve(
    target: TypecheckTarget,
    outputs: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
  ): Promise<boolean> {
    if (!this.#canReserve(target)) return false;
    const view = this.#graph;
    await this.#refreshInputs(target);
    return this.#resumeReservation(target, outputs, view);
  }
  #resumeReservation(
    target: TypecheckTarget,
    outputs: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
    view: PreparedTsconfigGraph,
  ): Promise<boolean> {
    if (this.#refresh !== undefined) return Promise.resolve(false);
    return view === this.#graph
      ? this.#reserveCurrent(target, outputs)
      : this.#tryReserve(target, outputs);
  }
  #canReserve(target: TypecheckTarget): boolean {
    return (
      !this.#isUnavailable(target) &&
      !this.#hasConflict({ reads: this.#baseline(target), writes: new Set() })
    );
  }
  #isUnavailable(target: TypecheckTarget): boolean {
    return this.#refresh !== undefined || this.#active.has(target.id);
  }
  async #reserveCurrent(
    target: TypecheckTarget,
    outputs: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
  ): Promise<boolean> {
    const current: Reservation = {
      reads: this.#scope(target).inputs,
      writes: new Set(),
    };
    if (this.#hasConflict(current)) return false;
    this.#active.set(target.id, current);
    try {
      current.writes = await resolveOutputs(outputs);
      return this.#finishReservation(target, current);
    } catch (error) {
      this.#release(target.id);
      throw error;
    }
  }
  #finishReservation(target: TypecheckTarget, current: Reservation): boolean {
    if (!this.#hasConflict(current, target.id)) return true;
    this.#release(target.id);
    return false;
  }
  #release(id: string): void {
    this.#active.delete(id);
    this.#notify();
  }

  async #reserve(
    target: TypecheckTarget,
    outputs: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
  ): Promise<void> {
    for (;;) {
      await this.#refresh;
      if (await this.#waitForReservation(target, outputs)) return;
    }
  }
  #recordWrites(
    outputs: ReadonlySet<string>,
    aliases: ReturnType<typeof captureOutputReadAliases>,
  ): void {
    const trace = currentIncrementalTrace();
    const started = trace?.now();
    let registered = 0;
    let outcome: 'completed' | 'failed' = 'failed';
    try {
      const roots = protectedInputPaths(this.#original);
      const observed = outputs.difference(roots);
      includeStableReadAliases(observed, aliases);
      const receipts = EpochInputs.managedOutputs(observed);
      for (const [file, observation] of receipts) {
        this.#writes.add(file);
        this.#outputObservations.set(file, observation);
        this.#preflight.recordManagedOutput(this.#snapshot, file, observation);
        if (trace) registered++;
      }
      if (outputs.size > 0) {
        this.#writeBatch += 1;
        this.#validation.invalidate();
      }
      outcome = 'completed';
    } finally {
      trace?.emit({
        kind: 'managed-writes',
        outputs: outputs.size,
        registered,
        outcome,
        durationUs: trace.elapsed(started),
      });
    }
  }
  async #validateWithReplay(
    target: TypecheckTarget,
    replay: ReturnType<ExecutionInputValidation['read']>,
  ): Promise<ExecutionReferenceClosure> {
    // Before a graph refresh the strict current scope is also the baseline.
    if (this.#graph !== this.#original)
      await this.#baseline(target).assertStable(this.#writes, replay);
    const { closure, inputs } = this.#scope(target, this.#graph);
    await inputs.assertStable(undefined, replay);
    return closure;
  }
  isReserved(target: TypecheckTarget): boolean {
    const active = this.#active.get(target.id);
    return active !== undefined && this.#reservation.getStore() === active;
  }
  get graph(): PreparedTsconfigGraph {
    return this.#graph;
  }
  assertLifecycle(): void {
    if (this.#snapshot !== this.#preflight.run.snapshotToken)
      throw new Error('Execution preflight lifecycle changed.');
  }
  withReadOnlyValidation<T>(action: () => Promise<T>): Promise<T> {
    return this.#validation.run(action);
  }
  async validate(
    target: TypecheckTarget,
    shouldRefresh = false,
  ): Promise<ExecutionReferenceClosure> {
    return shouldRefresh
      ? this.#validation.withFresh((replay) =>
          this.#validateWithReplay(target, replay),
        )
      : this.#validateWithReplay(target, this.#validation.read());
  }
  async withManagedWrites<T>(
    target: TypecheckTarget,
    outputs: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
    action: (
      recordWrites: () => void,
      releaseAtLaunch: () => void,
      inputs: ReadonlySet<string>,
    ) => Promise<T>,
  ): Promise<T> {
    await this.#reserve(target, outputs);
    const reserved = this.#active.get(target.id)!;
    let hasWritten = false;
    let aliases: ReturnType<typeof captureOutputReadAliases> = [];
    try {
      if (this.#graph.artifactPlan.scope)
        aliases = captureOutputReadAliases(
          reserved.reads.paths,
          reserved.writes,
        );
      return await this.#reservation.run(reserved, () =>
        action(
          () => {
            hasWritten = true;
          },
          () => {
            this.#active.delete(target.id);
            this.#notify();
          },
          reserved.reads.paths,
        ),
      );
    } finally {
      this.#active.delete(target.id);
      try {
        if (hasWritten) this.#recordWrites(reserved.writes, aliases);
      } finally {
        this.#notify();
      }
    }
  }
}

const coordinatorGenerations = new WeakMap<
  LiminaPreflightManager,
  LiminaPreflightManager['run']['generation']
>();
const coordinators = new WeakMap<
  LiminaPreflightManager,
  Map<PreparedTsconfigGraph['purpose'], ExecutionInputCoordinator>
>();
export function executionInputCoordinator(
  preflight: LiminaPreflightManager,
  graph: PreparedTsconfigGraph,
): ExecutionInputCoordinator {
  if (coordinatorGenerations.get(preflight) !== preflight.run.generation) {
    coordinators.delete(preflight);
    coordinatorGenerations.set(preflight, preflight.run.generation);
  }
  const group =
    coordinators.get(preflight) ??
    new Map<PreparedTsconfigGraph['purpose'], ExecutionInputCoordinator>();
  const previous = group.get(graph.purpose);
  // A preflight owns one invocation, including the interval between publishing
  // a refreshed graph and releasing its reservation barrier.
  if (previous !== undefined) return previous;
  const current = new ExecutionInputCoordinator(preflight, graph);
  group.set(graph.purpose, current);
  coordinators.set(preflight, group);
  return current;
}
