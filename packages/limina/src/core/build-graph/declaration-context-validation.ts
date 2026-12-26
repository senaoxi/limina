import type { VueProjectSemanticIdentity } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import { PathBindingReplay } from '#utils/path-binding';
import { requestSignal } from '#utils/request-signal';
import { isPlainRecord } from '#utils/values';
import { workflowMode } from '#utils/workflow-mode';
import { setImmediate } from 'node:timers/promises';
import ts from 'typescript';
import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import { vueCompilerPathPolicy } from '../../checker/vue-semantic-identity';
import type {
  DeclarationContextDecision,
  DeclarationContextReceipt,
} from '../../domain/analysis/declaration-context';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import { AnalysisInputDriftError } from '../analysis-cache/contracts';
import { declarationCandidateIntegrity } from '../analysis-cache/declaration-candidate-cache';
import { EpochInputReplay, EpochInputs } from '../analysis-cache/epoch-inputs';
import { hasEquivalentOutputExecutionInputs } from '../analysis-cache/execution-inputs';
import { retainGeneratedExecutionInputs } from '../analysis-cache/generated-execution-inputs';
import { analysisHash } from '../analysis-cache/identity';
import { retainModuleProjection } from '../analysis-cache/module-projection-records';
import { DirectoryChildrenReplay } from '../analysis-cache/negative-probe';
import {
  type DeclarationCandidateInput,
  type DeclarationCandidateObservation,
  DeclarationObservationUnavailable,
} from '../declaration-governance/candidate';
import { observeNativeDeclarationCandidate } from '../declaration-governance/native-candidate';
import { createNativeCandidateReferenceMap } from '../declaration-governance/native-reference-map';
import { createDeclarationValidationScope } from '../declaration-governance/validation-scope';
import { isDeclarationFile } from '../import-graph/declaration-classifier';
import { compilerFileKey } from '../typescript-semantic/compiler-coverage';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import { observedConfigSystem } from '../typescript-semantic/observed-resolution-host';
import {
  assertVueDeclarationDelegationQualified,
  hasVueCandidatePlugins,
  prepareVueDeclarationCandidateJob,
  prepareVueGeneratedExecutionInputsJob,
  runVueCandidateJobsConcurrently,
  type VueCandidateProcessJob,
  VueMemberBindingReplay,
} from '../vue-semantic/declaration-candidate';
import { validateConsumerDeclarationRequests } from './declaration-consumer-requests';
import {
  declarationPackageFiles,
  validateDeclarationPackageFormat,
} from './declaration-package-format';
import { recordDeclarationEndpointWork } from './endpoint-work';
import {
  implementationReferenceInputs,
  validateImplementationMappings,
} from './implementation-reference-mapping';
import {
  type ModuleProjectionCache,
  validateModuleProjection,
} from './module-projection';
import {
  canContainModuleProjectionInputs,
  nativeQueries,
} from './native-analysis-payload';
import {
  canReplayNativeDeclarations,
  replayNativeDeclarationRequests,
} from './native-declaration-replay';
import type { OutputProjectionReceipt } from './output-projection';
import type { ProducerDeclarationTargetProof } from './producer-handoff';
import {
  type ProjectionSource,
  projectionSources,
  withProjectionEvidence,
} from './projection-evidence';
import { sourceCompletenessSeal } from './source-completeness-seal';
import type {
  DependencyAnalysisResult,
  GeneratedDependencyEdge,
} from './types';
import {
  readVueExecutionLeaf,
  type VueExecutionReceipts,
} from './vue-execution-receipt';

export interface DeclarationValidationTarget {
  sourceConfig: string;
  generatedConfig: string;
  checker: string;
  executionRoot?: string;
  executionIdentity?: VueProjectSemanticIdentity;
  preset?: string;
  outputProjection?: OutputProjectionReceipt;
}
export interface DeclarationValidationInput {
  analysis: DependencyAnalysisResult;
  dependencyEdges?: readonly GeneratedDependencyEdge[];
  files: ReadonlyMap<string, string>;
  moduleProjectionCache?: ModuleProjectionCache;
  coverage?: SourceConfigCoverageIndex;
  targets: readonly DeclarationValidationTarget[];
  metrics?: AnalysisMetricsRecorder;
  handoffProofs?: ReadonlyMap<string, ProducerDeclarationTargetProof>;
  captureProofs?: Map<string, ProducerDeclarationTargetProof>;
}
interface CandidateProject extends DeclarationValidationTarget {
  parsed: ts.ParsedCommandLine;
  executionInputs?: EpochInputs;
}
class DeclarationContextConflict extends Error {}

interface CapturedModuleProjection {
  readonly reads: EpochInputs;
  readonly stagedFiles: readonly string[];
}

type DeferredValidationSlot =
  | {
      readonly kind: 'ready';
      readonly project: CandidateProject;
      readonly receipt?: DeclarationContextReceipt;
      readonly reads?: EpochInputs;
    }
  | {
      readonly kind: 'vue-plugin';
      readonly project: CandidateProject;
      readonly signature?: string;
      readonly moduleProjection?: CapturedModuleProjection;
      readonly jobIndex: number;
      readonly job: VueCandidateProcessJob<void>;
    }
  | {
      readonly kind: 'vue-candidate';
      readonly project: CandidateProject;
      readonly signature?: string;
      readonly moduleProjection?: CapturedModuleProjection;
      readonly requiresPluginObservation: boolean;
      readonly start: number;
      readonly reads: EpochInputs;
      readonly jobIndex: number;
      readonly job: VueCandidateProcessJob<DeclarationCandidateObservation>;
      readonly finish: (
        observation: DeclarationCandidateObservation,
      ) => DeclarationContextReceipt;
    }
  | {
      readonly kind: 'error';
      readonly error: unknown;
    };

