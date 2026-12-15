import {
  isBuildCapablePreset,
  isNativeTypeScriptProjectInput,
} from '#checkers';
import type { formatImportRecordLocation } from '#core/import-graph/context';
import { formatImportRecordLocation as importLocation } from '#core/import-graph/context';
import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import {
  hasActivePathBindingReplay,
  PathBindingReplay,
} from '#utils/path-binding';
import { residentAnalysis } from '#utils/resident-analysis';
import { currentProfile } from '../../application/analysis/observability';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import { collectFrameworkExecutionInputs } from '../analysis-cache/framework-execution-inputs';
import {
  DirectoryChildrenReplay,
  hasActiveDirectoryChildrenReplay,
} from '../analysis-cache/negative-probe';
import { observeWork } from '../analysis-profile';
import {
  readReferenceGraphFacts,
  type ReferenceDependency,
  type ReferenceGraphFacts,
} from '../project-dependencies/reference-facts';
import {
  activeReferencePurposeIndexes,
  compareIndexedDependencies,
  observeReferencePurposeParity,
} from '../project-dependencies/reference-purpose-index';
import { createSourceProjectSemanticContext } from '../project-dependencies/runner';
import { observeSvelteNativeComponentRequests } from '../svelte-semantic/generated-script';
import { createSvelteModuleTarget } from '../svelte-semantic/module-resolution';
import { resolveSvelteSemanticToolchain } from '../svelte-semantic/toolchain';
import { qualifiedNativeDependencyTarget } from '../typescript-semantic/native-fact-qualification';
import { shouldUseDeclarationProvider } from './compilation-prerequisite';
import { recordSvelteHandoffWork } from './endpoint-work';
import {
  addAmbiguousFrameworkSourceOwnerProblem,
  addMissingFrameworkBuildOwnerProblem,
  createFrameworkDependencyEdge,
  hasFrameworkCompilationRequirement,
  recordFrameworkDependencyEdge,
} from './framework-dependency-edge';
import {
  createFrameworkContributionFilter,
  reportUnresolvedFrameworkImport,
} from './framework-import-problems';
import type { ReferenceImportContext } from './reference-import-types';
import {
  processDeclarationProviderImport,
  recordReferenceGovernance,
  referenceDeclarationScope,
} from './reference-imports';
import { recordReferenceSourceWork } from './source-completeness-seal';
import type { GovernedSourceUnit, SourceProject } from './types';

type FrameworkImportRecord = Parameters<typeof formatImportRecordLocation>[1];

function nativeFrameworkTarget(
  options: {
    source: { configPath: string };
    projectDependency: ReferenceDependency;
  },
  evidence: NonNullable<
    NonNullable<ReferenceDependency['nativeFact']>['nativeEvidence']
  >,
): {
  targetConfigPath: string;
  resolution: { filePath: string; owners: string[] };
} | null {
  const targetConfigPath = qualifiedNativeDependencyTarget(evidence);
  return [null, options.source.configPath].includes(targetConfigPath)
    ? null
    : {
        targetConfigPath: targetConfigPath!,
        resolution: {
          filePath: options.projectDependency.resolvedFilePath,
          owners: [targetConfigPath!],
        },
      };
}

interface FrameworkImportOptions {
  ownerSourceByConfigPath: ReadonlyMap<string, GovernedSourceUnit>;
  context: ReferenceImportContext;
  fileName: string;
  importRecord: FrameworkImportRecord;
  projectDependency: ReferenceDependency;
  project: SourceProject;
  source: GovernedSourceUnit;
}

interface OwnedResolution {
  filePath: string;
  owners: string[];
}

interface FrameworkImportTarget {
  resolution: OwnedResolution;
  targetConfigPath: string;
}

function isFrameworkFile(filePath: string): boolean {
  return filePath.endsWith('.astro') || filePath.endsWith('.svelte');
}

function createOwnedResolution(options: {
  context: ReferenceImportContext;
  resolvedFilePath: string;
}): OwnedResolution | null {
  const owners =
    options.context.fileOwnerLookup.get(options.resolvedFilePath) ?? [];
  return owners.length === 0
    ? null
    : { filePath: options.resolvedFilePath, owners };
}

