import { isNativeTypeScriptProjectInput } from '#checkers';
import type {
  MutationAuthority,
  MutationBoundaryTarget,
} from '#utils/mutation-boundary';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import ts from 'typescript';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import type { LiminaArtifactNamespace } from '../../domain/artifacts/namespace';
import {
  assertProjectedInside,
  createArtifactDirectoryAuthority,
  createArtifactFileAuthority,
  isInsideOrEqual,
  resolveOutputAuthority,
} from './authority';
import {
  ManagedCheckerEmitBoundaryError,
  type ManagedLeafClassification,
} from './types';

export interface ManagedOutputProjection {
  projectedOutputs: Set<string>;
  usesBoundedVueDirectory: boolean;
}

function getEffectiveOutputDirectory(
  configPath: string,
  compilerOptions: ts.CompilerOptions,
): string {
  if (compilerOptions.outDir !== undefined) {
    return normalizeAbsolutePath(compilerOptions.outDir);
  }
  throw new ManagedCheckerEmitBoundaryError(
    `Managed checker project has no effective outDir: ${configPath}.`,
  );
}

export async function getOutputAuthority(options: {
  artifactNamespace: LiminaArtifactNamespace;
  classification: ManagedLeafClassification;
  outDir: string;
  workspaceContext: ValidatedWorkspaceContext;
}): Promise<MutationAuthority> {
  if (options.classification.kind === 'user-output') {
    return resolveOutputAuthority({
      outputRoot: options.outDir,
      sourceConfigPath: options.classification.sourceConfigPath,
      workspaceContext: options.workspaceContext,
    }).authority;
  }
  return createArtifactDirectoryAuthority({
    artifactNamespace: options.artifactNamespace,
    directoryPath: options.outDir,
    expectedNamespace: path.join('dts', 'checkers'),
  });
}

function createOutputProjectionCommandLine(options: {
  configPath: string;
  fileNames: readonly string[];
  compilerOptions: ts.CompilerOptions;
  projectReferences?: readonly ts.ProjectReference[];
}): ts.ParsedCommandLine {
  return {
    errors: [],
    fileNames: [...options.fileNames],
    options: {
      ...options.compilerOptions,
      configFilePath: options.configPath,
    },
    projectReferences:
      options.projectReferences === undefined
        ? undefined
        : [...options.projectReferences],
  };
}

function projectTypeScriptOutputs(options: {
  commandLine: ts.ParsedCommandLine;
  fileName: string;
}): string[] {
  try {
    return ts
      .getOutputFileNames(
        options.commandLine,
        options.fileName,
        !ts.sys.useCaseSensitiveFileNames,
      )
      .map(normalizeAbsolutePath);
  } catch (error) {
    throw new ManagedCheckerEmitBoundaryError(
      `Unable to project compiler outputs for ${options.fileName}: ${String(error)}`,
    );
  }
}

function isAdapterExtraInput(options: {
  lowerAdapterExtensions: readonly string[];
  fileName: string;
}): boolean {
  const lowerFileName = options.fileName.toLowerCase();
  for (const extension of options.lowerAdapterExtensions) {
    if (lowerFileName.endsWith(extension)) return true;
  }
  return false;
}

function isBoundedVueInput(options: {
  lowerAdapterExtensions: readonly string[];
  emitProjection: string | undefined;
  fileName: string;
}): boolean {
  return (
    !isNativeTypeScriptProjectInput(options.fileName) &&
    isAdapterExtraInput(options) &&
    options.emitProjection === 'vue-bounded'
  );
}

function formatRootDirectory(rootDirectory: string | undefined): string {
  return rootDirectory === undefined ? '(missing)' : rootDirectory;
}

function assertVueInputInsideRoot(options: {
  configPath: string;
  fileName: string;
  rootDir: string | undefined;
}): void {
  if (options.rootDir !== undefined) {
    if (isInsideOrEqual(options.rootDir, options.fileName)) return;
  }
  throw new ManagedCheckerEmitBoundaryError(
    [
      'Vue checker input cannot be proven inside the configured emit root:',
      `  config: ${options.configPath}`,
      `  input: ${options.fileName}`,
      `  rootDir: ${formatRootDirectory(options.rootDir)}`,
    ].join('\n'),
  );
}

function addProjectedOutputs(
  state: ManagedOutputProjection,
  outputs: readonly string[],
): void {
  for (const outputPath of outputs) {
    state.projectedOutputs.add(outputPath);
  }
}

