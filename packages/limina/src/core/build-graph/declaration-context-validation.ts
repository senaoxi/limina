import type { VueProjectSemanticIdentity } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import ts from 'typescript';
import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import { vueCompilerPathPolicy } from '../../checker/vue-semantic-identity';
import type {
  DeclarationContextDecision,
  DeclarationContextReceipt,
} from '../../domain/analysis/declaration-context';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { retainGeneratedExecutionInputs } from '../analysis-cache/generated-execution-inputs';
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
  observeVueDeclarationCandidate,
  observeVueGeneratedExecutionInputs,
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
  moduleProjectionInputs,
  validateModuleProjection,
} from './module-projection';
import { nativeEvidenceEntries } from './native-analysis-payload';
import { replayNativeDeclarationRequests } from './native-declaration-replay';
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
}
export interface DeclarationValidationInput {
  analysis: DependencyAnalysisResult;
  dependencyEdges?: readonly GeneratedDependencyEdge[];
  files: ReadonlyMap<string, string>;
  moduleProjectionCache?: ModuleProjectionCache;
  coverage?: SourceConfigCoverageIndex;
  targets: readonly DeclarationValidationTarget[];
  metrics?: AnalysisMetricsRecorder;
}
interface CandidateProject extends DeclarationValidationTarget {
  parsed: ts.ParsedCommandLine;
  executionInputs?: EpochInputs;
}
class DeclarationContextConflict extends Error {}

/**
 * Check the staged graph without changing its roots or reference edges.
 */
export function validateDeclarationContexts(
  input: DeclarationValidationInput,
): VueExecutionReceipts {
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
  const moduleInputs = moduleProjectionInputs(input.analysis);
  const result: NonNullable<DependencyAnalysisResult['declarationValidation']> =
    {
      state: 'admitted',
      diagnostics: [],
      receipts: [],
    };
  input.analysis.declarationValidation = result;
  const executionReceipts = new Map<string, EpochInputs>();
  try {
    if (input.coverage === undefined)
      throw new DeclarationObservationUnavailable(
        'Declaration Coverage is unavailable.',
      );
    const projects = readProjects(input, executionReceipts);
    const scope = createDeclarationValidationScope({
      decisions,
      evidence: input.analysis.declarationEvidence ?? [],
      fileKey: (file, config) => fileKey(input, file, config),
    });
    for (const project of projects.values()) {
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
      const moduleProjection = validateModuleProjection({
        ...project,
        files: input.files,
        requests: moduleInputs.get(project.sourceConfig) ?? [],
        cache: input.moduleProjectionCache,
      });
      if (moduleProjection !== undefined)
        retainGeneratedExecutionInputs(
          input.analysis,
          project.generatedConfig,
          moduleProjection.reads,
          moduleProjection.stagedFiles,
        );
      const applicable = scope(project.sourceConfig);
      const implementations = referenceInputs.get(project.sourceConfig) ?? [];
      const requiresMappingReceipt =
        applicable.length > 0 || implementations.length > 0;
      if (!requiresMappingReceipt) {
        if (
          project.executionInputs !== undefined &&
          hasVueCandidatePlugins(project.executionIdentity)
        )
          observeVueGeneratedExecutionInputs(
            {
              ...project,
              files: input.files,
              coverage: input.coverage,
              configs: referenceClosure(project, projects).map(
                (member) => member.generatedConfig,
              ),
              metrics: input.metrics,
            },
            project.executionInputs,
          );
        recordDeclarationEndpointWork(input, project);
        continue;
      }
      const closure = referenceClosure(project, projects);
      const start = performance.now();
      try {
        const reads = new EpochInputs();
        const receipt = reads.collect(() =>
          validateProject(
            input,
            project,
            closure,
            applicable,
            implementations,
            selectedRoots,
          ),
        );
        retainGeneratedExecutionInputs(
          input.analysis,
          project.generatedConfig,
          reads,
        );
        result.receipts.push(receipt);
        recordDeclarationEndpointWork(input, project, receipt);
      } finally {
        input.metrics?.record({
          name: 'declaration-candidate',
          kind: 'generation',
          count: 1,
          durationMs: performance.now() - start,
        });
      }
    }
  } catch (error) {
    if (
      !(error instanceof DeclarationObservationUnavailable) &&
      !(error instanceof DeclarationContextConflict)
    )
      throw error;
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
): CandidateProject[] {
  const visited = new Set<string>();
  const active = new Set<string>();
  const result: CandidateProject[] = [];
  const visit = (project: CandidateProject): void => {
    if (active.has(project.generatedConfig))
      throw new DeclarationContextConflict(
        `Declaration context reference cycle: ${project.generatedConfig}`,
      );
    if (visited.has(project.generatedConfig)) return;
    active.add(project.generatedConfig);
    result.push(project);
    const references = project.parsed.projectReferences ?? [];
    for (const reference of references) {
      const target = projects.get(
        normalizeAbsolutePath(ts.resolveProjectReferencePath(reference)),
      );
      if (target === undefined)
        throw new DeclarationObservationUnavailable(
          `Unbound declaration context reference: ${reference.path}`,
        );
      visit(target);
    }
    active.delete(project.generatedConfig);
    visited.add(project.generatedConfig);
  };
  visit(root);
  return result;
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

function validateProject(
  input: DeclarationValidationInput,
  project: CandidateProject,
  closure: readonly CandidateProject[],
  decisions: readonly DeclarationContextDecision[],
  implementations: readonly { file: string; provider: string }[],
  selectedRoots: ReadonlyMap<string, readonly DeclarationContextDecision[]>,
): DeclarationContextReceipt {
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
            nativeEvidence: nativeEvidenceEntries(input.analysis),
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
  observation ??=
    preset === 'vue-tsc'
      ? observeVueDeclarationCandidate(candidate, project.executionInputs)
      : observeNativeDeclarationCandidate(candidate);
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
