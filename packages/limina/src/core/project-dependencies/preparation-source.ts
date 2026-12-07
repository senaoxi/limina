import { createAstroSemanticProject, resolveVueSourceProfile } from '#checkers';
import { normalizeAbsolutePath } from '#utils/path';
import { createSvelteSemanticProject } from '../svelte-semantic/project';
import {
  getProjectSemanticCacheIdentity,
  isProjectedNativeRequest,
} from './cache';
import type {
  ProjectDependencyCollection,
  ProjectDependencyRequest,
  SourceEvidence,
} from './contracts';
import { createProjectDependencyFailure } from './failure';
import {
  collectSourceEvidence,
  isTypeScriptSemanticSource,
} from './source-evidence';

export interface FilePreparationOptions {
  collection: ProjectDependencyCollection;
  fileName: string;
  request: ProjectDependencyRequest;
}

function getPackageRoot(
  request: ProjectDependencyRequest,
  fileName: string,
): string {
  return (
    request.context.packageRootByFileName.get(
      normalizeAbsolutePath(fileName),
    ) ?? request.context.packageRootDir
  );
}

function getAstroProjectForRoot(options: {
  packageRootDir: string;
  request: ProjectDependencyRequest;
}) {
  const project = options.request.context.astroSemanticProject;
  if (project === undefined) return project;
  if (project.seed.packageRootDir === options.packageRootDir) return project;
  return createAstroSemanticProject({
    analysisGeneration: project.seed.analysisGeneration,
    configPath: project.seed.configPath,
    overlayGeneration: project.seed.overlayGeneration,
    packageRootDir: options.packageRootDir,
    projectFingerprint: `${project.seed.projectFingerprint}:${options.packageRootDir}`,
    readSnapshot: project.readSnapshot,
  });
}

function getSvelteProjectForRoot(options: {
  packageRootDir: string;
  request: ProjectDependencyRequest;
}) {
  const project = options.request.context.svelteSemanticProject;
  if (project === undefined) return project;
  if (project.packageRootDir === options.packageRootDir) return project;
  return createSvelteSemanticProject({
    ...project,
    packageRootDir: options.packageRootDir,
  });
}

export function createFileRequest(
  request: ProjectDependencyRequest,
  fileName: string,
): ProjectDependencyRequest {
  const packageRootDirectory = getPackageRoot(request, fileName);
  const options = { packageRootDir: packageRootDirectory, request };
  const astroSemanticProject = getAstroProjectForRoot(options);
  const svelteSemanticProject = getSvelteProjectForRoot(options);
  const isPreservesSemanticIdentity =
    astroSemanticProject === request.context.astroSemanticProject &&
    svelteSemanticProject === request.context.svelteSemanticProject;
  if (
    isPreservesSemanticIdentity &&
    packageRootDirectory === request.context.packageRootDir &&
    request.projectSemanticCacheIdentity !== undefined
  ) {
    return request;
  }
  const context = {
    ...request.context,
    astroSemanticProject,
    packageRootDir: packageRootDirectory,
    svelteSemanticProject,
  };
  return {
    ...request,
    context,
    projectSemanticCacheIdentity: getProjectSemanticCacheIdentity(
      isPreservesSemanticIdentity
        ? request
        : {
            ...request,
            context,
            projectSemanticCacheIdentity: undefined,
          },
    ),
  };
}

function addSourceDiagnostics(options: {
  base: FilePreparationOptions;
  diagnostics: readonly string[];
}): void {
  for (const diagnostic of options.diagnostics) {
    const filePath = normalizeAbsolutePath(options.base.fileName);
    options.base.collection.failures.push(
      createProjectDependencyFailure({
        identity: JSON.stringify({
          configPath: options.base.request.context.configPath,
          filePath,
          framework: options.base.request.context.semanticAuthority.family,
          stage: 'dependency-enumeration',
        }),
        reason: diagnostic,
        request: options.base.request,
        stage: 'dependency-enumeration',
      }),
    );
  }
}

export function collectFileSourceEvidence(
  options: FilePreparationOptions,
): SourceEvidence {
  const { request } = options;
  const semanticSource = collectSemanticSourceEvidence(options);
  if (semanticSource !== null) return semanticSource;
  const source = collectSourceEvidence({
    caches: request.caches,
    cacheIdentity: isProjectedNativeRequest(request)
      ? undefined
      : getProjectSemanticCacheIdentity(request),
    filePath: options.fileName,
    generation: request.context.generation,
    importAnalysis: request.importAnalysis,
    packageRootDir: request.context.packageRootDir,
    semanticFamily: request.context.semanticAuthority.family,
    sourceProfile: resolveVueSourceProfile({
      fileName: options.fileName,
      identity: request.context.vueSemanticIdentity,
    }),
    typeScriptSemanticContext: request.typeScriptSemanticContext,
    virtualSourceText: request.context.virtualFiles?.get(options.fileName),
  });
  addSourceDiagnostics({ base: options, diagnostics: source.diagnostics });
  return source;
}

