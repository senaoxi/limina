import { toRelativePath } from '#utils/path';
import { workflowMode } from '#utils/workflow-mode';
import { currentProfile } from '../../application/analysis/observability';
import { observeWork } from '../analysis-profile';
import { shouldInferDeclarationReferenceFromImportRecord } from '../import-graph/declaration-reference-evidence';
import {
  readReferenceGraphFacts,
  type ReferenceGraphFacts,
} from '../project-dependencies/reference-facts';
import {
  activeReferencePurposeIndexes,
  compareIndexedDependencies,
  compareIndexedOccurrences,
  observeReferencePurposeParity,
} from '../project-dependencies/reference-purpose-index';
import { createSourceProjectSemanticContext } from '../project-dependencies/runner';
import { retainDependencyFailure } from './analysis-failure';
import {
  collectDeclarationContextDecisions,
  type DeclarationContextProjection,
} from './declaration-context-decisions';
import { addDeclarationContextReferences } from './declaration-context-references';
import {
  recordCoveredTypeScriptInputs,
  retainNativeAnalysis,
  retainNativeEntry,
} from './native-analysis-evidence';
import { selectReferenceInputs } from './producer-reference-inputs';
import { projectProducerReferences } from './producer-references';
import { formatReferenceBoundaryProblem } from './reference-boundary';
import type {
  ReferenceImportContext,
  ReferenceImportOptions,
} from './reference-import-types';
import { addMappedReference } from './reference-recording';
import {
  addMissingOwnedDeclarationProviderProblem,
  createReferenceTarget,
  isValidReferenceTarget,
  resolveUsableProvider,
} from './reference-target-resolution';
import { recordReferenceSourceWork } from './source-completeness-seal';
import { isLocalPathOutsideActivatedRegions } from './source-projects';
import { collectSupplementalReferenceInputs } from './supplemental-reference-inputs';
import type { GovernedSourceUnit, SourceProject } from './types';

export type { ReferenceImportContext } from './reference-import-types';

function recordRequestGovernanceProblems(
  options: ReferenceImportOptions,
): void {
  const resolvedFilePath = options.projectDependency.resolvedFilePath;
  const { config, activatedRegions } = options.context;
  const isNativeSourceObservation =
    options.projectDependency.targetKind === 'source' &&
    options.projectDependency.nativeFact?.nativeEvidence !== undefined;
  if (
    activatedRegions.findBoundaryForPath(resolvedFilePath) !== null ||
    (isNativeSourceObservation &&
      isLocalPathOutsideActivatedRegions({
        config,
        activatedRegions,
        filePath: resolvedFilePath,
      }))
  ) {
    options.context.problems.push(
      formatReferenceBoundaryProblem({
        config,
        activatedRegions,
        resolvedFilePath,
        project: options.project,
        importRecord: options.importRecord,
      }),
    );
  }
}

export function processDeclarationProviderImport(
  options: ReferenceImportOptions,
  record: typeof addMappedReference = addMappedReference,
): void {
  if (options.projectDependency.referenceRequirement === null) return;
  const requiredFile =
    options.projectDependency.referenceRequirement.targetFileName;
  if (
    options.context.activatedRegions.isInsideActivatedRegion(requiredFile) &&
    !options.context.fileOwnerLookup.get(requiredFile)?.length
  ) {
    options.context.problems.push(
      `Unproved necessary compilation relation: ${requiredFile}; no compiler input owner for ${options.project.configPath}.`,
    );
    return;
  }
  const provider = resolveUsableProvider(options);
  const target = createReferenceTarget({ base: options, provider });
  if (isValidReferenceTarget(options.project.configPath, target)) {
    record({ base: options, target });
  }
}

export function referenceDeclarationScope(
  context: ReferenceImportContext,
  project: SourceProject,
  collection: ReferenceGraphFacts,
): DeclarationContextProjection {
  return collectDeclarationContextDecisions({
    policy: context.projectDependencyCaches.declarationContextPolicy,
    project,
    evidence: collection.declarationEvidence,
    allowUnqualifiedLocal: !['typescript', 'vue'].includes(
      project.semanticAuthority.family,
    ),
    unsupportedDependencies:
      project.semanticAuthority.family === 'typescript'
        ? undefined
        : collection.dependencies,
    coverageIndex: context.projectDependencyCaches.sourceConfigCoverage,
    isWorkspaceFile:
      context.workspaceSourceBoundary.governance?.isWorkspaceFile,
  });
}

