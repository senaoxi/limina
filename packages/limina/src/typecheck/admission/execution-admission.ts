import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import { readFileSync } from 'node:fs';
import {
  consumeRemoteExecutionRefusal,
  isExecutionComplete,
} from '../../core/build-graph/candidate-completeness-seal';
import { assertExecutionLibraryProjections } from '../../core/build-graph/library-projection';
import { withMaterializedPlanReadLease } from '../../core/build-graph/materialization-read-lease';
import type { PreparedTsconfigGraph } from '../../core/build-graph/types';
import type { GraphFinding } from '../../graph-check/findings';
import { adjudicateReferences } from '../../graph-check/reference-governance';
import type { LiminaPreflightManager } from '../../preflight';
import type { TypecheckTarget } from '../targets';
import { executionCompilationDiagnostics } from './compilation';
import {
  assertExecutionPermit,
  InvalidExecutionPermit,
  type PermitAuthority,
  type PermitBinding,
  withExecutionPermit,
} from './execution-permit';
import {
  executionInputCoordinator,
  type ExecutionInputCoordinator,
} from './input-coordinator';
import {
  collectExecutionReferenceClosure,
  type ExecutionReferenceClosure,
} from './reference-closure';
import {
  assertTargetIdentity,
  captureExecutionBinding,
  captureTarget,
} from './target-identity';
import type {
  AuthorizedResult,
  ExecutionAdmissionDiagnostic,
  ExecutionAdmissionRejection,
  ExecutionPermit,
  ExecutionStage,
} from './types';