function isExpectedValidationError(error: unknown): boolean {
  return (
    error instanceof DeclarationObservationUnavailable ||
    error instanceof DeclarationContextConflict
  );
}

/**
 * Check the staged graph without changing its roots or reference edges.
 */
export async function validateDeclarationContexts(
  input: DeclarationValidationInput,
): Promise<VueExecutionReceipts> {
  const decisions = input.analysis.declarationContexts ?? [];
  // Structural rejection already owns the diagnostic; a cyclic or unbound
  // candidate cannot yet support implementation mapping proof.
  const canObserveImplementations =
    input.analysis.referenceValidation === undefined ||
    input.analysis.referenceValidation.state === 'admitted';
  const referenceInputs = implementationReferenceInputs(
    canObserveImplementations ? (input.dependencyEdges ?? []) : [],
  );
  const selectedRoots = Map.groupBy(
    decisions.filter(
      (decision) =>
        decision.kind === 'root-input' &&
        decision.selection.state === 'local' &&
        decision.coverage.completeness === 'complete',
    ),
    (decision) => decision.consumerConfig,
  );
  const result: NonNullable<DependencyAnalysisResult['declarationValidation']> =
    {
      state: 'admitted',
      diagnostics: [],
      receipts: [],
    };
  input.analysis.declarationValidation = result;
  const executionReceipts = new Map<string, EpochInputs>();
  try {
    await new DirectoryChildrenReplay().run(() =>
      new PathBindingReplay({ reuseLeafBindings: true }).run(async () => {
        if (input.coverage === undefined)
          throw new DeclarationObservationUnavailable(
            'Declaration Coverage is unavailable.',
          );
        const coverage = input.coverage;
        const projects = readProjects(input, executionReceipts);
        const sources = projectionSources(input.analysis);
        const inactive = new Set(input.analysis.inactiveDeclarationRequests);
        const scope = createDeclarationValidationScope({
          decisions,
          evidence: input.analysis.declarationEvidence ?? [],
          fileKey: (file, config) => fileKey(input, file, config),
        });
        const slots: DeferredValidationSlot[] = [];
        const vueJobs: VueCandidateProcessJob<unknown>[] = [];
        const handoffReplay =
          input.handoffProofs === undefined
            ? undefined
            : new EpochInputReplay();
        for (const project of projects.values()) {
          requestSignal()?.throwIfAborted();
          try {
            const packageFiles = declarationPackageFiles({
              ...project,
              files: input.files,
              compiler: project.executionIdentity?.toolchain.tsModule,
              vueProfiles: project.executionIdentity?.profilesByFileName,
            });
            for (const [file, content] of packageFiles)
              if (input.files.get(file) !== content)
                throw new DeclarationObservationUnavailable(
                  `Declaration package format projection changed: ${file}`,
                );
            const applicable = scope(project.sourceConfig);
            const implementations =
              referenceInputs.get(project.sourceConfig) ?? [];
            const requiresMappingReceipt =
              applicable.length > 0 || implementations.length > 0;
            const executionInputs = project.executionInputs;
            const requiresPluginObservation =
              executionInputs !== undefined &&
              hasVueCandidatePlugins(project.executionIdentity);
            const closure =
              requiresMappingReceipt || requiresPluginObservation
                ? referenceClosure(project, projects)
                : { members: [project] };
            const moduleSources = moduleSourcesForProject(
              project,
              sources.get(project.sourceConfig) ?? [],
            );
            const targetSignature =
              (input.handoffProofs !== undefined ||
                input.captureProofs !== undefined) &&
              'members' in closure
                ? declarationTargetSignature({
                    project,
                    closure: closure.members,
                    coverage,
                    files: input.files,
                    packageFiles,
                    applicable,
                    implementations,
                    selectedRoots,
                    evidence: input.analysis.declarationEvidence ?? [],
                    moduleSources,
                    inactive,
                    requiresMappingReceipt,
                    requiresPluginObservation,
                  })
                : undefined;
            const reusedProof =
              targetSignature === undefined ||
              input.handoffProofs === undefined ||
              (moduleSources.length > 0 &&
                sourceCompletenessSeal(input.analysis) === undefined)
                ? undefined
                : await tryReuseDeclarationProof({
                    proof: input.handoffProofs.get(project.generatedConfig),
                    signature: targetSignature,
                    requiresMappingReceipt,
                    requiresPluginObservation,
                    files: input.files,
                    replay: handoffReplay!,
                  });
            if (reusedProof !== undefined) {
              const restored = reusedProof.restored;
              const analysis = input.moduleProjectionCache?.analysis;
              if (restored && analysis) {
                if (restored.projection)
                  retainModuleProjection(
                    analysis.moduleProjections,
                    analysis.previous,
                    project.generatedConfig,
                    restored.projection,
                  );
                if (restored.candidate)
                  analysis.declarationCandidates.retain(
                    project.generatedConfig,
                    restored.candidate,
                  );
              }
              reusedProof.vueExecutionInputs?.publish();
              reusedProof.reads?.publish();
              reusedProof.moduleProjection?.reads.publish();
              if (reusedProof.vueExecutionInputs !== undefined)
                executionReceipts.set(
                  project.generatedConfig,
                  reusedProof.vueExecutionInputs,
                );
              if (reusedProof.moduleProjection !== undefined)
                retainGeneratedExecutionInputs(
                  input.analysis,
                  project.generatedConfig,
                  reusedProof.moduleProjection.reads,
                  reusedProof.moduleProjection.stagedFiles,
                );
              if (vueJobs.length === 0) {
                if (reusedProof.reads !== undefined)
                  retainGeneratedExecutionInputs(
                    input.analysis,
                    project.generatedConfig,
                    reusedProof.reads,
                  );
                if (reusedProof.receipt !== undefined)
                  result.receipts.push(reusedProof.receipt);
                recordDeclarationEndpointWork(
                  input,
                  project,
                  reusedProof.receipt,
                );
              } else {
                slots.push({
                  kind: 'ready',
                  project,
                  receipt: reusedProof.receipt,
                  reads: reusedProof.reads,
                });
              }
              input.captureProofs?.set(project.generatedConfig, reusedProof);
              if (workflowMode() === 'active') {
                await setImmediate();
                requestSignal()?.throwIfAborted();
              }
              continue;
            }
            const replaySources =
              applicable.length > 0 &&
              'members' in closure &&
              canReplayNativeDeclarations(project)
                ? declarationReplaySources(
                    sources,
                    project,
                    closure.members,
                    applicable,
                    selectedRoots,
                  )
                : new Map<string, ProjectionSource>();
            const projection = await withProjectionEvidence(
              input.analysis,
              [...moduleSources, ...replaySources.values()],
              () => {
                const moduleProjection = validateModuleProjection({
                  ...project,
                  files: input.files,
                  requests: moduleSources.flatMap(({ entry, context }) =>
                    nativeQueries.moduleRequests(entry, context.id, inactive),
                  ),
                  cache: input.moduleProjectionCache,
                });
                const capturedModuleProjection =
                  moduleProjection === undefined
                    ? undefined
                    : {
                        reads: moduleProjection.reads,
                        stagedFiles: moduleProjection.stagedFiles,
                      };
                if (moduleProjection !== undefined)
                  retainGeneratedExecutionInputs(
                    input.analysis,
                    project.generatedConfig,
                    moduleProjection.reads,
                    moduleProjection.stagedFiles,
                  );
                if ('error' in closure) throw closure.error;
                if (!requiresMappingReceipt) {
                  if (requiresPluginObservation) {
                    const job = prepareVueGeneratedExecutionInputsJob(
                      {
                        ...project,
                        files: input.files,
                        coverage,
                        configs: closure.members.map(
                          (member) => member.generatedConfig,
                        ),
                        metrics: input.metrics,
                      },
                      executionInputs,
                    );
                    const jobIndex = vueJobs.length;
                    vueJobs.push(job);
                    slots.push({
                      kind: 'vue-plugin',
                      project,
                      signature: targetSignature,
                      moduleProjection: capturedModuleProjection,
                      jobIndex,
                      job,
                    });
                    return;
                  }
                  if (targetSignature !== undefined) {
                    input.captureProofs?.set(project.generatedConfig, {
                      signature: targetSignature,
                      requiresMappingReceipt: false,
                      requiresPluginObservation: false,
                      vueExecutionInputs: executionInputs,
                      observedStagedFiles: captureObservedStagedFiles(
                        input.files,
                        executionInputs,
                        capturedModuleProjection?.reads,
                      ),
                      moduleProjection: capturedModuleProjection,
                    });
                  }
                  if (vueJobs.length === 0)
                    recordDeclarationEndpointWork(input, project);
                  else slots.push({ kind: 'ready', project });
                  return;
                }
                const start = performance.now();
                const reads = new EpochInputs();
                const prepared = reads.collect(() =>
                  prepareProjectValidation(
                    input,
                    project,
                    closure.members,
                    applicable,
                    implementations,
                    selectedRoots,
                    replaySources,
                  ),
                );
                if (prepared.kind === 'vue-async') {
                  const jobIndex = vueJobs.length;
                  vueJobs.push(prepared.job);
                  slots.push({
                    kind: 'vue-candidate',
                    project,
                    signature: targetSignature,
                    moduleProjection: capturedModuleProjection,
                    requiresPluginObservation,
                    start,
                    reads,
                    jobIndex,
                    job: prepared.job,
                    finish: prepared.finish,
                  });
                  return;
                }
                input.metrics?.record({
                  name: 'declaration-candidate',
                  kind: 'generation',
                  count: 1,
                  durationMs: performance.now() - start,
                });
                if (targetSignature !== undefined) {
                  input.captureProofs?.set(project.generatedConfig, {
                    signature: targetSignature,
                    requiresMappingReceipt: true,
                    requiresPluginObservation,
                    receipt: prepared.receipt,
                    reads,
                    vueExecutionInputs: executionInputs,
                    observedStagedFiles: captureObservedStagedFiles(
                      input.files,
                      reads,
                      executionInputs,
                      capturedModuleProjection?.reads,
                    ),
                    moduleProjection: capturedModuleProjection,
                  });
                }
                if (vueJobs.length === 0) {
                  retainGeneratedExecutionInputs(
                    input.analysis,
                    project.generatedConfig,
                    reads,
                  );
                  result.receipts.push(prepared.receipt);
                  recordDeclarationEndpointWork(
                    input,
                    project,
                    prepared.receipt,
                  );
                } else {
                  slots.push({
                    kind: 'ready',
                    project,
                    receipt: prepared.receipt,
                    reads,
                  });
                }
              },
            );
            if (projection === 'unavailable')
              throw new DeclarationObservationUnavailable(
                `Unbound declaration projection evidence: ${project.generatedConfig}`,
              );
          } catch (error) {
            if (vueJobs.length === 0 || !isExpectedValidationError(error))
              throw error;
            slots.push({ kind: 'error', error });
            break;
          }
          if (workflowMode() !== 'active') continue;
          await setImmediate();
          requestSignal()?.throwIfAborted();
        }
        if (vueJobs.length === 0) return;
        const workerResults = await runVueCandidateJobsConcurrently(vueJobs);
        const members = new VueMemberBindingReplay();
        for (const slot of slots) {
          if (slot.kind === 'error') throw slot.error;
          if (slot.kind === 'ready') {
            if (slot.reads !== undefined) {
              retainGeneratedExecutionInputs(
                input.analysis,
                slot.project.generatedConfig,
                slot.reads,
              );
            }
            if (slot.receipt !== undefined) result.receipts.push(slot.receipt);
            recordDeclarationEndpointWork(input, slot.project, slot.receipt);
            continue;
          }
          const workerOutcome = workerResults[slot.jobIndex]!;
          if (slot.kind === 'vue-plugin') {
            if (workerOutcome.kind === 'error') throw workerOutcome.error;
            slot.job.finalize(workerOutcome.value, members);
            if (slot.signature !== undefined) {
              input.captureProofs?.set(slot.project.generatedConfig, {
                signature: slot.signature,
                requiresMappingReceipt: false,
                requiresPluginObservation: true,
                vueExecutionInputs: slot.project.executionInputs,
                observedStagedFiles: captureObservedStagedFiles(
                  input.files,
                  slot.project.executionInputs,
                  slot.moduleProjection?.reads,
                ),
                moduleProjection: slot.moduleProjection,
              });
            }
            recordDeclarationEndpointWork(input, slot.project);
            continue;
          }
          try {
            if (workerOutcome.kind === 'error') throw workerOutcome.error;
            const receipt = slot.reads.collect(() =>
              slot.finish(slot.job.finalize(workerOutcome.value, members)),
            );
            if (slot.signature !== undefined) {
              input.captureProofs?.set(slot.project.generatedConfig, {
                signature: slot.signature,
                requiresMappingReceipt: true,
                requiresPluginObservation: slot.requiresPluginObservation,
                receipt,
                reads: slot.reads,
                vueExecutionInputs: slot.project.executionInputs,
                observedStagedFiles: captureObservedStagedFiles(
                  input.files,
                  slot.reads,
                  slot.project.executionInputs,
                  slot.moduleProjection?.reads,
                ),
                moduleProjection: slot.moduleProjection,
              });
            }
            retainGeneratedExecutionInputs(
              input.analysis,
              slot.project.generatedConfig,
              slot.reads,
            );
            result.receipts.push(receipt);
            recordDeclarationEndpointWork(input, slot.project, receipt);
          } finally {
            input.metrics?.record({
              name: 'declaration-candidate',
              kind: 'generation',
              count: 1,
              durationMs: performance.now() - slot.start,
            });
          }
        }
      }),
    );
  } catch (error) {
    if (!isExpectedValidationError(error)) throw error;
    result.state =
      error instanceof DeclarationObservationUnavailable
        ? 'unavailable'
        : 'denied';
    result.diagnostics.push(
      error instanceof Error ? error.message : String(error),
    );
  }
  return executionReceipts;
}