function hasOnlyCoveredTypeScriptInputs(
  collection: ReferenceGraphFacts,
): boolean {
  const archived = collection.archivedEvidence?.collection;
  const native = collection.nativeEvidence;
  const isComplete = archived
    ? archived.execution === 'completed' &&
      archived.traversal === 'complete-within-boundary'
    : native?.run === 'completed' &&
      native.completeness.every((row) => row.state !== 'gap');
  return (
    isComplete &&
    collection.failures.length === 0 &&
    collection.observations.length === 0 &&
    collection.unresolvedNativeRecords.length === 0 &&
    collection.dependencies.every(
      (dependency) =>
        dependency.targetKind === 'declaration' ||
        (dependency.nativeFact?.nativeEvidence?.coverage?.state === 'unique' &&
          /\.(?:[cm]?ts|tsx)$/iu.test(dependency.resolvedFilePath)),
    )
  );
}

function addProjectDependencyFailures(options: {
  context: ReferenceImportContext;
  project: SourceProject;
  source?: GovernedSourceUnit;
}): void {
  const collection = readReferenceGraphFacts({
    compilationObligationScope: 'generated-declaration-project-v1',
    caches: options.context.projectDependencyCaches,
    context: createSourceProjectSemanticContext({
      authority: options.project.semanticAuthority,
      project: options.project,
      source: options.source,
      workspaceSourceBoundary: options.context.workspaceSourceBoundary,
    }),
    importAnalysis: options.context.importAnalysis,
  });
  if (
    options.context.analysis &&
    options.source?.semanticAuthority.family === 'typescript' &&
    options.source.executionConfig === undefined &&
    hasOnlyCoveredTypeScriptInputs(collection)
  ) {
    recordCoveredTypeScriptInputs(
      options.context.analysis,
      options.source.configPath,
      options.source.primaryCheckerName,
    );
  }
  recordReferenceSourceWork(
    options.context.projectDependencyCaches,
    options.project.configPath,
    collection.nativeEvidence,
    collection.archivedEvidence,
  );
  const declaration = referenceDeclarationScope(
    options.context,
    options.project,
    collection,
  );
  const isActiveSource = (entry: { importRecord: { filePath: string } }) =>
    declaration.isActiveSource(entry.importRecord.filePath);
  const indexes = activeReferencePurposeIndexes(collection);
  const governance = (
    indexes?.audit.dependencies.map((row) => row.value) ??
    collection.dependencies
  ).filter(isActiveSource);
  const dependencies = indexes
    ? selectReferenceInputs(indexes.declarationReference, declaration)
    : collection.referenceInputs.filter(isActiveSource);
  observeReferencePurposeParity(collection, (indexes) => {
    compareIndexedDependencies(
      'reference-governance',
      governance,
      indexes.audit.dependencies,
      isActiveSource,
    );
    compareIndexedDependencies(
      'declaration-reference',
      dependencies,
      indexes.declarationReference,
      isActiveSource,
    );
  });
  recordReferenceGovernance(options, collection, declaration, governance);
  const { analysis } = options.context;
  const entry = collection.archivedEvidence;
  if (entry && analysis) retainNativeEntry(analysis, entry);
  else retainNativeAnalysis(analysis, collection.nativeEvidence);
  projectProducerReferences(options, dependencies, (record) =>
    processReferenceDependencies(options, dependencies, record),
  );
  processReferenceDependencies(
    options,
    collectSupplementalReferenceInputs({ ...options, dependencies }).filter(
      isActiveSource,
    ),
  );
  addDeclarationContextReferences({
    ...options,
    decisions: declaration.decisions,
    evidence: collection.declarationEvidence,
  });
  processMissingReferenceObservations(
    options,
    collection,
    declaration.isActiveSource,
  );
}

export function recordReferenceGovernance(
  options: { context: ReferenceImportContext; project: SourceProject },
  collection: ReferenceGraphFacts,
  declaration: DeclarationContextProjection,
  governance: ReferenceGraphFacts['dependencies'],
): void {
  recordCollectionGovernance(options, governance);
  addDependencyCollectionFailures(
    options.context,
    collection.failures.filter(
      (failure) =>
        !failure.importRecord ||
        declaration.isActiveSource(failure.importRecord.filePath),
    ),
  );
  options.context.problems.push(...declaration.problems);
  const analysis = options.context.analysis;
  if (!analysis) return;
  if (collection.declarationEvidence)
    (analysis.declarationEvidence ??= []).push(collection.declarationEvidence);
  (analysis.declarationContexts ??= []).push(...declaration.decisions);
  analysis.diagnostics.push(...declaration.diagnostics);
  if (
    declaration.decisions.some((decision) => !('config' in decision.selection))
  )
    analysis.complete = false;
  if (
    declaration.inactiveRequests.size > 0 &&
    (workflowMode() !== 'active' ||
      collection.declarationEvidence?.authority.adapter ===
        'typescript-declarations-v1')
  )
    (analysis.inactiveDeclarationRequests ??= []).push(
      ...declaration.inactiveRequests,
    );
}

