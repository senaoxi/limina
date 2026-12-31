import { getCheckerSemanticFamily } from '../build-graph/checker-semantic-authority';
import { classifyImportRuntime } from '../import-analysis/runtime-evidence';
import type { ImportAnalysisContext } from '../import-analysis/types';
import type { ProjectInfo } from '../import-graph/context';
import type {
  ProjectDependency,
  ProjectDependencyCollection,
  ProjectDependencyObservation,
} from '../project-dependencies/contracts';
import type { WorkspaceLookupIndex } from '../workspace/lookup';
import {
  type PhysicalResourceEvidence,
  ResourceResolver,
} from './resource-resolver';

export type ResourceProjectImport =
  | ProjectDependency
  | Exclude<ProjectDependencyObservation, { kind: 'unmapped-generated' }>;

export interface ResourceImportFact {
  readonly checkerName: string;
  readonly physical: PhysicalResourceEvidence;
}

export type ResourceProjectFacts = ReadonlyMap<
  ResourceProjectImport,
  readonly ResourceImportFact[]
>;

export interface ResourceProjectFactRequest {
  readonly checkerNames: readonly string[];
  readonly collection: ProjectDependencyCollection;
  readonly project: ProjectInfo;
  readonly resolveCheckerImportEvidence: ImportAnalysisContext['resolveCheckerImportEvidence'];
}

export class ResourceFactCollector {
  readonly #workspaceLookup: WorkspaceLookupIndex;
  readonly #resolver: ResourceResolver;

  constructor(workspaceLookup: WorkspaceLookupIndex) {
    this.#workspaceLookup = workspaceLookup;
    this.#resolver = new ResourceResolver(
      (manifestPath) =>
        workspaceLookup.findNearestPackageScopeInfo(manifestPath)?.manifest,
    );
  }

  #collectImport(
    request: ResourceProjectFactRequest,
    dependency: ResourceProjectImport,
    esmPaths: Map<string, string>,
  ): readonly ResourceImportFact[] | undefined {
    let facts: ResourceImportFact[] | undefined;
    const { project, resolveCheckerImportEvidence } = request;
    const { evidence, importRecord, resolutionMode } = dependency;
    const [checkerPreset] = project.checkerPresets;
    const evidenceChecker =
      checkerPreset !== undefined &&
      project.checkerPresets.length === 1 &&
      getCheckerSemanticFamily(checkerPreset) ===
        evidence.context.authority.family
        ? checkerPreset
        : undefined;
    for (const checkerName of request.checkerNames) {
      // A tsgo execution can carry the tsc preset. Both use the same host
      // Compiler API occurrence, including its import/require resolution mode.
      const canReuse =
        evidenceChecker !== undefined &&
        (checkerName === evidenceChecker ||
          (evidence.context.authority.family === 'typescript' &&
            (checkerName === 'tsc' || checkerName === 'tsgo')));
      const runtimeEvidence =
        (canReuse ? evidence.runtime : undefined) ??
        classifyImportRuntime(
          resolveCheckerImportEvidence,
          importRecord,
          project,
        );
      if (
        runtimeEvidence.classification !== 'resource' ||
        runtimeEvidence.runtime.kind === 'asserted-virtual' ||
        runtimeEvidence.runtime.kind === 'unsupported'
      ) {
        continue;
      }
      (facts ??= []).push(
        Object.freeze({
          checkerName,
          physical: this.#resolver.resolve(
            { importRecord, options: project.options, resolutionMode },
            esmPaths,
          ),
        }),
      );
    }
    return facts === undefined ? undefined : Object.freeze(facts);
  }

  collect(request: ResourceProjectFactRequest): ResourceProjectFacts {
    const facts = new Map<
      ResourceProjectImport,
      readonly ResourceImportFact[]
    >();
    if (request.checkerNames.length === 0) return facts;
    const { dependencies, observations } = request.collection;
    const esmPaths = new Map<string, string>();
    for (const imports of [dependencies, observations]) {
      for (const dependency of imports) {
        if (
          !('importRecord' in dependency) ||
          this.#workspaceLookup.findOwnerForFile(
            dependency.importRecord.filePath,
          ) === null
        ) {
          continue;
        }
        const resources = this.#collectImport(request, dependency, esmPaths);
        if (resources !== undefined) facts.set(dependency, resources);
      }
    }
    return facts;
  }

  dispose(): void {
    this.#resolver.dispose();
  }
}