function readProjects(
  input: DeclarationValidationInput,
  executionReceipts: Map<string, EpochInputs>,
): Map<string, CandidateProject> {
  return new Map(
    input.targets.map((target) => {
      if ((target.preset ?? target.checker) === 'vue-tsc') {
        const { parsed, identity, inputs } = readVueExecutionLeaf(
          target,
          input.files,
        );
        if (parsed.errors.length > 0)
          throw new DeclarationContextConflict(
            `Cannot parse Vue declaration context candidate: ${target.generatedConfig}`,
          );
        target.executionIdentity = identity;
        executionReceipts.set(target.generatedConfig, inputs);
        return [
          target.generatedConfig,
          { ...target, parsed, executionInputs: inputs },
        ];
      }
      const system = observedConfigSystem(ts, target.generatedConfig);
      const parsed = ts.getParsedCommandLineOfConfigFile(
        target.generatedConfig,
        {},
        {
          ...system,
          readFile: (file) =>
            input.files.get(normalizeAbsolutePath(file)) ??
            system.readFile(file),
          fileExists: (file) =>
            input.files.has(normalizeAbsolutePath(file)) ||
            system.fileExists(file),
          onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
            throw new DeclarationContextConflict(
              ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
            );
          },
        },
      );
      if (parsed === undefined || parsed.errors.length > 0)
        throw new DeclarationContextConflict(
          `Cannot parse declaration context candidate: ${target.generatedConfig}`,
        );
      return [target.generatedConfig, { ...target, parsed }];
    }),
  );
}