function resolveFrameworkImportResolution(
  options: FrameworkImportOptions,
): OwnedResolution | null {
  const resolution = createOwnedResolution({
    context: options.context,
    resolvedFilePath: options.projectDependency.resolvedFilePath,
  });
  reportUnresolvedFrameworkImport({
    context: options.context,
    importRecord: options.importRecord,
    resolutionFound: resolution !== null,
    source: options.source,
  });
  return resolution;
}

function getUniqueTargetConfigPath(options: {
  importOptions: FrameworkImportOptions;
  resolution: OwnedResolution;
}): string | null {
  const ownerConfigPaths = uniqueCodeUnitSortedStrings(
    options.resolution.owners,
  );
  if (ownerConfigPaths.length > 1) {
    addAmbiguousFrameworkSourceOwnerProblem({
      ...options.importOptions,
      ownerConfigPaths,
      resolvedFilePath: options.resolution.filePath,
    });
    return null;
  }
  return ownerConfigPaths[0] ?? null;
}

function resolveFrameworkImportTarget(
  options: FrameworkImportOptions,
): FrameworkImportTarget | null {
  const evidence = options.projectDependency.nativeFact?.nativeEvidence;
  return evidence === undefined
    ? resolveLegacyFrameworkTarget(options)
    : nativeFrameworkTarget(options, evidence);
}

function resolveLegacyFrameworkTarget(
  options: FrameworkImportOptions,
): FrameworkImportTarget | null {
  const resolution = resolveFrameworkImportResolution(options);
  if (resolution === null) return null;
  const targetConfigPath = getUniqueTargetConfigPath({
    importOptions: options,
    resolution,
  });
  return [null, options.source.configPath].includes(targetConfigPath)
    ? null
    : { resolution, targetConfigPath: targetConfigPath! };
}

function recordFrameworkSchedulingDependency(
  importOptions: FrameworkImportOptions,
  target: FrameworkImportTarget,
): void {
  const provider = importOptions.ownerSourceByConfigPath.get(
    target.targetConfigPath,
  );
  if (provider === undefined) {
    addMissingFrameworkBuildOwnerProblem({
      ...importOptions,
      targetConfigPath: target.targetConfigPath,
    });
    return;
  }
  if (!isValidPromotedSchedule(importOptions, provider, target)) return;
  recordFrameworkDependencyEdge(
    importOptions.context,
    createFrameworkDependencyEdge({
      ...importOptions,
      resolvedFilePath: target.resolution.filePath,
      targetCheckerName: provider.primaryCheckerName,
      targetConfigPath: target.targetConfigPath,
    }),
  );
}

function isValidPromotedSchedule(
  options: FrameworkImportOptions,
  provider: GovernedSourceUnit,
  target: FrameworkImportTarget,
): boolean {
  const isPromotedConsumer =
    options.source.frameworkPromotion !== undefined &&
    !isBuildCapablePreset(options.source.frameworkPromotion.checker);
  const isPromotedProvider =
    provider.frameworkPromotion !== undefined &&
    !isBuildCapablePreset(provider.frameworkPromotion.checker);
  if (!isPromotedConsumer && !isPromotedProvider) return true;
  const { projectDependency: request, context, importRecord } = options;
  const obligation = request.nativeFact?.nativeEvidence?.obligation;
  if (
    importRecord.kind === 'module-augmentation' ||
    importRecord.kind === 'require-resolve' ||
    (obligation &&
      summarizeCompilationObligation(obligation) === 'not-required')
  )
    return false;
  const isNativeSchedule = [
    request.targetKind === 'source',
    isNativeTypeScriptProjectInput(target.resolution.filePath),
    hasFrameworkCompilationRequirement(request),
    !isPromotedConsumer || request.nativeFact?.nativeEvidence !== undefined,
  ].every(Boolean);
  if (isNativeSchedule) return true;
  const location = importLocation(context.config.rootDir, importRecord);
  const from = toRelativePath(
    context.config.rootDir,
    options.source.configPath,
  );
  const to = toRelativePath(context.config.rootDir, provider.configPath);
  context.problems.push(
    `Unable to retain a source schedule after framework promotion: ${from} -> ${to} (${location} imports ${importRecord.specifier}).`,
  );
  return false;
}

