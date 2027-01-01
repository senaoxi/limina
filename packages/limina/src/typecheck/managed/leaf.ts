import { getCheckerAdapter } from '#checkers';
import type { ResolvedCheckerConfig } from '#config/runner';
import type { MutationBoundaryTarget } from '#utils/mutation-boundary';
import { normalizeAbsolutePath } from '#utils/path';
import {
  createExtraFileExtensions,
  getTypeScriptCheckerExtensions,
  resolveExtensionsForChecker,
} from '../../checker/extensions';
import { createParsedCheckerProjectConfig } from '../../checker/project-base';
import { hasVueCandidatePlugins } from '../../core/vue-semantic/declaration-candidate';
import type { ValidatedWorkspaceContext } from '../../core/workspace/validated-context';
import type { LiminaArtifactNamespace } from '../../domain/artifacts/namespace';
import { findBuildInfoBoundaryTarget } from './build-info';
import { parseConfigWithDependencyProof } from './config';
import { hashValue } from './identity';
import {
  addBuildInfoTarget,
  addOutputMutationTargets,
  assertProjectionInside,
  collectProjectedOutputs,
  getEffectiveOutDir as getEffectiveOutDirectory,
  getOutputAuthority,
  type ManagedOutputProjection,
} from './projection';
import {
  ManagedCheckerEmitBoundaryError,
  type ManagedLeafClassification,
  type ManagedLeafMutationProof,
  type ParsedConfigProof,
} from './types';

type BuildAdapter = NonNullable<ReturnType<typeof getCheckerAdapter>>;
type ParsedProject = ReturnType<BuildAdapter['parseProjectConfig']>;

interface LeafPreparation {
  adapter: BuildAdapter;
  parsed: ParsedProject;
  configDependencies: ParsedConfigProof['configDependencies'];
  projectReferences: ParsedConfigProof['parsed']['projectReferences'];
}

function requireBuildAdapter(checker: ResolvedCheckerConfig): BuildAdapter {
  const adapter = getCheckerAdapter(checker.name);
  if (adapter !== null) {
    if (adapter.execution === 'build') return adapter;
  }
  throw new ManagedCheckerEmitBoundaryError(
    `Managed emit proof requires a build-capable checker: ${checker.name}.`,
  );
}

function assertNoOutFile(parsed: ParsedProject): void {
  if (parsed.options.outFile === undefined) return;
  throw new ManagedCheckerEmitBoundaryError(
    `Managed checker effective outFile is not supported: ${parsed.options.outFile}.`,
  );
}

function prepareLeafProject(options: {
  checker: ResolvedCheckerConfig;
  configPath: string;
  parsedProof?: ParsedConfigProof;
  projectRootDir: string;
}): LeafPreparation {
  const adapter = requireBuildAdapter(options.checker);
  const parsedProof =
    options.parsedProof ?? parseConfigWithDependencyProof(options.configPath);
  let parsed: ParsedProject | undefined;
  if (
    (adapter.name === 'tsc' || adapter.name === 'tsgo') &&
    parsedProof.parsed.errors.length === 0
  ) {
    const resolvedExtensions = resolveExtensionsForChecker(
      {
        configPath: options.configPath,
        extensions: options.checker.extensions,
        projectRootDir: options.projectRootDir,
      },
      getTypeScriptCheckerExtensions(),
    );
    if (createExtraFileExtensions(resolvedExtensions).length === 0) {
      parsed = createParsedCheckerProjectConfig({
        configClosure: [],
        configuredVueExtensions: [],
        extensions: resolvedExtensions,
        fileNames: parsedProof.parsed.fileNames,
        parsed: parsedProof.parsed,
      });
    }
  }
  parsed ??= adapter.parseProjectConfig({
    configPath: options.configPath,
    extensions: options.checker.extensions,
    projectRootDir: options.projectRootDir,
  });
  assertNoOutFile(parsed);
  return {
    adapter,
    parsed,
    configDependencies: parsedProof.configDependencies,
    projectReferences: parsedProof.parsed.projectReferences,
  };
}

function getBuildInfoFile(parsed: ParsedProject): string | undefined {
  return parsed.options.tsBuildInfoFile === undefined
    ? undefined
    : normalizeAbsolutePath(parsed.options.tsBuildInfoFile);
}

function getMutationOutputDirectory(
  classification: ManagedLeafClassification,
  configPath: string,
  compilerOptions: ParsedProject['options'],
): string {
  if (classification.kind === 'user-output') {
    return getEffectiveOutDirectory(configPath, compilerOptions);
  }
  const { composite, declarationDir, emitDeclarationOnly } = compilerOptions;
  if (
    composite === true &&
    emitDeclarationOnly === true &&
    declarationDir !== undefined
  ) {
    return normalizeAbsolutePath(declarationDir);
  }
  throw new ManagedCheckerEmitBoundaryError(
    `Managed declaration project requires effective composite, emitDeclarationOnly, and declarationDir: ${configPath}.`,
  );
}