function referenceClosure(
  root: CandidateProject,
  projects: ReadonlyMap<string, CandidateProject>,
): { members: CandidateProject[] } | { error: Error } {
  const visited = new Set<string>();
  const active = new Set<string>();
  const result: CandidateProject[] = [];
  const visit = (project: CandidateProject): Error | undefined => {
    if (active.has(project.generatedConfig))
      return new DeclarationContextConflict(
        `Declaration context reference cycle: ${project.generatedConfig}`,
      );
    if (visited.has(project.generatedConfig)) return undefined;
    active.add(project.generatedConfig);
    result.push(project);
    const references = project.parsed.projectReferences ?? [];
    for (const reference of references) {
      const target = projects.get(
        normalizeAbsolutePath(ts.resolveProjectReferencePath(reference)),
      );
      if (target === undefined)
        return new DeclarationObservationUnavailable(
          `Unbound declaration context reference: ${reference.path}`,
        );
      const error = visit(target);
      if (error !== undefined) return error;
    }
    active.delete(project.generatedConfig);
    visited.add(project.generatedConfig);
    return undefined;
  };
  const error = visit(root);
  return error === undefined ? { members: result } : { error };
}

function declarationReplaySources(
  sources: ReadonlyMap<string, readonly ProjectionSource[]>,
  project: CandidateProject,
  closure: readonly CandidateProject[],
  decisions: readonly DeclarationContextDecision[],
  selectedRoots: ReadonlyMap<string, readonly DeclarationContextDecision[]>,
): Map<string, ProjectionSource> {
  const selected = new Set([project.sourceConfig]);
  for (const { selection } of decisions)
    if (selection.state === 'local' || selection.state === 'selected')
      selected.add(selection.config);
  const result = new Map<string, ProjectionSource>();
  for (const { sourceConfig } of closure) {
    if (!selected.has(sourceConfig) && !selectedRoots.has(sourceConfig))
      continue;
    const source = sources
      .get(sourceConfig)
      ?.find(({ context }) => context.inputs.typescriptVersion === ts.version);
    if (source !== undefined) result.set(sourceConfig, source);
  }
  return result;
}

