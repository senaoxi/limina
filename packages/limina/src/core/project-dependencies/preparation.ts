import { normalizeAbsolutePath } from '#utils/path';
import { residentAnalysis } from '#utils/resident-analysis';
import { currentDaemonGovernanceCollector } from '../../application/analysis/daemon-governance-profile';
import type { DeclarationClosure } from '../typescript-semantic/declaration-closure';
import {
  cloneProjectDependencyPreparation,
  getProjectSemanticCacheIdentity,
  isProjectedNativeRequest,
} from './cache';
import type {
  ProjectDependencyPreparation,
  ProjectDependencyRequest,
  SourceEvidence,
} from './contracts';
import { addDeclarationProjection } from './declaration-projection';
import {
  collectPreparedProjectDependencyFact,
  collectProjectDependencyRecord,
} from './dependency-record';
import { createUnobservedDependencyEvidence } from './evidence';
import {
  createPreparationFailureIdentity,
  createProjectDependencyFailure,
  mapFailureStage,
} from './failure';
import {
  collectFileSourceEvidence,
  createFileRequest,
  type FilePreparationOptions,
  requiresGeneratedSemanticPreparation,
} from './preparation-source';
import { isTypeScriptSemanticSource } from './source-evidence';

function getCachedPreparation(options: {
  base: FilePreparationOptions;
  cacheKey: string;
}): ProjectDependencyPreparation | undefined {
  const cached =
    options.base.request.caches?.projectDependencyPreparationCache.get(
      options.cacheKey,
    );
  if (cached === undefined) return undefined;
  const preparation = cloneProjectDependencyPreparation(cached);
  addDeclarationProjection(
    options.base.collection,
    options.base.request,
    preparation.declarationClosure,
  );
  options.base.collection.failures.push(...preparation.failures);
  options.base.collection.observations.push(...preparation.observations);
  return preparation;
}

function finishPreparation(options: {
  base: FilePreparationOptions;
  cacheKey: string;
  directSourceRecords: ProjectDependencyPreparation['directSourceRecords'];
  failureStart: number;
  observationStart: number;
  facts: ProjectDependencyPreparation['facts'];
  ready: boolean;
  declarationClosure?: DeclarationClosure;
}): ProjectDependencyPreparation {
  const preparation = {
    declarationClosure: options.declarationClosure,
    directSourceRecords: options.directSourceRecords,
    failures: options.base.collection.failures.slice(options.failureStart),
    facts: options.facts,
    observations: options.base.collection.observations.slice(
      options.observationStart,
    ),
    ready: options.ready,
  };
  if (isProjectedNativeRequest(options.base.request)) return preparation;
  options.base.request.caches?.projectDependencyPreparationCache.set(
    options.cacheKey,
    cloneProjectDependencyPreparation(preparation),
  );
  return preparation;
}

type PreparationFinisher = (
  isReady: boolean,
  directSourceRecords: ProjectDependencyPreparation['directSourceRecords'],
  support?: Pick<ProjectDependencyPreparation, 'facts' | 'declarationClosure'>,
) => ProjectDependencyPreparation;

function createPreparationFinisher(options: {
  base: FilePreparationOptions;
  cacheKey: string;
  failureStart: number;
  observationStart: number;
}): PreparationFinisher {
  return (ready, directSourceRecords, support = { facts: [] }) =>
    finishPreparation({
      ...options,
      directSourceRecords,
      facts: support.facts,
      ready,
      declarationClosure: support.declarationClosure,
    });
}

function getPreparationSource(options: {
  base: FilePreparationOptions;
  requiresGeneratedPreparation: boolean;
}): SourceEvidence | undefined {
  return options.requiresGeneratedPreparation
    ? undefined
    : collectFileSourceEvidence(options.base);
}

function hasSourceDiagnostics(source: SourceEvidence | undefined): boolean {
  return source !== undefined && source.diagnostics.length > 0;
}