function collectSemanticSourceEvidence(
  options: FilePreparationOptions,
): SourceEvidence | null {
  const context = getNativeSemanticContext(options);
  if (context === undefined) return collectVueSourceEvidence(options);
  const hasSourceFile = context.hasSourceFile(options.fileName);
  const diagnostics = createSemanticSourceDiagnostics(
    options.fileName,
    hasSourceFile,
  );
  addSourceDiagnostics({ base: options, diagnostics });
  return {
    diagnostics,
    filePath: options.fileName,
    records: getSemanticSourceRecords({
      context,
      fileName: options.fileName,
      hasSourceFile,
    }),
  };
}

function collectVueSourceEvidence(
  options: FilePreparationOptions,
): SourceEvidence | null {
  const { request, fileName } = options;
  if (
    request.context.semanticAuthority.family !== 'vue' ||
    !isTypeScriptSemanticSource(fileName)
  )
    return null;
  if (request.purpose === 'runtime-source') {
    if (request.context.virtualFiles?.has(fileName)) return null;
    const records =
      request.vueGraphFacts?.runtimeSource(fileName) ??
      request.importAnalysis.collectCheckerRuntimeSourceRecords?.({
        context: {
          checkerPresets: [],
          extensions: [...request.context.extensions],
          semanticFamily: 'vue',
          vueSemanticIdentity: request.context.vueSemanticIdentity,
        },
        filePath: fileName,
      });
    return records === undefined
      ? null
      : { filePath: fileName, diagnostics: [], records: [...records] };
  }
  const records =
    request.vueGraphFacts?.readSource?.(fileName) ??
    request.vueGraphFacts?.source(fileName) ??
    request.importAnalysis.collectCheckerSourceRecords?.({
      context: {
        checkerPresets: [],
        extensions: [...request.context.extensions],
        semanticFamily: 'vue',
        vueSemanticIdentity: request.context.vueSemanticIdentity,
      },
      filePath: fileName,
    });
  const diagnostics =
    records === undefined
      ? [`Vue compiler request inventory unavailable: ${fileName}`]
      : [];
  addSourceDiagnostics({ base: options, diagnostics });
  return { filePath: fileName, diagnostics, records: [...(records ?? [])] };
}

function getNativeSemanticContext(options: FilePreparationOptions) {
  return options.request.purpose !== 'runtime-source' &&
    options.request.context.semanticAuthority.family !== 'vue' &&
    isTypeScriptSemanticSource(options.fileName)
    ? options.request.typeScriptSemanticContext
    : undefined;
}

function getSemanticSourceRecords(options: {
  context: NonNullable<ProjectDependencyRequest['typeScriptSemanticContext']>;
  fileName: string;
  hasSourceFile: boolean;
}): SourceEvidence['records'] {
  if (!options.hasSourceFile) return [];
  const records =
    options.context.readImportRecords?.(options.fileName) ??
    options.context.getImportRecords(options.fileName);
  return [...records];
}

function createSemanticSourceDiagnostics(
  fileName: string,
  hasSourceFile: boolean,
): string[] {
  if (hasSourceFile) return [];
  return [
    `Bounded TypeScript semantic context did not admit root ${fileName}.`,
  ];
}

function requiresAstroPreparation(fileName: string): boolean {
  const normalized = fileName.toLowerCase();
  return ['.astro', '.svelte', '.vue'].some((extension) =>
    normalized.endsWith(extension),
  );
}

function requiresSveltePreparation(fileName: string): boolean {
  return fileName.toLowerCase().endsWith('.svelte');
}

function requiresVuePreparation(options: FilePreparationOptions): boolean {
  return (
    resolveVueSourceProfile({
      fileName: options.fileName,
      identity: options.request.context.vueSemanticIdentity,
    }) !== undefined
  );
}

const GENERATED_PREPARATION_REQUIREMENTS = {
  astro: (options: FilePreparationOptions) =>
    requiresAstroPreparation(options.fileName),
  svelte: (options: FilePreparationOptions) =>
    requiresSveltePreparation(options.fileName),
  typescript: () => false,
  vue: requiresVuePreparation,
} as const;

export function requiresGeneratedSemanticPreparation(
  options: FilePreparationOptions,
): boolean {
  const family = options.request.context.semanticAuthority.family;
  return GENERATED_PREPARATION_REQUIREMENTS[family](options);
}