function moduleSourcesForProject(
  project: CandidateProject,
  sources: readonly ProjectionSource[],
): readonly ProjectionSource[] {
  const relevant = sources.filter(({ entry, context }) =>
    canContainModuleProjectionInputs(entry, context.id),
  );
  const prior = project.outputProjection;
  const hasEquivalentOutput =
    workflowMode() === 'active' &&
    relevant.length === 1 &&
    prior?.equivalence?.sourceContextId === relevant[0]!.context.id &&
    hasEquivalentOutputExecutionInputs(prior) &&
    prior.sourceConfig === project.sourceConfig &&
    prior.generatedConfig === project.generatedConfig &&
    !project.parsed.projectReferences?.length &&
    prior.roots.length === project.parsed.fileNames.length &&
    prior.roots.every(
      (file, index) => file === project.parsed.fileNames[index],
    ) &&
    prior.optionsVersion ===
      analysisHash(effectiveCompilerOptions(project.parsed.options));
  return hasEquivalentOutput ? [] : relevant;
}

function fileKey(
  input: DeclarationValidationInput,
  file: string,
  config: string,
): string {
  const identity = input.targets.find(
    (target) => target.sourceConfig === config,
  )?.executionIdentity;
  return identity === undefined
    ? compilerFileKey(file)
    : vueCompilerPathPolicy(identity).key(file);
}

function expectedContexts(
  key: (file: string) => string,
  closure: readonly CandidateProject[],
  decisions: readonly DeclarationContextDecision[],
): Map<string, CandidateProject> {
  const expected = new Map<string, CandidateProject>();
  const spellings = new Map<string, string>();
  for (const decision of decisions) {
    const selection = decision.selection;
    if (selection.state !== 'selected' && selection.state !== 'local')
      throw new DeclarationObservationUnavailable(
        `${decision.consumerConfig}: ${decision.file.lexicalPath}: ${selection.reason}`,
      );
    const owner = closure.find(
      (candidate) => candidate.sourceConfig === selection.config,
    );
    if (owner === undefined)
      throw new DeclarationContextConflict(
        `Missing declaration context provider: ${selection.config}`,
      );
    const identity = key(decision.file.lexicalPath);
    const previousFile = spellings.get(identity);
    const previous =
      previousFile === undefined ? undefined : expected.get(previousFile);
    if (
      previous !== undefined &&
      previous.generatedConfig !== owner.generatedConfig
    )
      throw new DeclarationContextConflict(
        `Conflicting declaration contexts: ${decision.file.lexicalPath}`,
      );
    if (previousFile !== undefined) expected.delete(previousFile);
    spellings.set(identity, decision.file.lexicalPath);
    expected.set(decision.file.lexicalPath, owner);
    checkOwner(owner);
  }
  for (const [file, owner] of expected) {
    const identity = key(file);
    if (owner.parsed.fileNames.every((member) => key(member) !== identity))
      throw new DeclarationContextConflict(
        `Declaration is no longer an input of ${owner.sourceConfig}: ${file}`,
      );
  }
  return expected;
}

function checkOwner(owner: CandidateProject): void {
  if (!['tsc', 'vue-tsc'].includes(owner.preset ?? owner.checker))
    throw new DeclarationObservationUnavailable(
      `Declaration context checking is not qualified for ${owner.checker}: ${owner.sourceConfig}`,
    );
  const options = owner.parsed.options;
  if (!options.composite || options.declaration === false || options.noEmit)
    throw new DeclarationContextConflict(
      `Invalid declaration context reference target: ${owner.generatedConfig}`,
    );
}

type PreparedProjectValidation =
  | { readonly kind: 'ready'; readonly receipt: DeclarationContextReceipt }
  | {
      readonly kind: 'vue-async';
      readonly job: VueCandidateProcessJob<DeclarationCandidateObservation>;
      readonly finish: (
        observation: DeclarationCandidateObservation,
      ) => DeclarationContextReceipt;
    };