function processFrameworkImport(options: FrameworkImportOptions): void {
  const target = resolveFrameworkImportTarget(options);
  if (target === null) return;
  if (
    shouldUseDeclarationProvider(options.source, target.resolution.filePath)
  ) {
    processDeclarationProviderImport({
      ...options,
      projectDependency: options.projectDependency,
    });
    return;
  }
  recordFrameworkSchedulingDependency(options, target);
}

function getFrameworkSourceFileNames(
  source: GovernedSourceUnit,
  project: SourceProject,
): string[] {
  return isBuildCapablePreset(source.primaryCheckerName)
    ? source.ownedFileNames.filter(isFrameworkFile)
    : project.fileNames;
}

interface FrameworkSourceOptions {
  ownerSourceByConfigPath: ReadonlyMap<string, GovernedSourceUnit>;
  context: ReferenceImportContext;
  primaryProjectsByConfigPath: ReadonlyMap<string, SourceProject>;
  source: GovernedSourceUnit;
}

function processFrameworkDependencies(options: {
  base: FrameworkSourceOptions;
  dependencies: ReferenceGraphFacts['dependencies'];
  frameworkFiles: ReadonlySet<string>;
  project: SourceProject;
}): void {
  const isFrameworkContribution = createFrameworkContributionFilter(
    options.base.context,
    options.frameworkFiles,
    options.project,
  );
  for (const projectDependency of options.dependencies) {
    processFrameworkDependency({
      ...options,
      isFrameworkContribution,
      projectDependency,
    });
  }
}

function processFrameworkDependency(options: {
  base: FrameworkSourceOptions;
  isFrameworkContribution: (dependency: ReferenceDependency) => boolean;
  project: SourceProject;
  projectDependency: ReferenceDependency;
}): void {
  if (
    options.base.context.svelteConsumerView !== undefined &&
    options.base.source.primaryCheckerName === 'svelte-check' &&
    options.base.source.frameworkPromotion?.checker !== 'svelte-check' &&
    options.projectDependency.targetKind === 'source' &&
    !options.project.options.noResolve
  ) {
    const target = resolveLegacyFrameworkTarget({
      ...options.base,
      fileName: options.projectDependency.importRecord.filePath,
      importRecord: options.projectDependency.importRecord,
      project: options.project,
      projectDependency: options.projectDependency,
    });
    if (target !== null)
      recordFrameworkSchedulingDependency(
        {
          ...options.base,
          fileName: options.projectDependency.importRecord.filePath,
          importRecord: options.projectDependency.importRecord,
          project: options.project,
          projectDependency: options.projectDependency,
        },
        target,
      );
    return;
  }
  if (!hasFrameworkCompilationRequirement(options.projectDependency)) return;
  const fileName = options.projectDependency.importRecord.filePath;
  if (!options.isFrameworkContribution(options.projectDependency)) return;
  processFrameworkImport({
    ...options.base,
    fileName,
    importRecord: options.projectDependency.importRecord,
    project: options.project,
    projectDependency: options.projectDependency,
  });
}

function processFrameworkObservations(options: {
  context: ReferenceImportContext;
  frameworkFiles: ReadonlySet<string>;
  observations: ReferenceGraphFacts['observations'];
  source: GovernedSourceUnit;
}): void {
  for (const observation of options.observations) {
    processFrameworkObservation({ ...options, observation });
  }
}

function processFrameworkObservation(options: {
  context: ReferenceImportContext;
  frameworkFiles: ReadonlySet<string>;
  observation: ReferenceGraphFacts['observations'][number];
  source: GovernedSourceUnit;
}): void {
  if (
    options.observation.kind !== 'missing' ||
    !options.frameworkFiles.has(options.observation.importRecord.filePath)
  ) {
    return;
  }
  reportUnresolvedFrameworkImport({
    context: options.context,
    importRecord: options.observation.importRecord,
    resolutionFound: false,
    source: options.source,
  });
}