function projectInput(options: {
  lowerAdapterExtensions: readonly string[];
  commandLine: ts.ParsedCommandLine;
  configPath: string;
  emitProjection: string | undefined;
  fileNameValue: string;
  rootDir: string | undefined;
  state: ManagedOutputProjection;
}): void {
  const fileName = normalizeAbsolutePath(options.fileNameValue);
  if (
    isBoundedVueInput({
      lowerAdapterExtensions: options.lowerAdapterExtensions,
      emitProjection: options.emitProjection,
      fileName,
    })
  ) {
    assertVueInputInsideRoot({
      configPath: options.configPath,
      fileName,
      rootDir: options.rootDir,
    });
    options.state.usesBoundedVueDirectory = true;
    return;
  }
  addProjectedOutputs(
    options.state,
    projectTypeScriptOutputs({
      commandLine: options.commandLine,
      fileName,
    }),
  );
}

function getCompilerRootDirectory(
  compilerOptions: ts.CompilerOptions,
): string | undefined {
  return compilerOptions.rootDir === undefined
    ? undefined
    : normalizeAbsolutePath(compilerOptions.rootDir);
}

export function collectProjectedOutputs(options: {
  adapterExtensions: readonly string[];
  compilerOptions: ts.CompilerOptions;
  configPath: string;
  emitProjection: string | undefined;
  fileNames: readonly string[];
  projectReferences?: readonly ts.ProjectReference[];
}): ManagedOutputProjection {
  const state: ManagedOutputProjection = {
    projectedOutputs: new Set(),
    usesBoundedVueDirectory: false,
  };
  const commandLine = createOutputProjectionCommandLine(options);
  const rootDirectory = getCompilerRootDirectory(options.compilerOptions);
  const lowerAdapterExtensions = options.adapterExtensions.map((extension) =>
    extension.toLowerCase(),
  );
  for (const fileNameValue of options.fileNames) {
    projectInput({
      lowerAdapterExtensions,
      commandLine,
      configPath: options.configPath,
      emitProjection: options.emitProjection,
      fileNameValue,
      rootDir: rootDirectory,
      state,
    });
  }
  return state;
}

function shouldAddOutputTargets(options: {
  outputPaths: readonly string[];
  usesBoundedVueDirectory: boolean;
}): boolean {
  return options.outputPaths.length > 0 || options.usesBoundedVueDirectory;
}

export function addOutputMutationTargets(options: {
  authority: MutationAuthority;
  outDir: string;
  outputPaths: readonly string[];
  targets: MutationBoundaryTarget[];
  usesBoundedVueDirectory: boolean;
}): void {
  if (!shouldAddOutputTargets(options)) return;
  options.targets.push({
    authority: options.authority,
    kind: 'directory',
    path: options.outDir,
    recursive: true,
  });
  for (const outputPath of options.outputPaths) {
    options.targets.push({
      authority: options.authority,
      kind: 'file',
      path: outputPath,
    });
  }
}

function getBuildInfoNamespace(
  classification: ManagedLeafClassification,
): string {
  return classification.kind === 'user-output'
    ? path.join('tsbuildinfo', 'build')
    : path.join('tsbuildinfo', 'checkers');
}

export async function addBuildInfoTarget(options: {
  artifactNamespace: LiminaArtifactNamespace;
  classification: ManagedLeafClassification;
  projectedOutputs: Set<string>;
  targets: MutationBoundaryTarget[];
  tsBuildInfoFile: string | undefined;
}): Promise<void> {
  if (options.tsBuildInfoFile === undefined) return;
  const authority = await createArtifactFileAuthority({
    artifactNamespace: options.artifactNamespace,
    expectedNamespace: getBuildInfoNamespace(options.classification),
    filePath: options.tsBuildInfoFile,
  });
  options.targets.push({
    authority,
    kind: 'file',
    path: options.tsBuildInfoFile,
  });
  options.projectedOutputs.add(options.tsBuildInfoFile);
}

export function assertProjectionInside(options: {
  configPath: string;
  outDir: string;
  projection: ManagedOutputProjection;
}): void {
  for (const outputPath of options.projection.projectedOutputs) {
    assertProjectedInside({
      authorityRoot: options.outDir,
      configPath: options.configPath,
      outputPath,
    });
  }
}

export { getEffectiveOutputDirectory as getEffectiveOutDir };