function prepareProjectValidation(
  input: DeclarationValidationInput,
  project: CandidateProject,
  closure: readonly CandidateProject[],
  decisions: readonly DeclarationContextDecision[],
  implementations: readonly { file: string; provider: string }[],
  selectedRoots: ReadonlyMap<string, readonly DeclarationContextDecision[]>,
  replaySources: ReadonlyMap<string, ProjectionSource>,
): PreparedProjectValidation {
  const key = project.executionIdentity
    ? vueCompilerPathPolicy(project.executionIdentity).key
    : compilerFileKey;
  const expected = expectedContexts(key, closure, decisions);
  const preset = project.preset ?? project.checker;
  if (
    preset !== 'tsc' &&
    preset !== 'vue-tsc' &&
    !(preset === 'tsgo' && expected.size === 0)
  )
    throw new DeclarationObservationUnavailable(
      `Declaration context consumption is not qualified for ${project.checker}: ${project.sourceConfig}`,
    );
  const selected = new Map(expected);
  const selectedKeys = new Set(expected.keys().map(key));
  for (const owner of closure) {
    const roots = selectedRoots.get(owner.sourceConfig) ?? [];
    for (const { file } of roots) {
      const identity = key(file.lexicalPath);
      if (selectedKeys.has(identity)) continue;
      selectedKeys.add(identity);
      selected.set(file.lexicalPath, owner);
    }
  }
  const candidate: DeclarationCandidateInput = {
    ...project,
    files: input.files,
    coverage: input.coverage!,
    roots: closure.flatMap((member) => member.parsed.fileNames),
    configs: closure.map((member) => member.generatedConfig),
    declarations: expected.keys().toArray(),
    referenceInputs: implementations.map((item) => item.file),
    referenceProjects: closure,
    admissibleDeclarations: selected.keys().toArray(),
    requiresDelegationProof: decisions.some(
      (decision) => decision.selection.state === 'selected',
    ),
    metrics: input.metrics,
  };
  const seeds = decisions.filter(
    (decision) => decision.consumerConfig === project.sourceConfig,
  );
  const evidence = input.analysis.declarationEvidence ?? [];
  if (project.executionIdentity && candidate.requiresDelegationProof)
    assertVueDeclarationDelegationQualified(project.executionIdentity);
  const referenceMap = createNativeCandidateReferenceMap(candidate);
  const requiredFiles = [
    ...candidate.declarations,
    ...(candidate.referenceInputs ?? []),
  ];
  const mapped = new Map(
    requiredFiles.map((file) => [file, referenceMap?.lookup(file)]),
  );
  let observation: DeclarationCandidateObservation | undefined;
  if (
    referenceMap &&
    mapped.values().every((mapping) => mapping?.qualified) &&
    !hasVueCandidatePlugins(project.executionIdentity)
  ) {
    const replay =
      candidate.declarations.length === 0
        ? { sources: [], requests: [], mappings: [] }
        : replayNativeDeclarationRequests({
            candidate,
            seeds,
            selected,
            nativeEvidence: replaySources,
            lookupMapping: referenceMap.lookup,
            fileKey: key,
          });
    if (replay) {
      for (const mapping of replay.mappings) mapped.set(mapping.file, mapping);
      observation = {
        ...replay,
        mappings: mapped
          .values()
          .filter((mapping) => mapping !== undefined)
          .toArray(),
        authority: referenceMap.authority,
        compilerVersion: referenceMap.compilerVersion,
        contextId: nativeFingerprint([
          referenceMap.authority,
          project.generatedConfig,
          replay.requests,
          [...mapped],
        ]),
      };
    }
  }
  const finish = (
    resolvedObservation: DeclarationCandidateObservation,
  ): DeclarationContextReceipt =>
    finishProjectValidation({
      candidate,
      closure,
      decisions,
      evidence,
      expected,
      implementations,
      input,
      key,
      observation: resolvedObservation,
      project,
      referenceMap,
      seeds,
      selected,
    });
  if (observation === undefined && preset === 'vue-tsc') {
    return {
      kind: 'vue-async',
      job: prepareVueDeclarationCandidateJob(
        candidate,
        project.executionInputs,
        input.moduleProjectionCache?.files === input.files &&
          closure.every(
            (member) =>
              member.executionIdentity &&
              !hasVueCandidatePlugins(member.executionIdentity),
          )
          ? input.moduleProjectionCache
          : undefined,
      ),
      finish,
    };
  }
  return {
    kind: 'ready',
    receipt: finish(
      observation ??
        observeOrRestoreNativeDeclarationCandidate(
          candidate,
          input.moduleProjectionCache?.files === input.files
            ? input.moduleProjectionCache
            : undefined,
        ),
    ),
  };
}

function isDeclarationCandidateObservation(
  value: unknown,
): value is DeclarationCandidateObservation {
  return (
    isPlainRecord(value) &&
    isPlainRecord(value.authority) &&
    typeof value.contextId === 'string' &&
    value.compilerVersion === ts.version &&
    Array.isArray(value.sources) &&
    Array.isArray(value.mappings) &&
    Array.isArray(value.requests)
  );
}

function nativeDeclarationCandidateIdentity(
  candidate: DeclarationCandidateInput,
  overlayIdentity: string,
): string {
  return analysisHash([
    'native-declaration-candidate-v1',
    ts.version,
    ts.sys.useCaseSensitiveFileNames,
    candidate.checker,
    candidate.sourceConfig,
    candidate.generatedConfig,
    effectiveCompilerOptions(candidate.parsed.options),
    candidate.parsed.fileNames,
    candidate.parsed.projectReferences ?? [],
    candidate.declarations,
    candidate.admissibleDeclarations ?? [],
    candidate.referenceInputs ?? [],
    candidate.roots,
    candidate.coverage.inputVersion,
    overlayIdentity,
  ]);
}