function processFrameworkSource(options: FrameworkSourceOptions): void {
  const project = options.primaryProjectsByConfigPath.get(
    options.source.configPath,
  );
  if (project === undefined) return;
  const frameworkFiles = new Set(
    getFrameworkSourceFileNames(options.source, project),
  );
  const collection = collectFrameworkExecutionInputs(
    {
      source: options.source,
      project,
      analysis: options.context.importAnalysis,
      cache: options.context.projectDependencyCaches.analysisCache,
    },
    () => {
      const semantic = options.source.svelteSemanticProject;
      if (
        semantic !== undefined &&
        options.context.svelteConsumerView !== undefined
      ) {
        const toolchain = resolveSvelteSemanticToolchain(
          semantic.packageRootDir,
        );
        const cache = options.context.projectDependencyCaches.analysisCache;
        const componentRequests =
          options.context.importAnalysis.observeSvelteNativeComponentRequests?.(
            semantic,
            cache?.allowResidentReuse &&
              residentAnalysis() &&
              !options.context.config.virtualFiles?.size &&
              options.context.svelteConsumerView.checkFiles.has(
                semantic.resolverConfigPath,
              )
              ? {
                  analysis: cache,
                  boundary: options.context.workspaceSourceBoundary.identity,
                }
              : undefined,
          ) ?? observeSvelteNativeComponentRequests(semantic, toolchain);
        for (const request of componentRequests) {
          const target = createSvelteModuleTarget(
            request.raw?.resolvedModule,
            toolchain.tsModule,
          );
          if (target?.resolvedBy !== 'checker-source') continue;
          const owners =
            options.context.fileOwnerLookup.get(target.resolvedFileName) ?? [];
          if (owners.length !== 1)
            throw new Error(
              `Svelte Compiler request has no unique owner: ${request.record.specifier}`,
            );
          const targetConfigPath = owners[0]!;
          if (targetConfigPath !== options.source.configPath)
            recordFrameworkDependencyEdge(
              options.context,
              createFrameworkDependencyEdge({
                context: options.context,
                source: options.source,
                importRecord: request.record,
                resolvedFilePath: target.resolvedFileName,
                targetCheckerName:
                  options.ownerSourceByConfigPath.get(targetConfigPath)!
                    .primaryCheckerName,
                targetConfigPath,
              }),
            );
        }
      }
      return readReferenceGraphFacts({
        compilationObligationScope: 'generated-declaration-project-v1',
        caches: options.context.projectDependencyCaches,
        context: createSourceProjectSemanticContext({
          authority: options.source.semanticAuthority,
          project,
          source: options.source,
          workspaceSourceBoundary: options.context.workspaceSourceBoundary,
        }),
        importAnalysis: options.context.importAnalysis,
      });
    },
  );
  recordSvelteHandoffWork(
    options.context.projectDependencyCaches,
    options.context.svelteConsumerView,
    options.source.configPath,
    options.source.checkConfigPath,
    collection.nativeEvidence,
  );
  if (options.source.checkConfigPath === undefined)
    recordReferenceSourceWork(
      options.context.projectDependencyCaches,
      options.source.configPath,
      collection.nativeEvidence,
      collection.archivedEvidence,
    );
  const scope = referenceDeclarationScope(options.context, project, collection);
  const indexes = activeReferencePurposeIndexes(collection);
  const isActiveSource = (entry: { importRecord: { filePath: string } }) =>
    scope.isActiveSource(entry.importRecord.filePath);
  if (isPromotedTypeScriptSource(options.source)) {
    const audit =
      indexes?.audit.dependencies.map((row) => row.value) ??
      collection.dependencies;
    recordReferenceGovernance(
      { context: options.context, project },
      collection,
      scope,
      audit.filter(isActiveSource),
    );
  }
  if (options.source.checkConfigPath !== undefined) {
    const indexedDependencies =
      indexes?.audit.dependencies.map((row) => row.value) ??
      collection.dependencies;
    for (const dependency of indexedDependencies) {
      if (
        dependency.targetKind !== 'declaration' ||
        !isActiveSource(dependency)
      )
        continue;
      const bindings = options.context.svelteConsumerView?.bindings;
      const binding =
        bindings?.get(dependency.resolvedFilePath) ??
        [...(bindings?.values() ?? [])].find(
          (entry) => entry.outputFile === dependency.resolvedFilePath,
        );
      if (binding === undefined) continue;
      const edge = {
        kind: 'framework-declaration' as const,
        file: importLocation(
          options.context.config.rootDir,
          dependency.importRecord,
        ),
        fromChecker: options.source.primaryCheckerName,
        fromConfigPath: options.source.configPath,
        importedSpecifier: dependency.importRecord.specifier,
        resolvedFilePath: dependency.resolvedFilePath,
        toChecker: binding.checker,
        toConfigPath: binding.sourceConfig,
      };
      options.context.dependencyEdgesByKey.set(JSON.stringify(edge), edge);
    }
  }
  const hasConsumerView =
    options.context.svelteConsumerView !== undefined &&
    options.source.frameworkPromotion?.checker !== 'svelte-check';
  const candidates = hasConsumerView
    ? indexes?.scheduleCandidate.consumerView
    : indexes?.scheduleCandidate.sourceProjection;
  const dependencies = (
    candidates?.map((row) => row.value) ??
    (hasConsumerView ? collection.dependencies : collection.referenceInputs)
  ).filter(isActiveSource);
  observeReferencePurposeParity(collection, (indexes) =>
    compareIndexedDependencies(
      'framework-schedule-candidates',
      dependencies,
      hasConsumerView
        ? indexes.scheduleCandidate.consumerView
        : indexes.scheduleCandidate.sourceProjection,
      isActiveSource,
    ),
  );
  processFrameworkDependencies({
    base: options,
    dependencies,
    frameworkFiles,
    project,
  });
  if (
    options.source.frameworkPromotion !== undefined &&
    options.source.semanticAuthority.family === 'typescript'
  )
    return;
  processFrameworkObservations({
    context: options.context,
    frameworkFiles,
    observations: (
      indexes?.audit.observations.map((row) => row.value) ??
      collection.observations
    ).filter((item) => item.kind !== 'missing' || isActiveSource(item)),
    source: options.source,
  });
}

