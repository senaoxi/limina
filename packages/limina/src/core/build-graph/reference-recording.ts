import { isCheckerCacheReusable } from '#checkers';
import { formatImportRecordLocation } from '#core/import-graph/context';
import { toRelativePath } from '#utils/path';
import {
  getDtsConfigPathForSourcePath,
  getDtsProjectsForSourcePath,
  getSourceProjectBuildEngine,
  getSourceProjectPreset,
} from './project-indexes';
import {
  formatProviderCandidateLines,
  selectProviderProject,
} from './provider-selection';
import type {
  ReferenceImportOptions,
  ReferenceTarget,
} from './reference-import-types';
import { recordReferencePackageRequest } from './reference-package-request';
import type {
  GeneratedDependencyEdge,
  ProviderSelectionResult,
  SourceProject,
} from './types';

function formatMissingCrossCheckerProviderProblem(options: {
  base: ReferenceImportOptions;
  target: ReferenceTarget;
  targetProjects: SourceProject[];
}): string {
  const { config } = options.base.context;
  const { importRecord, project } = options.base;
  return [
    'Unable to resolve cross-checker declaration provider:',
    `  from checker: ${project.checkerName}`,
    `  from config: ${toRelativePath(config.rootDir, project.configPath)}`,
    `  file: ${formatImportRecordLocation(config.rootDir, importRecord)}`,
    `  imported specifier: ${importRecord.specifier}`,
    `  resolved file: ${toRelativePath(config.rootDir, options.target.resolvedFilePath)}`,
    `  candidate checker: ${options.targetProjects.map((targetProject) => targetProject.checkerName).join(', ')}`,
    `  target config: ${toRelativePath(config.rootDir, options.target.targetSourceConfigPath)}`,
    '  reason: cross-checker imports need a build-capable checker that owns the resolved file.',
    '  fix: cover the target source config with a build-capable checker preset such as tsc, tsgo, or vue-tsc.',
  ].join('\n');
}

function formatAmbiguousCrossCheckerProviderProblem(options: {
  base: ReferenceImportOptions;
  candidates: SourceProject[];
  target: ReferenceTarget;
}): string {
  const { config } = options.base.context;
  const { importRecord, project } = options.base;
  return [
    'Ambiguous cross-checker declaration provider:',
    `  consumer checker: ${project.checkerName} (${getSourceProjectPreset(project)})`,
    `  consumer config: ${toRelativePath(config.rootDir, project.configPath)}`,
    `  target config: ${toRelativePath(config.rootDir, options.target.targetSourceConfigPath)}`,
    `  file: ${formatImportRecordLocation(config.rootDir, importRecord)}`,
    `  imported specifier: ${importRecord.specifier}`,
    `  resolved file: ${toRelativePath(config.rootDir, options.target.resolvedFilePath)}`,
    '  candidates:',
    ...formatProviderCandidateLines(options.candidates),
    '  reason: multiple build-capable provider checkers can own the resolved file, and Limina cannot choose a stable generated declaration provider.',
    '  fix: make checker ownership unambiguous with regions.checkers.<checker>.include/exclude.',
  ].join('\n');
}

function formatUnsafeCrossEngineProviderProblem(options: {
  base: ReferenceImportOptions;
  candidates: SourceProject[];
  target: ReferenceTarget;
}): string {
  const { config } = options.base.context;
  const { importRecord, project } = options.base;
  return [
    'Unsafe cross-engine declaration provider:',
    `  consumer checker: ${project.checkerName} (${getSourceProjectPreset(project)}, engine: ${getSourceProjectBuildEngine(project)})`,
    `  consumer config: ${toRelativePath(config.rootDir, project.configPath)}`,
    `  target config: ${toRelativePath(config.rootDir, options.target.targetSourceConfigPath)}`,
    '  provider candidates:',
    ...formatProviderCandidateLines(options.candidates),
    `  file: ${formatImportRecordLocation(config.rootDir, importRecord)}`,
    `  imported specifier: ${importRecord.specifier}`,
    `  resolved file: ${toRelativePath(config.rootDir, options.target.resolvedFilePath)}`,
    '  reason: generated project references must not cross checker build-engine boundaries in V1 because they can make generated graph and cache ownership unstable.',
    '  fix: make the target config owned by the consumer checker, choose one build checker owner, or split the dependency through an explicit declaration/artifact boundary.',
  ].join('\n');
}

function addSelectionProblem(options: {
  base: ReferenceImportOptions;
  selection: Exclude<ProviderSelectionResult, { kind: 'selected' }>;
  target: ReferenceTarget;
  targetProjects: SourceProject[];
}): void {
  if (options.selection.kind === 'missing') {
    options.base.context.problems.push(
      formatMissingCrossCheckerProviderProblem(options),
    );
    return;
  }
  const formatter =
    options.selection.kind === 'ambiguous'
      ? formatAmbiguousCrossCheckerProviderProblem
      : formatUnsafeCrossEngineProviderProblem;
  options.base.context.problems.push(
    formatter({
      base: options.base,
      candidates: options.selection.candidates,
      target: options.target,
    }),
  );
}

