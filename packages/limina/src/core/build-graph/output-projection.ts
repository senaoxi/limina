import { readPhysicalTypeScriptContent } from '#utils/typescript-bom';
import { workflowMode } from '#utils/workflow-mode';
import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import { vueCompilerPathPolicy } from '../../checker/vue-semantic-identity';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import { EpochInputReplay, EpochInputs } from '../analysis-cache/epoch-inputs';
import { retainEquivalentOutputExecutionInputs } from '../analysis-cache/execution-inputs';
import { retainGeneratedExecutionInputs } from '../analysis-cache/generated-execution-inputs';
import { analysisHash, nativeContextId } from '../analysis-cache/identity';
import type { NativeAnalysisCache } from '../analysis-cache/native-cache';
import {
  type NativeContextInputReceipt,
  nativeContextInputReceipt,
} from '../analysis-cache/native-context-input-receipt';
import { createTypeScriptDependencyContext } from '../typescript-semantic';
import { compilerFileKey } from '../typescript-semantic/compiler-coverage';
import { effectiveCompilerOptions } from '../typescript-semantic/compiler-options';
import type {
  TypeScriptSemanticDependencyContext,
  TypeScriptSemanticProject,
} from '../typescript-semantic/contracts';
import { projectNativeDeclarationClosure } from '../typescript-semantic/native-closure';
import { recordNativeOutputPage, recordOutputReceipt } from './endpoint-work';
import {
  jsonMembershipInputs,
  validateJsonInputMembership,
} from './json-input-membership';
import type { ModuleProjectionCache } from './module-projection';
import {
  archiveNativeAnalysisEntry,
  retainNativeAnalysis,
  retainNativeEntry,
} from './native-analysis-evidence';
import { hasCandidateImpact } from './native-compilation-assessment';
import { proveNativeOutputEquivalence } from './native-output-equivalence';
import {
  outputSemanticProject,
  type StagedOutputView,
} from './output-projection-context';
import type { GeneratedGraphPreparationState } from './prepare-state';
import type { SourceProject } from './types';
import { collectVueOutputDependencies } from './vue-output-projection';
// Independent of config-type-directives receipts: covers output governance.
export interface OutputProjectionReceipt {
  scope: 'existing-output-relations';
  version: 3;
  sourceConfig: string;
  generatedConfig: string;
  sourceTarget: number | null;
  outputTarget: number | null;
  contextId: string | null;
  equivalence?: { sourceContextId: string; outputContextId: string };
  vueContextId?: string;
  optionsVersion: string;
  roots: string[];
  covered: { file: string; owner: string; outputConfig: string }[];
}
interface ProjectionInput {
  project: SourceProject;
  state: GeneratedGraphPreparationState;
  staged: StagedOutputView;
  moduleProjectionCache?: ModuleProjectionCache;
  cache?: NativeAnalysisCache;
  metrics?: AnalysisMetricsRecorder;
}
function dependencies(
  context: TypeScriptSemanticDependencyContext,
  project: TypeScriptSemanticProject,
): Map<string, string> {
  const snapshot = context.nativeEvidence;
  if (snapshot === undefined)
    throw new Error(
      `Output compilation evidence is unavailable: ${project.configPath}`,
    );
  for (const context of snapshot.contexts)
    if (context.inputs.config === project.configPath)
      validateJsonInputMembership(
        jsonMembershipInputs(snapshot, context.id).values(),
        project.fileNames,
        project.configPath,
      );
  for (const obligation of snapshot.obligations) {
    if (
      obligation.consumerConfigId === project.configPath &&
      summarizeCompilationObligation(obligation) === 'unknown' &&
      obligation.structure.state !== 'satisfied' &&
      hasCandidateImpact(snapshot, obligation)
    )
      throw new Error(
        `Unproved output compilation relation: ${project.configPath}: ${obligation.id}`,
      );
  }
  const projection = projectNativeDeclarationClosure(context, project);
  return new Map(
    projection.requirements.map(({ occurrence, requirement }) => [
      requirement.targetFileName,
      occurrence.filePath,
    ]),
  );
}
function baseReceipt(
  project: SourceProject,
  output: TypeScriptSemanticProject,
): OutputProjectionReceipt {
  return {
    scope: 'existing-output-relations',
    version: 3,
    sourceConfig: project.configPath,
    generatedConfig: project.outputConfigPath,
    sourceTarget: project.options.target ?? null,
    outputTarget: output.options.target ?? null,
    optionsVersion: analysisHash(effectiveCompilerOptions(output.options)),
    roots: [...output.fileNames],
    contextId: null,
    covered: [],
  };
}
function frameworkReceipt(
  project: SourceProject,
  receipt: OutputProjectionReceipt,
): OutputProjectionReceipt {
  if (receipt.sourceTarget !== receipt.outputTarget)
    throw new Error(
      `Output projection capability is incomplete for ${project.semanticAuthority.family}: ${project.configPath} -> outputs.target -> ${project.outputConfigPath}`,
    );
  return receipt;
}
function outputFileKey(project: SourceProject): (file: string) => string {
  const vue = project.context.vueSemanticIdentity;
  return vue === undefined ? compilerFileKey : vueCompilerPathPolicy(vue).key;
}
function foreignOwner(
  owners: Map<string, SourceProject>,
  target: string,
  project: SourceProject,
): SourceProject | undefined {
  const owner = owners.get(outputFileKey(project)(target));
  return owner?.configPath === project.configPath ? undefined : owner;
}
function coveredTarget(
  project: SourceProject,
  owner: SourceProject,
  input: { target: string; contributor: string },
): OutputProjectionReceipt['covered'][number] {
  if (!project.outputReferences.has(owner.outputConfigPath))
    throw new Error(
      `Output projection capability is incomplete: an output dependency is not covered by existing output references.\n  ${project.configPath} -> outputs.target -> ${input.contributor} -> ${input.target}\n  owner: ${owner.configPath}`,
    );
  return {
    file: input.target,
    owner: owner.configPath,
    outputConfig: owner.outputConfigPath,
  };
}
function coverDependencies(options: {
  project: SourceProject;
  owners: Map<string, SourceProject>;
  context: TypeScriptSemanticDependencyContext;
  output: TypeScriptSemanticProject;
}): OutputProjectionReceipt['covered'] {
  const { project, owners, context, output } = options;
  const targets = dependencies(context, output);
  return coverTargets(project, owners, targets);
}
function coverTargets(
  project: SourceProject,
  owners: Map<string, SourceProject>,
  targets: Map<string, string>,
): OutputProjectionReceipt['covered'] {
  const covered: OutputProjectionReceipt['covered'] = [];
  for (const [target, contributor] of targets) {
    const owner = foreignOwner(owners, target, project);
    if (owner !== undefined)
      covered.push(coveredTarget(project, owner, { target, contributor }));
  }
  return covered;
}
function vueReceipt(
  input: ProjectionInput,
  output: TypeScriptSemanticProject,
  owners: Map<string, SourceProject>,
): OutputProjectionReceipt {
  const projection = collectVueOutputDependencies({
    project: input.project,
    output,
    cache: input.cache,
    metrics: input.metrics,
  });
  const receipt = {
    ...baseReceipt(input.project, output),
    vueContextId: projection.contextId,
    covered: coverTargets(input.project, owners, projection.dependencies),
  };
  recordOutputReceipt(input.state.dependencyAnalysis, receipt);
  return receipt;
}
function disposeContext(context: TypeScriptSemanticDependencyContext): void {
  if ('dispose' in context && typeof context.dispose === 'function')
    context.dispose();
}
function nativeReceipt(
  input: ProjectionInput,
  output: TypeScriptSemanticProject,
  owners: Map<string, SourceProject>,
  outputInputs: EpochInputs,
): OutputProjectionReceipt {
  const restored = input.cache?.restoreContext(output);
  const context =
    restored ??
    createTypeScriptDependencyContext(output, {
      analysisCache: input.cache,
      metrics: input.metrics,
    });
  try {
    const { dependencyAnalysis } = input.state;
    const evidence = context.nativeEvidence;
    const contextId = nativeContextId(output);
    if (evidence !== undefined) {
      const receipt = nativeContextInputReceipt(evidence);
      if (receipt === undefined)
        throw new Error(`Unobserved output inputs: ${output.configPath}`);
      retainNativeOutputInputs(input, output, outputInputs, receipt);
      recordNativeOutputPage(
        dependencyAnalysis,
        output.configPath,
        contextId,
        evidence,
      );
      const cache = workflowMode() === 'active' ? input.cache : undefined;
      cache?.finishProjectRecords(output.configPath);
      const proof = evidence.contexts[0];
      const archive =
        proof?.inputs.config === output.configPath &&
        proof.inputs.sourceConfig === input.project.configPath &&
        proof.inputs.config !== proof.inputs.sourceConfig
          ? cache?.archiveNativeSnapshot(
              { recordId: contextId, evidenceContextId: proof.id },
              evidence,
            )
          : undefined;
      if (archive === undefined)
        retainNativeAnalysis(dependencyAnalysis, evidence, output.configPath);
      else
        retainNativeEntry(
          dependencyAnalysis,
          archiveNativeAnalysisEntry(evidence, archive),
        );
    }
    return {
      ...baseReceipt(input.project, output),
      contextId,
      covered: coverDependencies({
        project: input.project,
        owners,
        context,
        output,
      }),
    };
  } finally {
    disposeContext(context);
  }
}
function retainNativeOutputInputs(
  input: ProjectionInput,
  output: TypeScriptSemanticProject,
  parsed: EpochInputs,
  receipt: NativeContextInputReceipt,
): void {
  const files = new Set([
    ...parsed.stagedFiles(),
    ...(receipt.stagedFiles ?? []),
  ]);
  const replay = new EpochInputReplay();
  for (const file of files) {
    if (input.staged.files.has(file)) continue;
    // Caller overlays are not graph artifacts. Their observed text needs its
    // own physical backing before the checker can execute the generated view.
    const value = output.virtualFiles?.get(file);
    if (value === undefined)
      throw new Error(`Unobserved staged input: ${file}`);
    parsed.bind(
      {
        key: JSON.stringify(['staged-physical-backing', file]),
        path: file,
        value,
        read: () => readPhysicalTypeScriptContent(file),
      },
      replay,
    );
  }
  const { dependencyAnalysis } = input.state;
  retainGeneratedExecutionInputs(
    dependencyAnalysis,
    output.configPath,
    parsed,
    [...files],
  );
  retainGeneratedExecutionInputs(
    dependencyAnalysis,
    output.configPath,
    receipt.inputs,
    [],
  );
}