type Refusal = Pick<ExecutionAdmissionRejection, 'decision' | 'diagnostics'>;
function normalizeAuthorization(authorization: PermitAuthority): {
  stage: ExecutionStage;
  authority?: object;
} {
  return typeof authorization === 'string'
    ? { stage: authorization }
    : authorization;
}
function rethrowLaunchedError(input: {
  isStarted: boolean;
  stage: ExecutionStage;
  error: unknown;
}): void {
  if (
    [
      input.isStarted,
      input.stage === 'launch',
      !(input.error instanceof InvalidExecutionPermit),
    ].every(Boolean)
  )
    throw input.error;
}
function diagnostic(finding: GraphFinding): ExecutionAdmissionDiagnostic {
  const { task, ...details } = finding;
  if (task !== 'graph:check')
    throw new Error('Invalid governance finding producer.');
  return {
    code: finding.code,
    message: finding.presentation.detailLines.join('\n'),
    finding: details as Omit<GraphFinding, 'task'>,
  };
}
function inputRefusal(error: unknown): Refusal {
  return {
    decision: 'unavailable',
    diagnostics: [
      {
        code: 'LIMINA_EXECUTION_INPUT_UNAVAILABLE',
        message: error instanceof Error ? error.message : String(error),
      },
    ],
  };
}
function refused(
  target: TypecheckTarget,
  stage: ExecutionStage,
  refusal: Refusal,
): AuthorizedResult<never> {
  return {
    state: 'refused',
    rejection: {
      status: 'admission-rejected',
      id: target.id,
      stage,
      ...refusal,
    },
  };
}
function assertMaterializedInput(
  graph: PreparedTsconfigGraph,
  file: string,
): void {
  const expected = graph.generatedFiles.get(file);
  if (expected === undefined) return;
  if (readFileSync(file, 'utf8') !== expected)
    throw new Error(`Materialized execution configuration changed: ${file}`);
}
/**
An authorization is usable only inside this module's checked callback.
*/
export class ExecutionAdmission {
  readonly #permitOwner = Object.freeze({});
  readonly #targets = new Map<string, string | Error>();
  readonly #inputs: ExecutionInputCoordinator;
  readonly #selection: readonly TypecheckTarget[];
  readonly #selectionIds: string;
  readonly preflight: LiminaPreflightManager;
  constructor(
    preflight: LiminaPreflightManager,
    graph: PreparedTsconfigGraph,
    targets: readonly TypecheckTarget[],
  ) {
    this.preflight = preflight;
    this.#selection = targets;
    this.#selectionIds = JSON.stringify(targets);
    this.#inputs = executionInputCoordinator(preflight, graph);
    for (const target of targets)
      this.#targets.set(
        target.id,
        captureTarget(target, graph, preflight.config.rootDir),
      );
  }
  async #assertSelection(target: TypecheckTarget): Promise<void> {
    if (this.#selectionIds !== JSON.stringify(this.#selection))
      throw new Error('Execution target selection changed.');
    this.preflight.assertExecutionConfigurationStable();
    this.preflight.assertProducerReceiptCurrent();
    this.#inputs.assertLifecycle();
    assertTargetIdentity(
      this.#targets.get(target.id),
      captureTarget(target, this.graph, this.preflight.config.rootDir),
    );
    if (
      (await this.preflight.ensureExecutionGraph(this.graph.purpose)) !==
      this.graph
    )
      throw new Error('Execution graph changed.');
  }
  async #check(
    target: TypecheckTarget,
    shouldRefresh = false,
  ): Promise<{
    closure: ExecutionReferenceClosure;
    refusal: Refusal | undefined;
  }> {
    const closure = await this.#currentInputs(target, shouldRefresh);
    const governance = this.#govern(closure.governed);
    const graph = this.graph;
    if (governance === undefined && workflowMode() === 'active') {
      const snapshot = this.preflight.run.snapshotToken;
      let refusal: Refusal | undefined;
      const isVerified = await isExecutionComplete(
        graph,
        closure,
        target,
        () => {
          const remote = consumeRemoteExecutionRefusal(closure);
          if (remote !== undefined) {
            refusal =
              remote.refusal === undefined
                ? undefined
                : {
                    decision: remote.refusal.decision,
                    diagnostics: [
                      ...remote.refusal.diagnostics,
                    ] as Refusal['diagnostics'],
                  };
            return;
          }
          refusal = executionCompilationDiagnostics(graph, closure, target);
        },
      );
      if (graph !== this.graph || snapshot !== this.preflight.run.snapshotToken)
        throw new Error(
          'Execution graph changed during compilation verification.',
        );
      if (isVerified) return { closure, refusal };
      const remote = consumeRemoteExecutionRefusal(closure);
      const localOrRemoteRefusal =
        remote === undefined
          ? executionCompilationDiagnostics(graph, closure, target)
          : remote.refusal === undefined
            ? undefined
            : {
                decision: remote.refusal.decision,
                diagnostics: [
                  ...remote.refusal.diagnostics,
                ] as Refusal['diagnostics'],
              };
      return {
        closure,
        refusal:
          localOrRemoteRefusal ??
          inputRefusal(
            'Compilation evidence is incomplete for the selected scope.',
          ),
      };
    }
    const refusal =
      governance ?? executionCompilationDiagnostics(graph, closure, target);
    if (workflowMode() === 'shadow') {
      const isMatch =
        refusal !== undefined ||
        (await isExecutionComplete(graph, closure, target));
      shadowComparison('execution-seal', isMatch);
    }
    return { closure, refusal };
  }

  async #currentInputs(target: TypecheckTarget, shouldRefresh = false) {
    await this.#assertSelection(target);
    const closure = await this.#inputs.validate(target, shouldRefresh);
    for (const file of closure.inputs)
      assertMaterializedInput(this.graph, file);
    assertExecutionLibraryProjections(this.graph, closure.inputs);
    return closure;
  }
  #govern(
    references: ReturnType<typeof collectExecutionReferenceClosure>['governed'],
  ): Refusal | undefined {
    for (const { reference, aliases } of references) {
      const verdict = adjudicateReferences({
        config: this.preflight.config,
        aliases,
        references: [reference],
      });
      if (verdict.state !== 'clear')
        return {
          decision: verdict.state,
          diagnostics: verdict.findings.map(diagnostic),
        };
    }
    return undefined;
  }
  #permitBinding(
    target: TypecheckTarget,
    authorization: PermitAuthority,
    closure = collectExecutionReferenceClosure(
      this.graph,
      target,
      this.preflight.config,
    ),
  ): PermitBinding {
    const { stage, authority } = normalizeAuthorization(authorization);
    return {
      owner: this.#permitOwner,
      target: target.id,
      stage,
      authority,
      graph: this.graph,
      providers: this.preflight.providers,
      namespace: this.preflight.artifactNamespace,
      snapshot: this.preflight.run.snapshotToken,
      binding: captureExecutionBinding({
        target,
        graph: this.graph,
        projectRootDir: this.preflight.config.rootDir,
        closure,
        authority,
      }),
    };
  }
  #withArtifactLeases<T>(action: () => Promise<T>): Promise<T> {
    const plans = [
      {
        namespace: this.preflight.artifactNamespace,
        plan: this.graph.artifactPlan,
      },
      ...(this.graph.auxiliaryArtifacts ?? []),
    ].sort((a, b) => a.namespace.rootDir.localeCompare(b.namespace.rootDir));
    const enter = (index: number): Promise<T> =>
      index === plans.length
        ? action()
        : withMaterializedPlanReadLease(
            plans[index]!.namespace,
            plans[index]!.plan,
            () => enter(index + 1),
          );
    return enter(0);
  }
  async assertPermit(
    permit: ExecutionPermit,
    target: TypecheckTarget,
    authorization: PermitAuthority,
  ): Promise<void> {
    try {
      assertExecutionPermit(permit, this.#permitBinding(target, authorization));
      const { closure, refusal } = await this.#check(target, true);
      assertNoRefusal(refusal);
      assertExecutionPermit(
        permit,
        this.#permitBinding(target, authorization, closure),
      );
    } catch (error) {
      throw new InvalidExecutionPermit(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  get graph(): PreparedTsconfigGraph {
    return this.#inputs.graph;
  }
  withReadOnlyValidation<T>(action: () => Promise<T>): Promise<T> {
    return this.#inputs.withReadOnlyValidation(action);
  }
  /**
  Read-only capability proof survives governance refusal; it grants no mutation or launch permit.
  */
  async withTargetEvidence<T>(
    target: TypecheckTarget,
    action: () => Promise<T>,
  ): Promise<T> {
    return this.withManagedWrites(target, new Set(), () =>
      this.#withArtifactLeases(async () => {
        await this.#currentInputs(target);
        return action();
      }),
    );
  }
  async withAuthorizedTarget<T>(
    target: TypecheckTarget,
    authorization: PermitAuthority,
    action: (permit: ExecutionPermit) => Promise<T>,
  ): Promise<AuthorizedResult<T>> {
    if (!this.#inputs.isReserved(target))
      return this.#inputs.withManagedWrites(target, new Set(), () =>
        this.withAuthorizedTarget(target, authorization, action),
      );
    const { stage } = normalizeAuthorization(authorization);
    let isStarted = false;
    try {
      return await this.#withArtifactLeases(async () => {
        const { closure, refusal } = await this.#check(target);
        if (refusal !== undefined) return refused(target, stage, refusal);
        isStarted = true;
        return {
          state: 'executed',
          value: await withExecutionPermit(
            this.#permitBinding(target, authorization, closure),
            action,
          ),
        };
      });
    } catch (error) {
      rethrowLaunchedError({ isStarted, stage, error });
      return refused(target, stage, inputRefusal(error));
    }
  }
  withManagedWrites<T>(
    target: TypecheckTarget,
    outputs: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
    action: (
      recordWrites: () => void,
      releaseAtLaunch: () => void,
    ) => Promise<T>,
  ): Promise<T> {
    return this.#inputs.withManagedWrites(target, outputs, action);
  }
}

function assertNoRefusal(refusal: Refusal | undefined): void {
  if (refusal !== undefined)
    throw new Error(refusal.diagnostics.map((item) => item.message).join('\n'));
}