function createDependencyEdge(options: {
  base: ReferenceImportOptions;
  providerProject: SourceProject;
  target: ReferenceTarget;
}): GeneratedDependencyEdge {
  return {
    cacheReuse: isCheckerCacheReusable({
      consumer: options.base.project.checkerName,
      provider: options.providerProject.checkerName,
    })
      ? 'reusable'
      : 'non-reusable',
    file: formatImportRecordLocation(
      options.base.context.config.rootDir,
      options.base.importRecord,
    ),
    fromChecker: options.base.project.checkerName,
    fromConfigPath: options.base.project.configPath,
    importedSpecifier: options.base.importRecord.specifier,
    kind: 'declaration-provider',
    resolvedFilePath: options.target.resolvedFilePath,
    toChecker: options.providerProject.checkerName,
    toConfigPath: options.target.targetSourceConfigPath,
  };
}

function createDependencyEdgeKey(edge: GeneratedDependencyEdge): string {
  return JSON.stringify([
    edge.fromChecker,
    edge.fromConfigPath,
    edge.toChecker,
    edge.toConfigPath,
    edge.file,
    edge.importedSpecifier,
    edge.resolvedFilePath,
  ]);
}

function addSelectedProviderReference(options: {
  base: ReferenceImportOptions;
  providerProject: SourceProject;
  target: ReferenceTarget;
}): void {
  if (options.base.projectDependency.referenceRequirement === null)
    throw new Error(
      'Declaration reference requires an explicit semantic or compiler membership requirement.',
    );
  const { importRecord, project, context } = options.base;
  recordReferencePackageRequest(
    context.analysis,
    {
      consumerProject: project.dtsConfigPath,
      providerProject: options.providerProject.dtsConfigPath,
      file: importRecord.filePath,
      specifier: importRecord.specifier,
    },
    importRecord.kind,
  );
  const edge = createDependencyEdge(options);
  options.base.context.dependencyEdgesByKey.set(
    createDependencyEdgeKey(edge),
    edge,
  );
  options.base.project.references.add(options.providerProject.dtsConfigPath);
}

function formatUnmappedImport(options: {
  base: ReferenceImportOptions;
  target: ReferenceTarget;
}): string {
  return [
    'Unable to map generated graph import to a declaration project:',
    `  importing config: ${toRelativePath(options.base.context.config.rootDir, options.base.project.configPath)}`,
    `  file: ${formatImportRecordLocation(options.base.context.config.rootDir, options.base.importRecord)}`,
    `  imported specifier: ${options.base.importRecord.specifier}`,
    `  resolved file: ${toRelativePath(options.base.context.config.rootDir, options.target.resolvedFilePath)}`,
  ].join('\n');
}

function getOtherCheckerProjects(options: {
  base: ReferenceImportOptions;
  target: ReferenceTarget;
}): SourceProject[] {
  return getDtsProjectsForSourcePath({
    dtsProjectsBySourcePath: options.base.context.dtsProjectsBySourcePath,
    sourceConfigPath: options.target.targetSourceConfigPath,
  }).filter(
    (targetProject) =>
      targetProject.checkerName !== options.base.project.checkerName,
  );
}

function addCrossCheckerReference(options: {
  base: ReferenceImportOptions;
  target: ReferenceTarget;
}): void {
  const targetProjects = getOtherCheckerProjects(options);
  if (targetProjects.length === 0) {
    options.base.context.problems.push(formatUnmappedImport(options));
    return;
  }
  const selection = selectProviderProject({
    consumerProject: options.base.project,
    providerSourceFilePaths: options.target.providerSourceFilePaths,
    targetProjects,
  });
  if (selection.kind !== 'selected') {
    addSelectionProblem({ ...options, selection, targetProjects });
    return;
  }
  addSelectedProviderReference({
    ...options,
    providerProject: selection.project,
  });
}

export function addMappedReference(options: {
  base: ReferenceImportOptions;
  target: ReferenceTarget;
}): void {
  recordSemanticFact(options);
  const targetDtsConfigPath = getDtsConfigPathForSourcePath({
    checkerName: options.base.project.checkerName,
    dtsProjectsBySourcePath: options.base.context.dtsProjectsBySourcePath,
    sourceConfigPath: options.target.targetSourceConfigPath,
  });
  if (!targetDtsConfigPath) {
    addCrossCheckerReference(options);
    return;
  }
  const providerProject = getDtsProjectsForSourcePath({
    dtsProjectsBySourcePath: options.base.context.dtsProjectsBySourcePath,
    sourceConfigPath: options.target.targetSourceConfigPath,
  }).find(
    (project) =>
      project.checkerName === options.base.project.checkerName &&
      project.dtsConfigPath === targetDtsConfigPath,
  );
  if (providerProject === undefined) {
    options.base.context.problems.push(formatUnmappedImport(options));
    return;
  }
  addSelectedProviderReference({ ...options, providerProject });
}

function recordSemanticFact(
  options: Parameters<typeof addMappedReference>[0],
): void {
  options.base.context.analysis?.facts.push({
    fromConfigPath: options.base.project.configPath,
    toConfigPath: options.target.targetSourceConfigPath,
    file: options.base.fileName,
    specifier: options.base.importRecord.specifier,
  });
}