function isPromotedTypeScriptSource(source: GovernedSourceUnit): boolean {
  return (
    source.frameworkPromotion !== undefined &&
    !isBuildCapablePreset(source.frameworkPromotion.checker) &&
    source.semanticAuthority.family === 'typescript'
  );
}

export function processFrameworkSourceReferences(options: {
  ownerSourceByConfigPath: ReadonlyMap<string, GovernedSourceUnit>;
  context: ReferenceImportContext;
  governedSources: readonly GovernedSourceUnit[];
  primaryProjectsByConfigPath: ReadonlyMap<string, SourceProject>;
}): void {
  const observer = currentProfile();
  const schedulingContext = { ...options.context, analysis: undefined };
  const processAll = () => {
    for (const source of options.governedSources) {
      const context = isPromotedTypeScriptSource(source)
        ? options.context
        : schedulingContext;
      const input = { ...options, source, context };
      if (observer === undefined) processFrameworkSource(input);
      else
        observeWork(
          observer,
          'reference-analysis',
          () => processFrameworkSource(input),
          ['project', observer.project(source.configPath)],
        );
    }
  };
  const runWithBindings = () =>
    hasActivePathBindingReplay(true)
      ? processAll()
      : new PathBindingReplay({
          reuseLeafBindings: true,
          reuseAbsentListings: true,
        }).run(processAll);
  if (hasActiveDirectoryChildrenReplay()) runWithBindings();
  else new DirectoryChildrenReplay().run(runWithBindings);
}