function tryRestoreNativeDeclarationCandidate(
  candidate: DeclarationCandidateInput,
  cache: ModuleProjectionCache,
  identity: string,
): DeclarationCandidateObservation | undefined {
  const previous = cache.analysis.declarationCandidates.readPrevious(
    candidate.generatedConfig,
    candidate.sourceConfig,
  );
  if (previous === undefined || previous.identity !== identity)
    return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(previous.data);
  } catch {
    return undefined;
  }
  if (!isDeclarationCandidateObservation(parsed)) return undefined;
  const restoredReads = new EpochInputs(cache.analysis.inputs);
  try {
    if (!restoredReads.validateSynchronous(previous.reads, cache.replay))
      return undefined;
  } catch {
    return undefined;
  }
  restoredReads.compact();
  restoredReads.publish();
  cache.analysis.declarationCandidates.retain(
    candidate.generatedConfig,
    previous,
  );
  return parsed;
}

function observeOrRestoreNativeDeclarationCandidate(
  candidate: DeclarationCandidateInput,
  cache: ModuleProjectionCache | undefined,
): DeclarationCandidateObservation {
  if (
    cache === undefined ||
    cache.overlayIdentity === undefined ||
    cache.analysis.inputs.toolchainChanged
  )
    return observeNativeDeclarationCandidate(candidate);
  const identity = nativeDeclarationCandidateIdentity(
    candidate,
    cache.overlayIdentity,
  );
  const restored = tryRestoreNativeDeclarationCandidate(
    candidate,
    cache,
    identity,
  );
  if (restored !== undefined) return restored;
  const candidateReads = new EpochInputs(cache.analysis.inputs);
  const computed = candidateReads.collect(() =>
    observeNativeDeclarationCandidate(candidate),
  );
  const physical = candidateReads.snapshot({
    physicalOnly: true,
    sharePhysicalRecords: true,
  });
  if (
    physical !== undefined &&
    physical.length > 0 &&
    physical.every((record) => record.descriptor.kind !== 'glob')
  ) {
    const data = JSON.stringify(computed);
    cache.analysis.declarationCandidates.retain(candidate.generatedConfig, {
      sourceConfig: candidate.sourceConfig,
      generatedConfig: candidate.generatedConfig,
      identity,
      data,
      reads: physical,
      integrity: declarationCandidateIntegrity(
        candidate.sourceConfig,
        candidate.generatedConfig,
        identity,
        data,
        physical,
      ),
    });
  }
  return computed;
}

function finishProjectValidation(options: {
  candidate: DeclarationCandidateInput;
  closure: readonly CandidateProject[];
  decisions: readonly DeclarationContextDecision[];
  evidence: NonNullable<DependencyAnalysisResult['declarationEvidence']>;
  expected: Map<string, CandidateProject>;
  implementations: readonly { file: string; provider: string }[];
  input: DeclarationValidationInput;
  key: (file: string) => string;
  observation: DeclarationCandidateObservation;
  project: CandidateProject;
  referenceMap: ReturnType<typeof createNativeCandidateReferenceMap>;
  seeds: readonly DeclarationContextDecision[];
  selected: Map<string, CandidateProject>;
}): DeclarationContextReceipt {
  const {
    candidate,
    closure,
    decisions,
    evidence,
    expected,
    implementations,
    input,
    key,
    observation,
    project,
    referenceMap,
    seeds,
    selected,
  } = options;
  validateImplementationMappings(implementations, closure, observation);
  for (const mapping of observation.mappings) {
    if (
      !mapping.qualified ||
      mapping.declarationOutput === null ||
      isDeclarationFile(mapping.file)
    )
      continue;
    const provider = closure.find(
      (member) => member.generatedConfig === mapping.referenceConfig,
    );
    if (provider === undefined || !provider.parsed.options.emitDeclarationOnly)
      continue;
    validateDeclarationPackageFormat({
      sourceConfig: provider.sourceConfig,
      sourceFile: mapping.file,
      outputFile: mapping.declarationOutput,
      files: input.files,
      compiler: provider.executionIdentity?.toolchain.tsModule,
      vueProfiles: provider.executionIdentity?.profilesByFileName,
    });
  }
  const sources = new Set(
    observation.sources.map((source) => key(source.file)),
  );
  for (const decision of decisions) {
    if (
      decision.consumerConfig === project.sourceConfig &&
      !sources.has(key(decision.file.lexicalPath))
    )
      throw new DeclarationObservationUnavailable(
        `Selected declaration was not loaded: ${decision.file.lexicalPath}`,
      );
  }
  const mappings = [...expected].map(([file, owner]) => {
    const mapping = observation.mappings.find(
      (item) => key(item.file) === key(file),
    );
    if (!mapping?.qualified)
      throw new DeclarationObservationUnavailable(
        `Checker cannot qualify declaration input mapping: ${file}`,
      );
    const actual = mapping.referenceConfig ?? project.generatedConfig;
    if (actual !== owner.generatedConfig)
      throw new DeclarationContextConflict(
        `Declaration context mismatch: ${file}; ${project.generatedConfig} selects ${owner.generatedConfig}, but the generated reference order maps it to ${actual}.`,
      );
    return {
      file,
      sourceConfig: owner.sourceConfig,
      referenceConfig: actual,
      loaded: sources.has(key(file)),
    };
  });
  const reached = validateConsumerDeclarationRequests({
    candidate,
    seeds,
    selected,
    closure,
    observation,
    fileKey: key,
    evidence,
    referenceMap,
  });
  const seen = new Set(mappings.map((mapping) => key(mapping.file)));
  for (const mapping of reached)
    if (!seen.has(key(mapping.file))) mappings.push(mapping);
  return {
    version: 3,
    authority: observation.authority,
    contextId: observation.contextId,
    generatedConfig: project.generatedConfig,
    sourceConfig: project.sourceConfig,
    checker: project.checker,
    compilerVersion: observation.compilerVersion,
    inputFingerprint: nativeFingerprint(
      closure.map((member) => [
        member.generatedConfig,
        effectiveCompilerOptions(member.parsed.options),
        member.parsed.fileNames,
        member.parsed.projectReferences,
      ]),
    ),
    decisionsFingerprint: nativeFingerprint(decisions),
    mappings,
    referenceMappings: observation.mappings,
    requests: observation.requests,
  };
}