function recordCollectionGovernance(
  options: Parameters<typeof addProjectDependencyFailures>[0],
  dependencies: ReferenceGraphFacts['dependencies'],
): void {
  for (const dependency of dependencies)
    recordRequestGovernanceProblems({
      context: options.context,
      fileName: dependency.importRecord.filePath,
      importRecord: dependency.importRecord,
      project: options.project,
      projectDependency: dependency,
    });
}

function addDependencyCollectionFailures(
  context: ReferenceImportContext,
  failures: ReferenceGraphFacts['failures'],
): void {
  if (failures.length > 0) markAnalysisIncomplete(context);
  for (const failure of failures) {
    retainDependencyCollectionFailure(context, failure);
  }
}

function retainDependencyCollectionFailure(
  context: ReferenceImportContext,
  failure: ReferenceGraphFacts['failures'][number],
): void {
  const detail = [
    'Project dependency collection failed while inferring references:',
    `  config: ${toRelativePath(context.config.rootDir, failure.configPath)}`,
    `  framework: ${failure.framework}`,
    `  stage: ${failure.stage}`,
    `  reason: ${failure.reason}`,
  ].join('\n');
  context.analysis?.diagnostics.push(detail);
  retainDependencyFailure(context.projectDependencyCaches, failure, detail);
}

function processReferenceDependencies(
  options: Parameters<typeof addProjectDependencyFailures>[0],
  dependencies: ReferenceGraphFacts['dependencies'],
  record: typeof addMappedReference = addMappedReference,
): void {
  for (const dependency of dependencies) {
    processReferenceDependency(options, dependency, record);
  }
}

function processReferenceDependency(
  options: Parameters<typeof addProjectDependencyFailures>[0],
  dependency: ReferenceGraphFacts['dependencies'][number],
  record: typeof addMappedReference,
): void {
  if (
    !shouldInferDeclarationReferenceFromImportRecord(dependency.importRecord)
  ) {
    return;
  }
  processDeclarationProviderImport(
    {
      context: options.context,
      fileName: dependency.importRecord.filePath,
      importRecord: dependency.importRecord,
      project: options.project,
      projectDependency: dependency,
    },
    record,
  );
}

function processMissingReferenceObservations(
  options: Parameters<typeof addProjectDependencyFailures>[0],
  collection: ReferenceGraphFacts,
  isActiveSource: (file: string) => boolean,
): void {
  const observations =
    activeReferencePurposeIndexes(collection)?.audit.observations.map(
      (row) => row.value,
    ) ?? collection.observations;
  const missing = observations.filter(
    (entry) =>
      entry.kind === 'missing' && isActiveSource(entry.importRecord.filePath),
  );
  observeReferencePurposeParity(collection, (indexes) =>
    compareIndexedOccurrences(
      'reference-unresolved-observations',
      missing,
      indexes.audit.observations,
      (entry) =>
        entry.kind === 'missing' && isActiveSource(entry.importRecord.filePath),
    ),
  );
  for (const observation of missing) {
    if (observation.kind !== 'missing') continue;
    recordMissingObservation(options, observation);
    if (collection.nativeEvidence || collection.archivedEvidence) continue;
    markAnalysisIncomplete(options.context);
    addMissingOwnedDeclarationProviderProblem({
      context: options.context,
      fileName: observation.importRecord.filePath,
      importRecord: observation.importRecord,
      project: options.project,
    });
  }
}

function recordMissingObservation(
  options: Parameters<typeof addProjectDependencyFailures>[0],
  observation: Extract<
    ReferenceGraphFacts['observations'][number],
    { kind: 'missing' }
  >,
): void {
  if (options.context.analysis)
    (options.context.analysis.unresolvedDependencies ??= []).push({
      sourceConfig: options.project.configPath,
      file: observation.importRecord.filePath,
      line: observation.importRecord.line,
      specifier: observation.importRecord.specifier,
    });
  options.context.analysis?.diagnostics.push(
    [
      'Dependency comparison could not resolve an import:',
      `  config: ${toRelativePath(options.context.config.rootDir, options.project.configPath)}`,
      `  file: ${toRelativePath(options.context.config.rootDir, observation.importRecord.filePath)}:${observation.importRecord.line}`,
      `  imported specifier: ${observation.importRecord.specifier}`,
      '  stage: declaration-reference-inference',
    ].join('\n'),
  );
}

export function processProjectReferenceImports(options: {
  context: ReferenceImportContext;
  project: SourceProject;
  source?: GovernedSourceUnit;
}): void {
  const observer = currentProfile();
  if (observer === undefined) {
    addProjectDependencyFailures(options);
    return;
  }
  const project = observer.project(options.project.configPath);
  observeWork(
    observer,
    'reference-analysis',
    () => addProjectDependencyFailures(options),
    ['project', project],
  );
}

function markAnalysisIncomplete(context: ReferenceImportContext): void {
  if (context.analysis) context.analysis.complete = false;
}
