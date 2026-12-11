import {
  type CheckerProjectConfigCache,
  type CheckerProjectParseContext,
  parseCheckerProjectConfigForContext,
} from '#checkers';
import type { ResolvedLiminaInputs } from '#config/runner';
import {
  createExtensionPattern,
  getDtsCompanionConfigPath,
  getRawReferencePaths,
  isDtsConfigPath,
  resolveReferencePath,
} from '#core/tsconfig/actions';
import { normalizeAbsolutePath } from '#utils/path';
import { isNonEmptyString } from '#utils/values';
import path from 'pathe';
import { readProjectGraphRules } from './project-labels';
import type { ProjectInfo } from './project-types';

export function isDtsProjectConfig(
  configPath: string,
  rootDirectory: string,
): boolean {
  return isDtsConfigPath(configPath, rootDirectory);
}

export function getTypecheckConfigPath(dtsConfigPath: string): string {
  return getDtsCompanionConfigPath(dtsConfigPath);
}

function createDefaultParseContext(): CheckerProjectParseContext {
  return { checkerPresets: [], extensions: [] };
}

function resolveParseContext(
  contextOrExtensions: CheckerProjectParseContext | string[] | undefined,
): CheckerProjectParseContext {
  return Array.isArray(contextOrExtensions)
    ? { checkerPresets: [], extensions: contextOrExtensions }
    : (contextOrExtensions ?? createDefaultParseContext());
}

function getVirtualContent(
  virtualFiles: ReadonlyMap<string, string> | undefined,
  configPath: string,
): string | undefined {
  return virtualFiles?.get(normalizeAbsolutePath(configPath));
}

function parseGeneratedSourceConfig(
  configPath: string,
  virtualContent: string,
): string {
  const configObject = JSON.parse(virtualContent) as {
    liminaOptions?: { readonly sourceConfig?: unknown };
  };
  const sourceConfig = configObject.liminaOptions?.sourceConfig;

  if (!isNonEmptyString(sourceConfig)) {
    throw new Error(
      `Generated declaration config "${configPath}" has no sourceConfig.`,
    );
  }

  return sourceConfig;
}

function getProjectResolverConfigPath(
  configPath: string,
  rootDirectory: string,
  virtualFiles: ReadonlyMap<string, string> | undefined,
): string {
  const virtualContent = getVirtualContent(virtualFiles, configPath);

  if (virtualContent === undefined) {
    return isDtsProjectConfig(configPath, rootDirectory)
      ? getTypecheckConfigPath(configPath)
      : configPath;
  }

  return resolveReferencePath(
    configPath,
    parseGeneratedSourceConfig(configPath, virtualContent),
  );
}

function resolveVirtualReferencePath(options: {
  configPath: string;
  reference: { readonly path?: unknown };
}): string[] {
  if (typeof options.reference.path !== 'string') {
    return [];
  }

  return [
    normalizeAbsolutePath(
      path.resolve(path.dirname(options.configPath), options.reference.path),
    ),
  ];
}

function getProjectReferencePaths(options: {
  config: ResolvedLiminaInputs;
  configPath: string;
  virtualFiles: ReadonlyMap<string, string> | undefined;
}): string[] {
  const virtualContent = getVirtualContent(
    options.virtualFiles,
    options.configPath,
  );

  if (virtualContent === undefined) {
    return getRawReferencePaths(options.config, options.configPath);
  }

  const configObject = JSON.parse(virtualContent) as {
    references?: readonly { readonly path?: unknown }[];
  };
  return (configObject.references ?? []).flatMap((reference) =>
    resolveVirtualReferencePath({
      configPath: options.configPath,
      reference,
    }),
  );
}

function normalizeProjectFileNames(options: {
  extensions: readonly string[];
  fileNames: readonly string[];
}): string[] {
  const filePattern = createExtensionPattern([...options.extensions]);
  return options.fileNames
    .filter((fileName) => filePattern.test(fileName))
    .map(normalizeAbsolutePath);
}