function canUseDirectSource(options: {
  fileName: string;
  requiresGeneratedPreparation: boolean;
  source: SourceEvidence | undefined;
}): boolean {
  return (
    options.source !== undefined &&
    (isTypeScriptSemanticSource(options.fileName) ||
      !options.requiresGeneratedPreparation)
  );
}

function prepareGeneratedSource(options: {
  base: FilePreparationOptions;
  finish: PreparationFinisher;
  source: SourceEvidence | undefined;
}): ProjectDependencyPreparation {
  const semantic = prepareGeneratedSemanticDependencies(options);
  if (semantic.kind === 'unsupported') {
    addGeneratedPreparationFailure(options.base, semantic);
    return options.finish(false, []);
  }
  addGeneratedObservations(options.base, semantic.unmapped);
  addDeclarationProjection(
    options.base.collection,
    options.base.request,
    semantic.declarationClosure,
  );
  const prepared = options.finish(true, semantic.directSourceRecords, {
    facts: semantic.facts,
    declarationClosure: semantic.declarationClosure,
  });
  prepared.declarationClosure = semantic.declarationClosure;
  return prepared;
}

function prepareGeneratedSemanticDependencies(options: {
  base: FilePreparationOptions;
  source: SourceEvidence | undefined;
}) {
  return options.base.request.importAnalysis.prepareCheckerSemanticDependencies(
    {
      context: {
        astroSemanticProject: options.base.request.context.astroSemanticProject,
        checkerPresets: [],
        configPath: options.base.request.context.configPath,
        extensions: [...options.base.request.context.extensions],
        resolverConfigPath: options.base.request.context.resolverConfigPath,
        semanticFamily: options.base.request.context.semanticAuthority.family,
        svelteSemanticProject:
          options.base.request.context.svelteSemanticProject,
        vueSemanticIdentity: options.base.request.context.vueSemanticIdentity,
      },
      supportInputBoundary:
        options.base.request.context.workspaceSourceBoundary,
      filePath: options.base.fileName,
      includeRuntimeOnly: options.base.request.purpose === 'runtime-source',
      managedOutputLookup: options.base.request.managedOutputLookup,
    },
  );
}

function addGeneratedPreparationFailure(
  base: FilePreparationOptions,
  semantic: Extract<
    ReturnType<
      FilePreparationOptions['request']['importAnalysis']['prepareCheckerSemanticDependencies']
    >,
    { kind: 'unsupported' }
  >,
): void {
  base.collection.failures.push(
    createProjectDependencyFailure({
      identity: createPreparationFailureIdentity({
        fileName: base.fileName,
        request: base.request,
        stage: semantic.stage,
      }),
      reason: semantic.reason,
      request: base.request,
      stage: mapFailureStage(semantic.stage),
    }),
  );
}

function addGeneratedObservations(
  base: FilePreparationOptions,
  unmapped: readonly { generatedFilePath: string; semanticSpecifier: string }[],
): void {
  base.collection.observations.push(
    ...unmapped.map((observation) => ({
      ...observation,
      evidence: createUnobservedDependencyEvidence(base.request),
      kind: 'unmapped-generated' as const,
    })),
  );
}

function prepareUncachedProjectFile(options: {
  base: FilePreparationOptions;
  finish: PreparationFinisher;
}): ProjectDependencyPreparation {
  const requiresGeneratedPreparation = requiresGeneratedSemanticPreparation(
    options.base,
  );
  const source = getPreparationSource({
    base: options.base,
    requiresGeneratedPreparation,
  });
  if (hasSourceDiagnostics(source)) return options.finish(false, []);
  if (
    canUseDirectSource({
      fileName: options.base.fileName,
      requiresGeneratedPreparation,
      source,
    })
  ) {
    return options.finish(true, source!.records);
  }
  return prepareGeneratedSource({ ...options, source });
}