const cachedOwnersByState = new WeakMap<
  GeneratedGraphPreparationState,
  {
    readonly projects: readonly SourceProject[];
    readonly byFileKey: Map<
      (file: string) => string,
      Map<string, SourceProject>
    >;
  }
>();

function outputProjectOwners(
  state: GeneratedGraphPreparationState,
  fileKey: (file: string) => string,
): Map<string, SourceProject> {
  let entry = cachedOwnersByState.get(state);
  if (entry === undefined) {
    entry = {
      projects: state.projectsByChecker.values().toArray().flat(),
      byFileKey: new Map(),
    };
    cachedOwnersByState.set(state, entry);
  }
  let owners = entry.byFileKey.get(fileKey);
  if (owners === undefined) {
    owners = new Map();
    for (const owner of entry.projects) {
      for (const file of owner.ownedFileNames) owners.set(fileKey(file), owner);
    }
    entry.byFileKey.set(fileKey, owners);
  }
  return owners;
}

export async function proveOutputProjection(
  input: ProjectionInput,
): Promise<OutputProjectionReceipt> {
  const fileKey = outputFileKey(input.project);
  const owners = outputProjectOwners(input.state, fileKey);
  const { project, state } = input;
  const parse = () =>
    outputSemanticProject(project, state, owners, input.staged);
  if (project.semanticAuthority.family === 'vue')
    return vueReceipt(input, parse(), owners);
  if (project.semanticAuthority.family !== 'typescript')
    return frameworkReceipt(project, baseReceipt(project, parse()));

  const outputInputs = new EpochInputs();
  const output = outputInputs.collect(parse);
  const proof = await proveNativeOutputEquivalence({
    project,
    state,
    output,
    owners,
    outputInputs,
    moduleProjectionCache: input.moduleProjectionCache,
  });
  if (proof === undefined)
    return nativeReceipt(input, output, owners, outputInputs);

  const receipt: OutputProjectionReceipt = {
    ...baseReceipt(project, output),
    equivalence: {
      sourceContextId: proof.sourceContextId,
      outputContextId: nativeContextId(output),
    },
  };
  outputInputs.compact();
  retainEquivalentOutputExecutionInputs(receipt, [proof.sourceInputs]);
  recordOutputReceipt(state.dependencyAnalysis, receipt);
  retainGeneratedExecutionInputs(
    state.dependencyAnalysis,
    output.configPath,
    outputInputs,
    [...outputInputs.stagedFiles(), ...proof.stagedFiles],
  );
  return receipt;
}