function resolveOwnedParsedProject(options: {
  cache?: CheckerProjectConfigCache;
  config: ResolvedLiminaInputs;
  context: CheckerProjectParseContext;
  normalizedConfigPath: string;
  parsed: ReturnType<typeof parseCheckerProjectConfigForContext>;
  resolverConfigPath: string;
  virtualFiles: ReadonlyMap<string, string> | undefined;
}): ReturnType<typeof parseCheckerProjectConfigForContext> {
  if (options.resolverConfigPath === options.normalizedConfigPath) {
    return options.parsed;
  }

  return parseCheckerProjectConfigForContext({
    cache: options.cache,
    configPath: options.resolverConfigPath,
    context: options.context,
    projectRootDir: options.config.rootDir,
    virtualFiles: options.virtualFiles,
  });
}

type ParseProjectArguments = [
  config: ResolvedLiminaInputs,
  configPath: string,
  contextOrExtensions?: CheckerProjectParseContext | string[],
  virtualFiles?: ReadonlyMap<string, string>,
  cache?: CheckerProjectConfigCache,
];

function getParsedProjectOptions(options: {
  normalizedConfigPath: string;
  ownedParsed: ReturnType<typeof parseCheckerProjectConfigForContext>;
  parsed: ReturnType<typeof parseCheckerProjectConfigForContext>;
  resolverConfigPath: string;
  rootDir: string;
}): ProjectInfo['options'] {
  if (options.resolverConfigPath === options.normalizedConfigPath) {
    return options.parsed.options;
  }
  return isDtsProjectConfig(options.normalizedConfigPath, options.rootDir)
    ? options.parsed.options
    : options.ownedParsed.options;
}

function shouldAllowNoInputDiagnostics(
  virtualFiles: ReadonlyMap<string, string> | undefined,
  configPath: string,
): boolean {
  return virtualFiles !== undefined && virtualFiles.has(configPath);
}

function getAnalysisGeneration(cache: CheckerProjectConfigCache | undefined) {
  return cache === undefined ? 0 : cache.generation;
}

export function parseProject(
  ...arguments_: ParseProjectArguments
): ProjectInfo {
  const [config, configPath, contextOrExtensions, virtualFiles, cache] =
    arguments_;
  const context = resolveParseContext(contextOrExtensions);
  const normalizedConfigPath = normalizeAbsolutePath(configPath);
  const parsed = parseCheckerProjectConfigForContext({
    allowNoInputDiagnostics: shouldAllowNoInputDiagnostics(
      virtualFiles,
      normalizedConfigPath,
    ),
    cache,
    configPath,
    context,
    projectRootDir: config.rootDir,
    virtualFiles,
  });
  const resolverConfigPath = getProjectResolverConfigPath(
    normalizedConfigPath,
    config.rootDir,
    virtualFiles,
  );
  const ownedParsed = resolveOwnedParsedProject({
    config,
    cache,
    context,
    normalizedConfigPath,
    parsed,
    resolverConfigPath,
    virtualFiles,
  });
  const labelInfo = readProjectGraphRules({
    config,
    configPath,
    virtualFiles,
  });

  return {
    analysisGeneration: getAnalysisGeneration(cache),
    checkerPresets: context.checkerPresets,
    configClosure: [...ownedParsed.configClosure],
    configPath: normalizedConfigPath,
    extensions: parsed.extensions,
    fileNames: normalizeProjectFileNames({
      extensions: parsed.extensions,
      fileNames: parsed.fileNames,
    }),
    labelDiagnostic: labelInfo.labelDiagnostic,
    labels: labelInfo.labels,
    labelProblem: labelInfo.labelProblem,
    ownedFileNames: normalizeProjectFileNames({
      extensions: parsed.extensions,
      fileNames: ownedParsed.fileNames,
    }),
    options: getParsedProjectOptions({
      normalizedConfigPath,
      ownedParsed,
      parsed,
      resolverConfigPath,
      rootDir: config.rootDir,
    }),
    references: new Set(
      getProjectReferencePaths({ config, configPath, virtualFiles }),
    ),
    resolverConfigPath,
    resolverProjectReferences: ownedParsed.projectReferences ?? [],
    vueSemanticIdentity: ownedParsed.vueSemanticIdentity,
  };
}