function prepareProjectFile(
  options: FilePreparationOptions,
): ProjectDependencyPreparation {
  const failureStart = options.collection.failures.length;
  const observationStart = options.collection.observations.length;
  const cacheKey = JSON.stringify({
    fileName: normalizeAbsolutePath(options.fileName),
    project: getProjectSemanticCacheIdentity(options.request),
    stage: 'generated-dependency-preparation',
  });
  const base = { base: options, cacheKey, failureStart, observationStart };
  const collector = currentDaemonGovernanceCollector();
  const startUs = collector?.now();
  const cached = getCachedPreparation(base);
  const work = options.request.runtimeWork;
  if (work) {
    if (cached === undefined) work.preparationMisses++;
    else work.preparationHits++;
  }
  const result =
    cached ??
    prepareUncachedProjectFile({
      base: options,
      finish: createPreparationFinisher(base),
    });
  if (collector && startUs !== undefined) {
    collector.recordFilePreparation(
      options.request.context.configPath,
      options.fileName,
      options.request.purpose === 'runtime-source',
      cached !== undefined,
      startUs,
    );
  }
  return result;
}

export function prewarmSvelteProjectFiles(
  request: ProjectDependencyRequest,
  fileNames: readonly string[],
): void {
  if (
    request.context.semanticAuthority.family !== 'svelte' ||
    request.context.svelteSemanticProject === undefined ||
    request.importAnalysis.prewarmSvelteComponents === undefined
  ) {
    return;
  }
  const byProject = new Map<
    NonNullable<ProjectDependencyRequest['context']['svelteSemanticProject']>,
    string[]
  >();
  for (const fileName of fileNames) {
    if (!fileName.toLowerCase().endsWith('.svelte')) continue;
    const fileRequest = createFileRequest(request, fileName);
    const cacheKey = JSON.stringify({
      fileName: normalizeAbsolutePath(fileName),
      project: getProjectSemanticCacheIdentity(fileRequest),
      stage: 'generated-dependency-preparation',
    });
    if (
      fileRequest.caches?.projectDependencyPreparationCache.has(cacheKey) ===
      true
    ) {
      continue;
    }
    const project = fileRequest.context.svelteSemanticProject;
    if (project === undefined) continue;
    let group = byProject.get(project);
    if (group === undefined) {
      group = [];
      byProject.set(project, group);
    }
    group.push(fileName);
  }
  for (const [project, files] of byProject) {
    request.importAnalysis.prewarmSvelteComponents({
      fileNames: files,
      project,
      scope:
        request.purpose === undefined &&
        request.managedOutputLookup === undefined &&
        !project.virtualFiles?.size &&
        request.caches?.analysisCache?.allowResidentReuse &&
        residentAnalysis()
          ? {
              analysis: request.caches.analysisCache,
              boundary: request.context.workspaceSourceBoundary.identity,
            }
          : undefined,
    });
  }
}

export function collectProjectDependencyFile(
  options: FilePreparationOptions,
): void {
  const request = createFileRequest(options.request, options.fileName);
  const preparation = prepareProjectFile({ ...options, request });
  if (!preparation.ready) return;
  collectDirectRecords({ options, preparation, request });
  collectPreparedFacts({ options, preparation, request });
}

function collectDirectRecords(options: {
  options: FilePreparationOptions;
  preparation: ProjectDependencyPreparation;
  request: ProjectDependencyRequest;
}): void {
  for (const importRecord of options.preparation.directSourceRecords) {
    collectProjectDependencyRecord({
      ...options.options,
      importRecord,
      request: options.request,
    });
  }
}

function collectPreparedFacts(options: {
  options: FilePreparationOptions;
  preparation: ProjectDependencyPreparation;
  request: ProjectDependencyRequest;
}): void {
  for (const fact of options.preparation.facts) {
    collectPreparedProjectDependencyFact({
      ...options.options,
      fact,
      request: options.request,
    });
  }
}