function removeBuildInfoFromProjection(
  projection: ManagedOutputProjection,
  tsBuildInfoFile: string | undefined,
): void {
  if (tsBuildInfoFile !== undefined) {
    projection.projectedOutputs.delete(tsBuildInfoFile);
  }
}

function createEffectiveOptionsFingerprint(
  preparation: LeafPreparation,
): string {
  return hashValue({
    adapterExtensions: preparation.parsed.extensions,
    compilerOptions: preparation.parsed.options,
    projectReferences: preparation.projectReferences?.map((reference) =>
      normalizeAbsolutePath(reference.path),
    ),
  });
}

function createBuildStateProof(options: {
  classification: ManagedLeafClassification;
  mutationTargets: MutationBoundaryTarget[];
  outputPaths: string[];
  outputRoot: string;
  preparation: LeafPreparation;
  tsBuildInfoFile: string | undefined;
}): ManagedLeafMutationProof['buildStateProof'] {
  const buildInfo =
    options.tsBuildInfoFile === undefined
      ? undefined
      : findBuildInfoBoundaryTarget(
          options.tsBuildInfoFile,
          options.mutationTargets,
        ).authority.canonicalMutationRoot;
  return {
    outputPaths: options.outputPaths,
    ...(hasVueCandidatePlugins(
      options.preparation.parsed.vueSemanticIdentity,
    ) && {
      requiresVuePluginRefresh: true,
    }),
    tsBuildInfoPath: options.tsBuildInfoFile,
    writerScope: {
      buildInfo,
      outputRoot: options.outputRoot,
      producer: hashValue([
        buildInfo,
        options.classification.checkerName,
        options.classification.sourceConfigPath,
      ]),
    },
  };
}

function createLeafResult(options: {
  classification: ManagedLeafClassification;
  mutationTargets: MutationBoundaryTarget[];
  outputPaths: string[];
  outputRoot: string;
  preparation: LeafPreparation;
  projection: ManagedOutputProjection;
  tsBuildInfoFile: string | undefined;
}): ManagedLeafMutationProof {
  return {
    buildStateProof: createBuildStateProof(options),
    configDependencies: [...options.preparation.configDependencies],
    effectiveOptionsFingerprint: createEffectiveOptionsFingerprint(
      options.preparation,
    ),
    inputPaths: options.preparation.parsed.fileNames
      .map(normalizeAbsolutePath)
      .sort((left, right) => Number(left > right) - Number(left < right)),
    mutationTargets: options.mutationTargets,
    projectedOutputPaths: [...options.projection.projectedOutputs].sort(
      (left, right) => Number(left > right) - Number(left < right),
    ),
  };
}

export async function proveLeafMutation(options: {
  expectedDeclarationOutputs?: readonly string[];
  artifactNamespace: LiminaArtifactNamespace;
  checker: ResolvedCheckerConfig;
  classification: ManagedLeafClassification;
  configPath: string;
  parsedProof?: ParsedConfigProof;
  projectRootDir: string;
  workspaceContext: ValidatedWorkspaceContext;
}): Promise<ManagedLeafMutationProof> {
  const preparation = prepareLeafProject(options);
  const outputDirectory = getMutationOutputDirectory(
    options.classification,
    options.configPath,
    preparation.parsed.options,
  );
  const outputAuthority = await getOutputAuthority({
    artifactNamespace: options.artifactNamespace,
    classification: options.classification,
    outDir: outputDirectory,
    workspaceContext: options.workspaceContext,
  });
  const projection = collectProjectedOutputs({
    adapterExtensions: preparation.parsed.extensions,
    compilerOptions: preparation.parsed.options,
    configPath: options.configPath,
    emitProjection: preparation.adapter.emitProjection,
    fileNames: preparation.parsed.fileNames,
    projectReferences: preparation.projectReferences,
  });
  const expectedDeclarations = options.expectedDeclarationOutputs ?? [];
  for (const output of expectedDeclarations)
    projection.projectedOutputs.add(output);
  const tsBuildInfoFile = getBuildInfoFile(preparation.parsed);
  removeBuildInfoFromProjection(projection, tsBuildInfoFile);
  assertProjectionInside({
    configPath: options.configPath,
    outDir: outputDirectory,
    projection,
  });
  const outputPaths = [...projection.projectedOutputs].sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
  const mutationTargets: MutationBoundaryTarget[] = [];
  addOutputMutationTargets({
    authority: outputAuthority,
    outDir: outputDirectory,
    outputPaths,
    targets: mutationTargets,
    usesBoundedVueDirectory: projection.usesBoundedVueDirectory,
  });
  await addBuildInfoTarget({
    artifactNamespace: options.artifactNamespace,
    classification: options.classification,
    projectedOutputs: projection.projectedOutputs,
    targets: mutationTargets,
    tsBuildInfoFile,
  });
  return createLeafResult({
    classification: options.classification,
    mutationTargets,
    outputPaths,
    outputRoot: outputAuthority.canonicalMutationRoot,
    preparation,
    projection,
    tsBuildInfoFile,
  });
}