function declarationTargetSignature(options: {
  project: CandidateProject;
  closure: readonly CandidateProject[];
  coverage: SourceConfigCoverageIndex;
  files: ReadonlyMap<string, string>;
  packageFiles: ReadonlyMap<string, string>;
  applicable: readonly DeclarationContextDecision[];
  implementations: readonly { file: string; provider: string }[];
  selectedRoots: ReadonlyMap<string, readonly DeclarationContextDecision[]>;
  evidence: NonNullable<DependencyAnalysisResult['declarationEvidence']>;
  moduleSources: readonly ProjectionSource[];
  inactive: ReadonlySet<string>;
  requiresMappingReceipt: boolean;
  requiresPluginObservation: boolean;
}): string {
  const {
    project,
    closure,
    coverage,
    files,
    packageFiles,
    applicable,
    implementations,
    selectedRoots,
    evidence,
    moduleSources,
    inactive,
    requiresMappingReceipt,
    requiresPluginObservation,
  } = options;
  const closureSources = new Set(closure.map((member) => member.sourceConfig));
  return analysisHash({
    sourceConfig: project.sourceConfig,
    generatedConfig: project.generatedConfig,
    checker: project.checker,
    preset: project.preset ?? null,
    executionRoot: project.executionRoot ?? null,
    coverageVersion: coverage.inputVersion,
    requiresMappingReceipt,
    requiresPluginObservation,
    outputProjection: project.outputProjection ?? null,
    closure: closure.map((member) => ({
      sourceConfig: member.sourceConfig,
      generatedConfig: member.generatedConfig,
      checker: member.checker,
      preset: member.preset ?? null,
      stagedContent: files.get(member.generatedConfig) ?? null,
      options: effectiveCompilerOptions(member.parsed.options),
      fileNames: member.parsed.fileNames,
      projectReferences: member.parsed.projectReferences ?? null,
      vueIdentity:
        member.executionIdentity === undefined
          ? null
          : {
              toolchainPaths: member.executionIdentity.toolchain.paths,
              versions: member.executionIdentity.toolchain.versions,
              configClosure: member.executionIdentity.configClosure,
              vueOptions: member.executionIdentity.vueOptions,
            },
    })),
    packageFiles: [...packageFiles],
    applicable,
    implementations,
    selectedRoots: closure.map((member) => [
      member.sourceConfig,
      selectedRoots.get(member.sourceConfig) ?? [],
    ]),
    // Restored and live file identities can enumerate physical fields in
    // different orders. Keep declaration and request order in the proof.
    evidence: evidence
      .filter((item) => closureSources.has(item.sourceConfig))
      .map((item) => ({
        ...item,
        declarations: item.declarations.map((declaration) => ({
          ...declaration,
          file: nativeFingerprint(declaration.file),
        })),
      })),
    moduleSources:
      moduleSources.length === 0
        ? null
        : {
            contexts: moduleSources.map(({ context }) => context.id),
            inactive: [...inactive],
          },
  });
}

function captureObservedStagedFiles(
  files: ReadonlyMap<string, string>,
  ...inputs: readonly (EpochInputs | undefined)[]
): ReadonlyMap<string, string | undefined> {
  const observed = new Map<string, string | undefined>();
  for (const scope of inputs) {
    if (scope === undefined) continue;
    for (const file of scope.paths) {
      if (!observed.has(file)) observed.set(file, files.get(file));
    }
  }
  return observed;
}

async function tryReuseDeclarationProof(options: {
  proof: ProducerDeclarationTargetProof | undefined;
  signature: string;
  requiresMappingReceipt: boolean;
  requiresPluginObservation: boolean;
  files: ReadonlyMap<string, string>;
  replay: EpochInputReplay;
}): Promise<ProducerDeclarationTargetProof | undefined> {
  const {
    proof,
    signature,
    requiresMappingReceipt,
    requiresPluginObservation,
    files,
    replay,
  } = options;
  if (
    proof === undefined ||
    proof.signature !== signature ||
    proof.requiresMappingReceipt !== requiresMappingReceipt ||
    proof.requiresPluginObservation !== requiresPluginObservation
  )
    return undefined;
  if (proof.observedStagedFiles !== undefined) {
    for (const [file, expected] of proof.observedStagedFiles)
      if (files.get(file) !== expected) return undefined;
  }
  try {
    if (proof.vueExecutionInputs !== undefined)
      await proof.vueExecutionInputs.assertStable(undefined, replay);
    if (proof.reads !== undefined)
      await proof.reads.assertStable(undefined, replay);
    if (proof.moduleProjection !== undefined)
      await proof.moduleProjection.reads.assertStable(undefined, replay);
  } catch (error) {
    if (error instanceof AnalysisInputDriftError) return undefined;
    throw error;
  }
  return proof;
}
